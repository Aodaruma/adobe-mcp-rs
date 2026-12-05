use super::*;

fn absence_tracking_instance() -> HostInstance {
    serde_json::from_value(json!({
        "instanceId":"ae-26.3x87-1000500-12", "hostId":"aftereffects",
        "appVersion":"26.3x87", "bridgeRuntime":"extendscript-startup",
        "lifecycleMode":"startup-headless", "runtimeId":"runtime-test",
        "bridgeRoot":"bridge", "commandFile":"command", "resultFile":"result",
        "lastHeartbeatAt":"ignored"
    }))
    .unwrap()
}

#[test]
fn unbound_host_exit_waits_for_a_complete_empty_process_inventory() {
    // None represents an incomplete/failed inventory. Counts include every AE
    // version and session, not just the version of the uncertain request.
    let inventory = Arc::new(Mutex::new(Some(2usize)));
    let observed = Arc::clone(&inventory);
    let probe = select_host_exit_probe(&absence_tracking_instance(), None, move || {
        observed
            .lock()
            .unwrap()
            .map(|count| count == 0)
            .ok_or_else(|| anyhow!("process inventory failed"))
    })
    .unwrap();
    assert!(!probe(), "both AE versions are still running");
    *inventory.lock().unwrap() = Some(1);
    assert!(
        !probe(),
        "one unrelated AE process must preserve uncertainty"
    );
    *inventory.lock().unwrap() = None;
    assert!(
        !probe(),
        "enumeration failure must never release the request"
    );
    *inventory.lock().unwrap() = Some(0);
    assert!(
        probe(),
        "complete absence confirms that the old host exited"
    );
    *inventory.lock().unwrap() = Some(1);
    assert!(!probe(), "absence must not be cached across host launches");
}

#[test]
fn an_exact_process_handle_remains_authoritative_over_absence_fallback() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let exited = Arc::new(AtomicBool::new(false));
    let observed = Arc::clone(&exited);
    let probe = select_host_exit_probe(
        &absence_tracking_instance(),
        Some(Box::new(move || observed.load(Ordering::SeqCst))),
        || panic!("exact process binding must not consult fallback inventory"),
    )
    .unwrap();
    assert!(!probe());
    exited.store(true, Ordering::SeqCst);
    assert!(
        probe(),
        "an unrelated live AE must not override exact host exit"
    );
}

#[test]
fn absence_fallback_is_limited_to_ae_headless_extendscript_instances() {
    let instance = absence_tracking_instance();
    assert!(select_host_exit_probe(&instance, None, || Ok(true)).is_some());
    for field in ["host", "runtime", "lifecycle", "missing-lifecycle"] {
        let mut changed = instance.clone();
        match field {
            "host" => changed.host_id = "photoshop".into(),
            "runtime" => changed.bridge_runtime = "websocket".into(),
            "lifecycle" => changed.lifecycle_mode = Some("scriptui-panel".into()),
            _ => changed.lifecycle_mode = None,
        }
        assert!(
            select_host_exit_probe(&changed, None, || panic!("not an AE process")).is_none(),
            "{field}"
        );
    }
}

#[test]
fn process_binding_requires_a_supported_instance_created_during_that_process_lifetime() {
    let process = AeProcess {
        pid: 42,
        started_ms: 1_000_450,
        executable: "AfterFX.exe".into(),
    };
    let mut instance: HostInstance = serde_json::from_value(json!({
        "instanceId":"ae-25.6.6x4-1000500-12", "hostId":"aftereffects",
        "appVersion":"25.6.6x4", "bridgeRuntime":"extendscript-startup",
        "lifecycleMode":"startup-headless", "runtimeId":"runtime-test",
        "bridgeRoot":"bridge", "commandFile":"command", "resultFile":"result",
        "lastHeartbeatAt":"ignored"
    }))
    .unwrap();
    assert!(instance_belongs_to_process(&instance, &process, 1_001_000));
    for (host, version, runtime, lifecycle) in [
        (
            "photoshop",
            Some("25.6.6x4"),
            "extendscript-startup",
            Some("startup-headless"),
        ),
        (
            "aftereffects",
            Some("26.0"),
            "extendscript-startup",
            Some("startup-headless"),
        ),
        (
            "aftereffects",
            None,
            "extendscript-startup",
            Some("startup-headless"),
        ),
        (
            "aftereffects",
            Some("25.6.6x4"),
            "cep",
            Some("startup-headless"),
        ),
        (
            "aftereffects",
            Some("25.6.6x4"),
            "extendscript-startup",
            Some("scriptui-panel"),
        ),
        (
            "aftereffects",
            Some("25.6.6x4"),
            "extendscript-startup",
            None,
        ),
    ] {
        let mut unsupported = instance.clone();
        unsupported.host_id = host.into();
        unsupported.app_version = version.map(Into::into);
        unsupported.bridge_runtime = runtime.into();
        unsupported.lifecycle_mode = lifecycle.map(Into::into);
        assert!(!supports_process_lifetime_tracking(&unsupported));
        assert!(!instance_belongs_to_process(
            &unsupported,
            &process,
            1_001_000
        ));
    }
    for id in [
        "ae-25.6.6x4-1000449-12",
        "ae-25.6.6x4-1001001-12",
        "ae-25.6.6x4-x-12",
        "ae-26.0-1000500-12",
        "ae-25.6.6x4-1000500-x",
    ] {
        instance.instance_id = id.into();
        assert!(
            !instance_belongs_to_process(&instance, &process, 1_001_000),
            "{id}"
        );
    }
    instance.instance_id = "ae-25.6.6x4-1000500-12".into();
    let reused_pid = AeProcess {
        started_ms: 1_000_501,
        ..process.clone()
    };
    assert!(!instance_belongs_to_process(
        &instance,
        &reused_pid,
        1_001_000
    ));
    instance.lifecycle_mode = Some("websocket".into());
    assert!(!instance_belongs_to_process(&instance, &process, 1_001_000));
}
