//! Adobe extensions initiate an authenticated loopback connection on the broker's TCP port.
//! The existing scheduler owns execution, including while a session is offline.
use super::*;
use bridge_core::{write_atomic_text_file, HostInstance};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::collections::HashSet;
use std::io::ErrorKind;
use std::time::Instant;
use tungstenite::{Message, WebSocket};

const PROTOCOL: u32 = 1;
const AE_AUTH: &str = "hmac-sha256-v1";
const IDLE_TIMEOUT: Duration = Duration::from_secs(30);

struct Peer {
    instance: HostInstance,
    sender: Option<mpsc::Sender<Value>>,
    connection: u64,
    pending: Option<(String, mpsc::Sender<Value>)>,
}

#[derive(Default)]
struct HubState {
    peers: HashMap<String, Peer>,
    generation: u64,
    recovery: HashSet<String>,
}

pub(super) struct Hub {
    token: String,
    inner: Mutex<HubState>,
}

impl Hub {
    pub fn new(cfg: &AppConfig, bridge: &BridgeClient) -> Result<Self> {
        let address: std::net::SocketAddr = cfg
            .daemon_addr
            .parse()
            .context("WebSocket daemon_addr must be a numeric loopback address")?;
        if address.ip() != std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST) {
            return Err(anyhow!("WebSocket requires a 127.0.0.1 listener"));
        }
        let path = cfg.bridge.root_dir.join("connection.json");
        let mut config: Value = if path.exists() {
            serde_json::from_slice(&fs::read(&path)?).context("invalid UXP connection.json")?
        } else {
            json!({"transport": "websocket"})
        };
        if !config.is_object()
            || !matches!(config["transport"].as_str(), Some("websocket" | "file"))
        {
            return Err(anyhow!(
                "connection.json must be an object with transport 'websocket' or 'file'"
            ));
        }
        let ae_cep = cfg.host_id == "aftereffects";
        let token = match config["token"]
            .as_str()
            .filter(|s| hex_32(s).is_some() && (!ae_cep || config["auth"] == AE_AUTH))
        {
            Some(value) => value.to_owned(),
            None => random_nonce()?,
        };
        config["token"] = json!(token);
        // UXP rejects IP literals in the manifest's domain allowlist. The server
        // still binds only IPv4 loopback; the plugin uses the localhost origin.
        let endpoint = if ae_cep {
            config["transport"] = json!("websocket");
            config["auth"] = json!(AE_AUTH);
            "ae-cep"
        } else {
            "uxp"
        };
        config["url"] = json!(format!("ws://localhost:{}/{endpoint}", address.port()));
        config["protocolVersion"] = json!(PROTOCOL);
        config["hostId"] = json!(cfg.host_id);
        // A bootstrap setting, not a command/result mailbox. Never log the token.
        write_atomic_text_file(&path, &serde_json::to_vec_pretty(&config)?)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600))?;
        }
        let mut inner = HubState::default();
        for record in bridge.unfinished_network_requests()? {
            if record.dispatched_at.is_some() {
                bridge.mark_network_disconnected(&record.request_id)?;
                inner.recovery.insert(record.request_id);
            } else {
                bridge.mark_request_failed(
                    &record.request_id,
                    "Runtime restarted before dispatch; command was not sent.".into(),
                )?;
            }
        }
        Ok(Self {
            token,
            inner: Mutex::new(inner),
        })
    }

    pub fn instances(&self) -> Vec<HostInstance> {
        self.inner
            .lock()
            .expect("WebSocket hub poisoned")
            .peers
            .values()
            .filter(|p| p.sender.is_some())
            .map(|p| p.instance.clone())
            .collect()
    }

    pub fn owns_instance(&self, id: &str) -> bool {
        self.inner
            .lock()
            .expect("WebSocket hub poisoned")
            .peers
            .contains_key(id)
    }

    pub fn recovering(&self) -> bool {
        self.recovery_count() > 0
    }

    pub fn recovery_count(&self) -> usize {
        self.inner
            .lock()
            .expect("WebSocket hub poisoned")
            .recovery
            .len()
    }

    pub fn execute(
        &self,
        bridge: &BridgeClient,
        instance: &HostInstance,
        request_id: &str,
        command: &str,
        args: Value,
        start_before_ms: Option<i64>,
    ) -> Result<Value> {
        let (done_tx, done_rx) = mpsc::channel();
        {
            let mut hub = self.inner.lock().expect("WebSocket hub poisoned");
            let peer = hub
                .peers
                .get_mut(&instance.instance_id)
                .ok_or_else(|| anyhow!("Extension instance disconnected before dispatch"))?;
            if peer.instance.runtime_id != instance.runtime_id
                || peer.instance.cep_session_id != instance.cep_session_id
                || peer.pending.is_some()
                || peer.sender.is_none()
            {
                return Err(anyhow!(
                    "Extension session unavailable before dispatch; command was not sent"
                ));
            }
            if let Some(deadline) = start_before_ms {
                if peer.instance.status.as_deref() == Some("host-blocked") {
                    return Err(anyhow!(
                        "AE refused to start; resume explicitly before sending new work"
                    ));
                }
                if chrono::Utc::now().timestamp_millis() >= deadline {
                    return Err(anyhow!("AE start deadline expired before dispatch"));
                }
            }
            let claimed = bridge.claim_network_request(request_id, start_before_ms)?;
            if claimed.dispatched_at.is_none() {
                return Ok(claimed.to_value());
            }
            if start_before_ms
                .is_some_and(|deadline| chrono::Utc::now().timestamp_millis() >= deadline)
            {
                return Err(anyhow!(
                    "AE start deadline expired before sending the request"
                ));
            }
            peer.pending = Some((request_id.to_string(), done_tx));
            let mut packet = json!({"type":"command", "sessionId":session_id(instance), "requestId":request_id, "command":command, "args":args});
            if let Some(deadline) = claimed.start_before_ms {
                // This PoC never retries a command. Its sole attempt uses the request ID.
                packet["attemptId"] = json!(request_id);
                packet["instanceId"] = json!(instance.instance_id);
                packet["runtimeId"] = json!(instance.runtime_id);
                packet["startBeforeMs"] = json!(deadline);
                peer.instance.status = Some("awaiting-ae".into());
                peer.instance.current_request_id = Some(request_id.into());
            }
            // From this point a delivery error is uncertain, never a failed job
            // that would release FIFO/global exclusion or trigger file fallback.
            if peer.sender.as_ref().unwrap().send(packet).is_err() {
                peer.sender = None;
                let _ = bridge.mark_network_disconnected(request_id);
            }
        }
        done_rx
            .recv()
            .map_err(|_| anyhow!("WebSocket result waiter disconnected"))
    }

    fn register(
        &self,
        state: &DaemonState,
        hello: Value,
        sender: mpsc::Sender<Value>,
    ) -> Result<(String, u64)> {
        if hello["type"] != "hello"
            || hello["protocolVersion"] != PROTOCOL
            || (!state.ae_cep_enabled() && hello["token"].as_str() != Some(&self.token))
        {
            return Err(anyhow!("Extension authentication/protocol rejected"));
        }
        let mut instance: HostInstance =
            serde_json::from_value(hello["instance"].clone()).context("invalid UXP hello")?;
        let session = hello["sessionId"]
            .as_str()
            .filter(|s| valid_id(s))
            .ok_or_else(|| anyhow!("invalid UXP sessionId"))?;
        if instance.host_id != state.cfg.host_id || !valid_id(&instance.instance_id) {
            return Err(anyhow!("invalid extension host/instance identity"));
        }
        let ae_cep = state.ae_cep_enabled();
        if ae_cep {
            if instance.bridge_runtime != "cep-extendscript"
                || !instance.runtime_id.as_deref().is_some_and(valid_id)
            {
                return Err(anyhow!("invalid AE CEP runtime identity"));
            }
            instance.transport = Some("websocket".into());
            instance.lifecycle_mode = Some("cep-headless".into());
            instance.cep_session_id = Some(session.into());
            instance.capabilities = vec!["listCompositions".into()];
            instance.status = Some("cep-connected".into());
            instance.current_request_id = None;
        } else {
            if instance.bridge_runtime != "uxp" {
                return Err(anyhow!("invalid UXP runtime identity"));
            }
            instance.lifecycle_mode = Some("websocket".into());
            instance.runtime_id = Some(session.into());
            instance.transport = None;
            instance.cep_session_id = None;
        }
        instance.bridge_root = state.cfg.bridge.root_dir.display().to_string();
        instance.command_file.clear();
        instance.result_file.clear();
        instance.heartbeat_path = None;
        instance.last_heartbeat_at = chrono::Utc::now().to_rfc3339();
        instance.last_host_response_at = None;
        let id = instance.instance_id.clone();
        let mut hub = self.inner.lock().expect("WebSocket hub poisoned");
        // shortcut: One AE process per PoC broker lifetime; expand after multi-instance acceptance.
        if ae_cep && !hub.peers.is_empty() && !hub.peers.contains_key(&id) {
            return Err(anyhow!("AE CEP PoC already owns another instance"));
        }
        if let Some(peer) = hub.peers.get(&id) {
            let same_owner = peer.instance.runtime_id == instance.runtime_id
                && peer.instance.cep_session_id == instance.cep_session_id;
            if !same_owner && (ae_cep || peer.sender.is_some() || peer.pending.is_some()) {
                return Err(anyhow!(
                    "Instance is owned by another live or unresolved session"
                ));
            }
            if ae_cep {
                instance.status = peer.instance.status.clone();
                instance.current_request_id = peer.instance.current_request_id.clone();
                instance.last_host_response_at = peer.instance.last_host_response_at.clone();
            }
        } else if ae_cep {
            if let Some(refused_at) = state.bridge.ae_cep_refusal_at(&instance)? {
                instance.status = Some("host-blocked".into());
                instance.last_host_response_at = Some(refused_at);
            }
        }
        hub.generation += 1;
        let connection = hub.generation;
        let pending = hub.peers.remove(&id).and_then(|p| p.pending);
        hub.peers.insert(
            id.clone(),
            Peer {
                instance,
                sender: Some(sender),
                connection,
                pending,
            },
        );
        Ok((id, connection))
    }

    fn receive(&self, state: &DaemonState, id: &str, connection: u64, packet: Value) -> Result<()> {
        let mut hub = self.inner.lock().expect("WebSocket hub poisoned");
        let recovering_dispatch = packet["requestId"]
            .as_str()
            .is_some_and(|id| hub.recovery.contains(id));
        let ae_cep = state.ae_cep_enabled();
        let peer = hub
            .peers
            .get_mut(id)
            .ok_or_else(|| anyhow!("unknown UXP instance"))?;
        if peer.connection != connection
            || packet["sessionId"].as_str() != session_id(&peer.instance)
        {
            return Err(anyhow!("stale UXP connection/session"));
        }
        if !ae_cep || packet["type"] == "heartbeat" {
            peer.instance.last_heartbeat_at = chrono::Utc::now().to_rfc3339();
        }
        match packet["type"].as_str() {
            Some("heartbeat") => {
                if !ae_cep {
                    peer.instance.status = packet["status"].as_str().map(str::to_string);
                    peer.instance.current_request_id =
                        packet["currentRequestId"].as_str().map(str::to_string);
                }
                peer.sender.as_ref().unwrap().send(json!({"type":"pong"}))?;
            }
            Some("received") => {
                if ae_cep
                    && (!peer.pending.as_ref().is_some_and(|(request_id, _)| {
                        packet["requestId"] == *request_id && packet["attemptId"] == *request_id
                    }) || packet["instanceId"] != id
                        || packet["runtimeId"].as_str() != peer.instance.runtime_id.as_deref())
                {
                    return Err(anyhow!(
                        "AE CEP receipt does not match the dispatched attempt"
                    ));
                }
            }
            Some("result") => {
                let request_id = packet["requestId"]
                    .as_str()
                    .ok_or_else(|| anyhow!("missing result requestId"))?;
                let record = state.bridge.complete_network_request(
                    &peer.instance,
                    request_id,
                    packet["result"].clone(),
                )?;
                let matches_pending = peer
                    .pending
                    .as_ref()
                    .is_some_and(|(id, _)| id == request_id);
                if ae_cep && (matches_pending || recovering_dispatch) {
                    let result = record
                        .result
                        .as_ref()
                        .context("missing retained AE result")?;
                    peer.instance.status = Some(
                        if result["notStarted"] == true {
                            "host-blocked"
                        } else {
                            "host-responded"
                        }
                        .into(),
                    );
                    peer.instance.last_host_response_at = Some(record.updated_at.clone());
                    peer.instance.current_request_id = None;
                }
                // Enqueue ACK before waking the scheduler, preserving wire order.
                peer.sender.as_ref().unwrap().send(json!({"type":"resultAck", "requestId":request_id, "sessionId":session_id(&peer.instance)}))?;
                if matches_pending {
                    let (_, done) = peer.pending.take().unwrap();
                    let _ = done.send(record.to_value());
                }
                hub.recovery.remove(request_id);
            }
            _ => return Err(anyhow!("unknown UXP message")),
        }
        Ok(())
    }

    fn disconnect(&self, bridge: &BridgeClient, id: &str, connection: u64) {
        let mut hub = self.inner.lock().expect("WebSocket hub poisoned");
        if let Some(peer) = hub.peers.get_mut(id) {
            if peer.connection == connection {
                peer.sender = None;
                if let Some((request_id, _)) = &peer.pending {
                    let _ = bridge.mark_network_disconnected(request_id);
                }
            }
        }
    }
}

