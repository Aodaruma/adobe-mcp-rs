// Connection and heartbeat run in CEP, never in the AE scheduler.
(function () {
    if (process.platform !== "darwin") return;
    var fs = require("fs");
    var path = require("path");
    var crypto = require("crypto");
    var root = path.join(require("os").homedir(), "Library", "Application Support", "ae-mcp-cep-poc");
    var sessionId = "ae-cep-" + crypto.randomBytes(16).toString("hex");
    var cep = window.__adobe_cep__;
    var instance, socket, welcomed, active, pending;
    var seen = Object.create(null);
    var bootstrapped = false;
    var retryAt = 0, lastSeen = 0;
    var maxResultBytes = 0;

    function literal(value) {
        return JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    }

    function send(type, fields) {
        if (!socket || socket.readyState !== 1 || !welcomed) return;
        try {
            socket.send(JSON.stringify(Object.assign({type: type, sessionId: sessionId}, fields)));
        } catch (_sendError) {
            socket.close();
        }
    }

    function dispatch(packet) {
        var id = packet.requestId;
        if (!welcomed || packet.sessionId !== sessionId || packet.instanceId !== instance.instanceId ||
            packet.runtimeId !== instance.runtimeId || packet.command !== "listCompositions" ||
            typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || packet.attemptId !== id ||
            !(packet.args == null || JSON.stringify(packet.args) === "{}") ||
            !Number.isFinite(packet.startBeforeMs) || active || pending || seen[id]) return;
        seen[id] = true;
        active = id;
        send("received", {requestId: id, attemptId: packet.attemptId,
            instanceId: packet.instanceId, runtimeId: packet.runtimeId});
        cep.evalScript("$.global.__adobeMcpBridgeRuntime.read(" + literal(packet) + ")", function (text) {
            // An arbitrary evalScript error or missing callback cannot prove non-execution.
            try {
                var result = JSON.parse(text);
                if (result._requestId !== id || result._commandExecuted !== packet.command ||
                    result.attemptId !== id || result.instanceId !== instance.instanceId ||
                    result.runtimeId !== instance.runtimeId || result.cepSessionId !== sessionId ||
                    result.startBeforeMs !== packet.startBeforeMs ||
                    (result.status !== "success" && result.status !== "error")) return;
                if (Buffer.byteLength(JSON.stringify(result), "utf8") > maxResultBytes) {
                    delete result.compositions;
                    result.status = "error";
                    result.message = "Result exceeds the broker limit";
                }
                pending = {requestId: id, result: result};
                active = null;
                send("result", pending);
            } catch (_resultError) {}
        });
    }

    function connect() {
        var config;
        try {
            config = JSON.parse(fs.readFileSync(path.join(root, "connection.json"), "utf8"));
            if (config.hostId !== "aftereffects" || config.transport !== "websocket" || config.auth !== "hmac-sha256-v1" ||
                config.protocolVersion !== 1 || !/^[a-f0-9]{64}$/i.test(config.token) ||
                !/^ws:\/\/localhost:[0-9]{1,5}\/ae-cep$/.test(config.url)) return;
            if (!bootstrapped) {
                bootstrapped = true;
                var source = fs.readFileSync(path.join(__dirname, "bootstrap.jsx"), "utf8");
                cep.evalScript(source + "(" + literal({bridgeRoot: root, sessionId: sessionId}) + ")", function (text) {
                    try { instance = JSON.parse(text); }
                    catch (_bootstrapError) { console.warn("AE CEP bootstrap did not complete; check the runtime and restart AE."); }
                });
            }
            if (!instance) return;

            var clientNonce = crypto.randomBytes(32).toString("hex");
            var brokerVerified = false;
            function proof(role, serverNonce) {
                var transcript = ["ae-cep/1", role, clientNonce, sessionId,
                    instance.instanceId, instance.runtimeId, serverNonce].join("|");
                return crypto.createHmac("sha256", config.token).update(transcript).digest();
            }
            var connection = new window.WebSocket(config.url);
            socket = connection;
            welcomed = false;
            lastSeen = Date.now();
            connection.onopen = function () {
                if (socket !== connection) return;
                connection.send(JSON.stringify({
                    type: "hello", protocolVersion: 1, clientNonce: clientNonce,
                    sessionId: sessionId, instance: instance
                }));
            };
            connection.onmessage = function (event) {
                if (socket !== connection || connection.readyState !== 1) return;
                lastSeen = Date.now();
                try {
                    var packet = JSON.parse(event.data);
                    if (!welcomed && !brokerVerified && packet.type === "challenge" &&
                        packet.protocolVersion === 1 && packet.clientNonce === clientNonce &&
                        /^[a-f0-9]{64}$/.test(packet.serverNonce || "") &&
                        /^[a-f0-9]{64}$/.test(packet.proof || "") &&
                        crypto.timingSafeEqual(Buffer.from(packet.proof, "hex"), proof("broker", packet.serverNonce))) {
                        brokerVerified = true;
                        connection.send(JSON.stringify({
                            type: "authenticate", protocolVersion: 1, clientNonce: clientNonce,
                            serverNonce: packet.serverNonce, proof: proof("cep", packet.serverNonce).toString("hex")
                        }));
                    } else if (!welcomed && brokerVerified && packet.type === "welcome" &&
                        packet.protocolVersion === 1 && Number.isSafeInteger(packet.maxResultBytes) && packet.maxResultBytes > 0) {
                        welcomed = true;
                        maxResultBytes = packet.maxResultBytes;
                        if (pending) send("result", pending);
                    } else if (!welcomed || packet.type === "challenge" || packet.type === "welcome") {
                        connection.close();
                    } else if (packet.type === "command") {
                        dispatch(packet);
                    } else if (packet.type === "resultAck" && packet.sessionId === sessionId &&
                        pending && packet.requestId === pending.requestId) {
                        pending = null;
                    }
                } catch (_packetError) { connection.close(); }
            };
            connection.onclose = connection.onerror = function () {
                if (socket !== connection) return;
                socket = null;
                welcomed = false;
                retryAt = Date.now() + 2000;
                try { connection.close(); } catch (_closeError) {}
            };
        } catch (_connectionError) {}
    }

    setTimeout(function () {
        connect();
        setInterval(function () {
            if (socket && Date.now() - lastSeen > 15000) socket.close();
            if (!socket && Date.now() >= retryAt) connect();
            send("heartbeat");
            if (pending) send("result", pending);
        }, 3000);
    }, 2000);
})();
