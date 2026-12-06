(function (config) {
    if (!/^26\.5(?:[.x]|$)/.test(String(app.version)) ||
        $.global.__adobeMcpBridgeRuntime) return "";

    var appFolder = Folder.appPackage;
    var roots = [appFolder, appFolder.parent];
    for (var i = 0; i < roots.length; i++) {
        var file = new File(roots[i].fsName + "/Scripts/ScriptUI Panels/mcp-bridge-auto.jsx");
        if (!file.exists) continue;
        $.global.__adobeMcpBridgeBootstrapConfig = {
            headless: true, cepSessionId: config.sessionId, bridgeRoot: config.bridgeRoot
        };
        try {
            $.evalFile(file);
        } finally {
            delete $.global.__adobeMcpBridgeBootstrapConfig;
        }
        var runtime = $.global.__adobeMcpBridgeRuntime;
        if (!runtime || runtime.lifecycleMode !== "cep-headless") return "";
        var state = runtime.getState();
        return JSON.stringify({
            instanceId: state.instanceId,
            runtimeId: state.runtimeId,
            hostId: "aftereffects",
            bridgeRuntime: "cep-extendscript",
            appVersion: String(app.version),
            bridgeRoot: "", commandFile: "", resultFile: "", lastHeartbeatAt: ""
        });
    }
    return "";
})