fn random_nonce() -> Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| anyhow!("OS random generator failed: {e}"))?;
    Ok(hex_encode(&bytes))
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hex_32(text: &str) -> Option<[u8; 32]> {
    if text.len() != 64 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut bytes = [0; 32];
    for (i, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[2 * i..2 * i + 2], 16).ok()?;
    }
    Some(bytes)
}

fn ae_auth_mac(token: &str, hello: &Value, server_nonce: &str, role: &str) -> Result<Hmac<Sha256>> {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(token.as_bytes()).expect("HMAC accepts any key length");
    // Each identity component is validated before use, so the separator is unambiguous.
    mac.update(format!("ae-cep/1|{role}").as_bytes());
    for field in [
        &hello["clientNonce"],
        &hello["sessionId"],
        &hello["instance"]["instanceId"],
        &hello["instance"]["runtimeId"],
    ] {
        let value = field
            .as_str()
            .filter(|s| valid_id(s))
            .context("invalid AE CEP auth identity")?;
        mac.update(b"|");
        mac.update(value.as_bytes());
    }
    mac.update(b"|");
    mac.update(server_nonce.as_bytes());
    Ok(mac)
}

fn authenticate_ae(socket: &mut WebSocket<TcpStream>, token: &str, hello: &Value) -> Result<()> {
    let client_nonce = hello["clientNonce"]
        .as_str()
        .filter(|s| hex_32(s).is_some())
        .context("missing AE CEP client nonce")?;
    if hello["type"] != "hello"
        || hello["protocolVersion"] != PROTOCOL
        || hello.get("token").is_some()
        || hello["instance"]["hostId"] != "aftereffects"
        || hello["instance"]["bridgeRuntime"] != "cep-extendscript"
    {
        return Err(anyhow!("invalid AE CEP authentication hello"));
    }
    let server_nonce = random_nonce()?;
    let proof = ae_auth_mac(token, hello, &server_nonce, "broker")?
        .finalize()
        .into_bytes();
    send(
        socket,
        json!({"type":"challenge", "protocolVersion":PROTOCOL, "clientNonce":client_nonce,
        "serverNonce":server_nonce, "proof":hex_encode(&proof)}),
    )?;
    let response: Value = serde_json::from_str(socket.read()?.to_text()?)?;
    if response["type"] != "authenticate"
        || response["protocolVersion"] != PROTOCOL
        || response["clientNonce"] != client_nonce
        || response["serverNonce"] != server_nonce
    {
        return Err(anyhow!("invalid AE CEP authentication response"));
    }
    let proof = response["proof"]
        .as_str()
        .and_then(hex_32)
        .context("invalid AE CEP client proof")?;
    ae_auth_mac(token, hello, &server_nonce, "cep")?
        .verify_slice(&proof)
        .map_err(|_| anyhow!("AE CEP authentication rejected"))
}

fn session_id(instance: &HostInstance) -> Option<&str> {
    instance
        .cep_session_id
        .as_deref()
        .or(instance.runtime_id.as_deref())
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn send(socket: &mut WebSocket<TcpStream>, value: Value) -> Result<()> {
    socket.send(Message::Text(serde_json::to_string(&value)?.into()))?;
    Ok(())
}

pub(super) fn serve(stream: TcpStream, state: Arc<DaemonState>) -> Result<()> {
    if !stream.peer_addr()?.ip().is_loopback() {
        return Err(anyhow!("UXP requires loopback"));
    }
    let hub = state
        .websocket
        .as_ref()
        .ok_or_else(|| anyhow!("WebSocket is unsupported for this host"))?;
    let config = tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(16 * 1024 * 1024))
        .max_frame_size(Some(16 * 1024 * 1024));
    let ae_cep = state.ae_cep_enabled();
    let mut socket = tungstenite::accept_hdr_with_config(
        stream,
        move |request: &tungstenite::handshake::server::Request, response| {
            if ae_cep && request.uri().path() != "/ae-cep" {
                let mut error = tungstenite::handshake::server::ErrorResponse::new(None);
                *error.status_mut() = tungstenite::http::StatusCode::NOT_FOUND;
                return Err(error);
            }
            Ok(response)
        },
        Some(config),
    )?;
    let hello: Value = serde_json::from_str(socket.read()?.to_text()?)?;
    if ae_cep {
        // No peer, command sender, or result receiver exists before mutual authentication.
        authenticate_ae(&mut socket, &hub.token, &hello)?;
    }
    let (out_tx, out_rx) = mpsc::channel();
    let (id, connection) = hub.register(&state, hello, out_tx)?;
    let result = (|| -> Result<()> {
        send(
            &mut socket,
            json!({"type":"welcome", "protocolVersion":PROTOCOL, "maxResultBytes":state.cfg.script_contract.max_result_bytes}),
        )?;
        socket
            .get_mut()
            .set_read_timeout(Some(Duration::from_millis(50)))?;
        let mut last_seen = Instant::now();
        loop {
            {
                let status = state.lifecycle.lock().expect("lifecycle mutex poisoned");
                if !status.accepting && status.pending_jobs == 0 && !hub.recovering() {
                    return Ok(());
                }
            }
            // A replaced connection cannot dispatch or publish any messages.
            if hub
                .inner
                .lock()
                .expect("WebSocket hub poisoned")
                .peers
                .get(&id)
                .is_none_or(|p| p.connection != connection)
            {
                return Ok(());
            }
            for packet in out_rx.try_iter() {
                send(&mut socket, packet)?;
            }
            match socket.read() {
                Ok(Message::Text(text)) => {
                    last_seen = Instant::now();
                    hub.receive(&state, &id, connection, serde_json::from_str(&text)?)?;
                }
                Ok(Message::Close(_)) => return Ok(()),
                Ok(_) => {
                    socket.flush()?;
                }
                Err(tungstenite::Error::Io(e))
                    if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) =>
                {
                    if last_seen.elapsed() > IDLE_TIMEOUT {
                        return Err(anyhow!("UXP heartbeat timed out"));
                    }
                }
                Err(e) => return Err(e.into()),
            }
        }
    })();
    hub.disconnect(&state.bridge, &id, connection);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use mcp_core::BridgePaths;

    fn runtime() -> (ManagedDaemon, tempfile::TempDir) {
        runtime_for("photoshop", AeTransport::File)
    }

    fn runtime_for(host_id: &str, ae_transport: AeTransport) -> (ManagedDaemon, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let root = dir.path().to_path_buf();
        let cfg = AppConfig {
            host_id: host_id.into(),
            ae_transport,
            daemon_addr: listener.local_addr().unwrap().to_string(),
            bridge: BridgePaths {
                root_dir: root.clone(),
                command_file: root.join("ps_command.json"),
                result_file: root.join("ps_mcp_result.json"),
            },
            ..AppConfig::default()
        };
        (start_embedded_with_listener(cfg, listener).unwrap(), dir)
    }

    fn hello(state: &DaemonState, id: &str, session: &str) -> Value {
        json!({"type":"hello", "protocolVersion":1, "token":state.websocket.as_ref().unwrap().token,
        "sessionId":session, "instance":{
            "instanceId":id,"hostId":"photoshop","bridgeRuntime":"uxp", "appVersion":"26.0",
            "bridgeRoot":"", "commandFile":"", "resultFile":"", "lastHeartbeatAt":""
        }})
    }

    fn connect(state: &DaemonState, hello: Value) -> WebSocket<TcpStream> {
        let tcp = TcpStream::connect(&state.cfg.daemon_addr).unwrap();
        tcp.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let endpoint = if state.ae_cep_enabled() {
            "ae-cep"
        } else {
            "uxp"
        };
        let (mut ws, _) =
            tungstenite::client(format!("ws://{}/{endpoint}", state.cfg.daemon_addr), tcp).unwrap();
        send(&mut ws, hello).unwrap();
        ws
    }

    fn packet(ws: &mut WebSocket<TcpStream>) -> Value {
        serde_json::from_str(ws.read().unwrap().to_text().unwrap()).unwrap()
    }

    fn command(
        state: &Arc<DaemonState>,
        id: &str,
        exclusive: bool,
        timeout: u64,
    ) -> thread::JoinHandle<Value> {
        let state = Arc::clone(state);
        let id = id.to_string();
        thread::spawn(move || {
            handle_request(&state, serde_json::from_value(json!({
            "op":"runCommand", "command":"ping", "targetInstanceId":id, "timeoutMs":timeout, "globalExclusive":exclusive
        })).unwrap()).unwrap()
        })
    }

    fn finish(ws: &mut WebSocket<TcpStream>, request: &Value, session: &str) {
        send(ws, json!({"type":"result", "sessionId":session, "requestId":request["requestId"], "result":{
            "status":"success", "_requestId":request["requestId"], "_commandExecuted":request["command"], "message":"ok"
        }})).unwrap();
        assert_eq!(packet(ws)["type"], "resultAck");
    }

    #[test]
    fn websocket_auth_and_host_identity_are_required() {
        let (runtime, _dir) = runtime();
        for mutate in ["token", "host"] {
            let mut greeting = hello(&runtime.state, "ps-test", "session-a");
            if mutate == "token" {
                greeting["token"] = json!("wrong");
            } else {
                greeting["instance"]["hostId"] = json!("premiere");
            }
            let mut ws = connect(&runtime.state, greeting);
            assert!(ws.read().is_err());
        }
        assert!(runtime.state.instances().unwrap().instances.is_empty());
    }

    #[test]
    fn reconnect_recovers_result_without_resend_and_retains_exclusive_gate() {
        let (runtime, _dir) = runtime();
        let state = &runtime.state;
        let mut a = connect(state, hello(state, "ps-a", "session-a"));
        let mut b = connect(state, hello(state, "ps-b", "session-b"));
        assert_eq!(packet(&mut a)["type"], "welcome");
        assert_eq!(packet(&mut b)["type"], "welcome");
        let first = command(state, "ps-a", true, 100);
        let sent = packet(&mut a);
        assert_eq!(sent["type"], "command");
        assert_eq!(first.join().unwrap()["status"], "timeout");
        a.get_mut().shutdown(std::net::Shutdown::Both).unwrap();
        let second = command(state, "ps-b", false, 100);
        assert_eq!(
            second.join().unwrap()["status"],
            "timeout",
            "exclusive gate remains held while offline"
        );
        let request_id = sent["requestId"].as_str().unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while state.bridge.get_request_record(request_id).unwrap().status != "unknown" {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
        let mut resumed = connect(state, hello(state, "ps-a", "session-a"));
        assert_eq!(packet(&mut resumed)["type"], "welcome");
        finish(&mut resumed, &sent, "session-a"); // next frame must be ACK, never command redelivery
        assert_eq!(
            state.bridge.get_request_record(request_id).unwrap().status,
            "completed"
        );
        let second_sent = packet(&mut b);
        assert_eq!(second_sent["type"], "command");
        finish(&mut b, &second_sent, "session-b");
        finish(&mut resumed, &sent, "session-a"); // idempotent replay after a lost ACK
        assert!(!state.cfg.bridge.command_file.exists());
        assert!(!state.cfg.bridge.result_file.exists());
        runtime.begin_shutdown();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !runtime.is_finished() {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn restart_recovers_only_original_session_and_blocks_new_dispatch() {
        let (runtime, _dir) = runtime();
        let state = &runtime.state;
        let mut ws = connect(state, hello(state, "ps-a", "session-a"));
        packet(&mut ws);
        let instance = state.instances().unwrap().instances.remove(0);
        let prepared = state
            .bridge
            .prepare_request("ping", 300, Some(instance.clone()))
            .unwrap();
        state
            .bridge
            .claim_network_request(&prepared.record.request_id, None)
            .unwrap();
        // Rebuild the hub from durable records, as after process loss.
        let recovered = make_state(state.cfg.clone()).unwrap();
        assert!(recovered.websocket.as_ref().unwrap().recovering());
        let request = json!({"op":"runCommand", "command":"ping"});
        assert!(handle_request(&recovered, serde_json::from_value(request).unwrap()).is_err());
        let mut wrong = instance.clone();
        wrong.runtime_id = Some("session-b".into());
        let result = json!({"status":"success", "_requestId":prepared.record.request_id, "_commandExecuted":"ping"});
        assert!(state
            .bridge
            .complete_network_request(&wrong, &prepared.record.request_id, result.clone())
            .is_err());
        let hub = recovered.websocket.as_ref().unwrap();
        let (tx, rx) = mpsc::channel();
        let (id, connection) = hub
            .register(&recovered, hello(&recovered, "ps-a", "session-a"), tx)
            .unwrap();
        hub.receive(&recovered, &id, connection, json!({"type":"result", "sessionId":"session-a", "requestId":prepared.record.request_id, "result":result})).unwrap();
        assert_eq!(rx.recv().unwrap()["type"], "resultAck");
        assert!(!hub.recovering());
    }

    fn ae_hello() -> Value {
        json!({
            "type":"hello","protocolVersion":1,"clientNonce":random_nonce().unwrap(),"sessionId":"cep-session",
            "instance":{"hostId":"aftereffects","instanceId":"ae-fixture","bridgeRuntime":"cep-extendscript",
                "runtimeId":"ae-runtime","bridgeRoot":"","commandFile":"","resultFile":"","lastHeartbeatAt":""}
        })
    }

    fn auth_answer(token: &str, hello: &Value, challenge: &Value, role: &str) -> Value {
        let nonce = challenge["serverNonce"].as_str().unwrap();
        let server_proof = hex_32(challenge["proof"].as_str().unwrap()).unwrap();
        ae_auth_mac(token, hello, nonce, "broker")
            .unwrap()
            .verify_slice(&server_proof)
            .unwrap();
        let client_proof = ae_auth_mac(token, hello, nonce, role)
            .unwrap()
            .finalize()
            .into_bytes();
        json!({"type":"authenticate","protocolVersion":1,"clientNonce":hello["clientNonce"],
            "serverNonce":nonce,"proof":hex_encode(&client_proof)})
    }

    fn connect_ae(state: &DaemonState, greeting: Value) -> WebSocket<TcpStream> {
        let mut ws = connect(state, greeting.clone());
        let challenge = packet(&mut ws);
        assert_eq!(challenge["type"], "challenge");
        send(
            &mut ws,
            auth_answer(
                &state.websocket.as_ref().unwrap().token,
                &greeting,
                &challenge,
                "cep",
            ),
        )
        .unwrap();
        ws
    }

    #[test]
    fn ae_cep_admits_only_one_authenticated_read_only_peer_and_recovers_result_without_replay() {
        let (runtime, _dir) = runtime_for("aftereffects", AeTransport::CepWebsocket);
        let state = &runtime.state;
        let greeting = ae_hello();
        for change in ["token", "host", "runtime"] {
            let mut wrong = greeting.clone();
            match change {
                "token" => wrong["token"] = json!("wrong"),
                "host" => wrong["instance"]["hostId"] = json!("photoshop"),
                _ => wrong["instance"]["bridgeRuntime"] = json!("uxp"),
            }
            assert!(connect(state, wrong).read().is_err(), "{change}");
        }
        let call = |request| call_daemon(&state.cfg, request, 2000);
        assert_eq!(call(json!({"op":"listInstances"})).unwrap()["count"], 0);
        let mut peer = connect_ae(state, greeting.clone());
        assert_eq!(packet(&mut peer)["type"], "welcome");
        send(
            &mut peer,
            json!({"type":"heartbeat", "sessionId":"cep-session", "status":"idle"}),
        )
        .unwrap();
        assert_eq!(packet(&mut peer)["type"], "pong");
        assert_eq!(
            call(json!({"op":"listInstances"})).unwrap()["instances"][0]["status"],
            "cep-connected"
        );
        assert!(
            call(json!({"op":"listInstances"})).unwrap()["instances"][0]["lastHostResponseAt"]
                .is_null()
        );
        let mut other = greeting.clone();
        other["instance"]["instanceId"] = json!("another-ae");
        assert!(connect_ae(state, other).read().is_err());
        let mut other_session = greeting.clone();
        other_session["sessionId"] = json!("other-session");
        assert!(connect_ae(state, other_session).read().is_err());
        for command in ["executeJsx", "renderQueueStart"] {
            assert!(call(json!({"op":"runCommand","command":command}))
                .unwrap_err()
                .to_string()
                .contains("only supports listCompositions"));
        }
        assert!(call(
            json!({"op":"runCommand","command":"listCompositions","args":{"code":"anything"}})
        )
        .is_err());
        assert_eq!(call(json!({"op":"runCommand","command":"listCompositions","targetInstanceId":"another-ae"})).unwrap()["status"], "failed");

        let cfg = state.cfg.clone();
        let first = thread::spawn(move || {
            call_daemon(
                &cfg,
                json!({
                    "op":"runCommand","command":"listCompositions","timeoutMs":1000
                }),
                1000,
            )
            .unwrap()
        });
        let offered = packet(&mut peer);
        assert_eq!(offered["command"], "listCompositions");
        assert_eq!(offered["sessionId"], "cep-session");
        assert_eq!(offered["runtimeId"], "ae-runtime");
        assert_eq!(offered["attemptId"], offered["requestId"]);
        assert!(offered["startBeforeMs"].is_i64());
        let id = offered["requestId"].as_str().unwrap();
        let record = state.bridge.get_request_record(id).unwrap();
        assert!(record.dispatched_at.is_some());
        assert_eq!(record.start_before_ms, offered["startBeforeMs"].as_i64());
        send(
            &mut peer,
            json!({"type":"received","sessionId":"cep-session","requestId":id,
            "attemptId":id,"instanceId":"ae-fixture","runtimeId":"ae-runtime"}),
        )
        .unwrap();
        send(
            &mut peer,
            json!({"type":"heartbeat","sessionId":"cep-session"}),
        )
        .unwrap();
        assert_eq!(packet(&mut peer)["type"], "pong");
        assert!(
            call(json!({"op":"listInstances"})).unwrap()["instances"][0]["lastHostResponseAt"]
                .is_null()
        );
        peer.get_mut().shutdown(std::net::Shutdown::Both).unwrap();
        assert!(matches!(
            first.join().unwrap()["status"].as_str(),
            Some("unknown" | "timeout")
        ));
        let mut resumed = connect_ae(state, ae_hello());
        assert_eq!(packet(&mut resumed)["type"], "welcome");
        let mut result = json!({
            "type":"result","sessionId":"cep-session","requestId":id,
            "result":{"status":"success","_requestId":id,"_commandExecuted":"listCompositions",
                "attemptId":id,"instanceId":"ae-fixture","runtimeId":"wrong-runtime",
                "cepSessionId":"cep-session","compositions":[],"startBeforeMs":offered["startBeforeMs"]}
        });
        send(&mut resumed, result.clone()).unwrap();
        assert!(
            resumed.read().is_err(),
            "a mismatched result must not be acknowledged"
        );
        let mut resumed = connect_ae(state, ae_hello());
        assert_eq!(packet(&mut resumed)["type"], "welcome");
        result["result"]["runtimeId"] = json!("ae-runtime");
        for _ in 0..2 {
            send(&mut resumed, result.clone()).unwrap();
            assert_eq!(
                packet(&mut resumed)["type"],
                "resultAck",
                "only results may be replayed"
            );
        }
        assert_eq!(
            call(json!({"op":"getResult","requestId":id})).unwrap()["status"],
            "completed"
        );
        let response_at = call(json!({"op":"listInstances"})).unwrap()["instances"][0]
            ["lastHostResponseAt"]
            .clone();
        assert!(response_at.is_string());
        send(
            &mut resumed,
            json!({"type":"heartbeat","sessionId":"cep-session"}),
        )
        .unwrap();
        assert_eq!(packet(&mut resumed)["type"], "pong");
        assert_eq!(
            call(json!({"op":"listInstances"})).unwrap()["instances"][0]["lastHostResponseAt"],
            response_at
        );
        assert!(!state.cfg.bridge.command_file.exists());
        assert!(!state.cfg.bridge.result_file.exists());
        assert!(fs::read_dir(state.cfg.bridge.root_dir.join("instances"))
            .unwrap()
            .next()
            .is_none());
    }

    #[test]
    fn ae_auth_rejects_omitted_wrong_reflected_and_old_proofs() {
        let (runtime, _dir) = runtime_for("aftereffects", AeTransport::CepWebsocket);
        let state = &runtime.state;
        let token = &state.websocket.as_ref().unwrap().token;
        let greeting = ae_hello();
        let mut prior = None;
        for test in [
            "no-proof",
            "wrong-proof",
            "reflected-proof",
            "replayed-proof",
        ] {
            // Reusing the client nonce must not make the broker challenge reusable.
            let mut ws = connect(state, greeting.clone());
            let challenge = packet(&mut ws);
            let correct = auth_answer(token, &greeting, &challenge, "cep");
            let response = match test {
                "no-proof" => json!({"type":"result"}),
                "wrong-proof" => {
                    let mut wrong = correct.clone();
                    wrong["proof"] = json!("0".repeat(64));
                    wrong
                }
                "reflected-proof" => auth_answer(token, &greeting, &challenge, "broker"),
                _ => prior.take().unwrap(),
            };
            prior = Some(correct);
            send(&mut ws, response).unwrap();
            assert!(ws.read().is_err(), "{test}");
            assert!(state.instances().unwrap().instances.is_empty());
        }
        assert_eq!(
            packet(&mut connect_ae(state, ae_hello()))["type"],
            "welcome"
        );
    }

    #[test]
    fn ae_recovered_refusal_blocks_dispatch_with_no_live_pending_worker() {
        let (original, _dir) = runtime_for("aftereffects", AeTransport::CepWebsocket);
        let mut cfg = original.state.cfg.clone();
        let mut peer = connect_ae(&original.state, ae_hello());
        assert_eq!(packet(&mut peer)["type"], "welcome");
        let instance = original.state.instances().unwrap().instances.remove(0);
        let prepared = original
            .state
            .bridge
            .prepare_request("listCompositions", 60, Some(instance))
            .unwrap();
        let id = prepared.record.request_id;
        let start_before = chrono::Utc::now().timestamp_millis() + 5000;
        original
            .state
            .bridge
            .claim_network_request(&id, Some(start_before))
            .unwrap();
        peer.close(None).unwrap();
        original.begin_shutdown();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !original.is_finished() {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(20));
        }
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        cfg.daemon_addr = listener.local_addr().unwrap().to_string();
        let restarted = start_embedded_with_listener(cfg.clone(), listener).unwrap();
        let state = &restarted.state;
        let call = |request| call_daemon(&cfg, request, 2000);
        let mut refusal = json!({
            "type":"result","sessionId":"cep-session","requestId":id,
            "result":{"status":"error","notStarted":true,"refusalReason":"stopped","_requestId":id,
                "_commandExecuted":"listCompositions","attemptId":id,"instanceId":"ae-fixture",
                "runtimeId":"ae-runtime","cepSessionId":"cep-session","startBeforeMs":start_before}
        });
        let mut unauthenticated = connect(state, ae_hello());
        assert_eq!(packet(&mut unauthenticated)["type"], "challenge");
        send(&mut unauthenticated, refusal.clone()).unwrap();
        assert!(
            unauthenticated.read().is_err(),
            "cannot recover before authenticating"
        );
        assert!(state.websocket.as_ref().unwrap().recovering());
        let mut resumed = connect_ae(state, ae_hello());
        assert_eq!(packet(&mut resumed)["type"], "welcome");
        refusal["result"]["startBeforeMs"] = json!(start_before + 1);
        send(&mut resumed, refusal.clone()).unwrap();
        assert!(
            resumed.read().is_err(),
            "refusal for a different deadline is not evidence"
        );
        assert!(state.websocket.as_ref().unwrap().recovering());
        let mut resumed = connect_ae(state, ae_hello());
        assert_eq!(packet(&mut resumed)["type"], "welcome");
        refusal["result"]["startBeforeMs"] = json!(start_before);
        send(&mut resumed, refusal).unwrap();
        assert_eq!(packet(&mut resumed)["type"], "resultAck");
        let listed = call(json!({"op":"listInstances"})).unwrap();
        assert_eq!(listed["instances"][0]["status"], "host-blocked");
        assert!(listed["instances"][0]["lastHostResponseAt"].is_string());
        assert!(!state.websocket.as_ref().unwrap().recovering());
        assert!(
            call(json!({"op":"runCommand","command":"listCompositions"}))
                .unwrap_err()
                .to_string()
                .contains("resume explicitly")
        );

        // The confirmed refusal also fences the old runtime after a subsequent broker restart.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let cfg = AppConfig {
            daemon_addr: listener.local_addr().unwrap().to_string(),
            ..cfg
        };
        resumed.close(None).unwrap();
        restarted.begin_shutdown();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !restarted.is_finished() {
            assert!(Instant::now() < deadline);
            thread::sleep(Duration::from_millis(20));
        }
        let again = start_embedded_with_listener(cfg.clone(), listener).unwrap();
        let mut same_runtime = connect_ae(&again.state, ae_hello());
        assert_eq!(packet(&mut same_runtime)["type"], "welcome");
        assert!(call_daemon(
            &cfg,
            json!({"op":"runCommand","command":"listCompositions"}),
            2000
        )
        .unwrap_err()
        .to_string()
        .contains("resume explicitly"));
    }
}
