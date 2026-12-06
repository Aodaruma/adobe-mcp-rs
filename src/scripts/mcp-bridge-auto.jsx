// mcp-bridge-auto.jsx
// MCP Bridge command runtime for After Effects (headless Startup or ScriptUI fallback)
// AE uses a host-selected shared engine; #targetengine does not isolate it.

(function (thisObj) {

// Remove #include directives as we define functions below
/*
#include "createComposition.jsx"
#include "createTextLayer.jsx"
#include "createShapeLayer.jsx"
#include "createSolidLayer.jsx"
#include "setLayerProperties.jsx"
*/

// --- Function Definitions ---
var AE_MCP_BRIDGE_VERSION = "0.5.5";
// ExtendScript's Function constructor captures the creating scope. Receive an
// evaluator created by the scheduler at global scope instead. This is lexical
// separation only; unsafe JSX retains full host/global access.
var evaluateUserJsx = null;
var pendingResultReceipt = null;
var fxDialogsSuppressed = false;
var aeMcpBootstrapConfig = $.global.__adobeMcpBridgeBootstrapConfig || {};
var aeMcpHeadless = aeMcpBootstrapConfig.headless === true;
var aeMcpCepSession = aeMcpBootstrapConfig.cepSessionId;
var aeMcpLifecycleMode = aeMcpHeadless ? "startup-headless" : "scriptui-panel";
var aeMcpPreviousInstanceId = "";
var aeMcpPreviousRuntime = null;
var aeMcpPreviousState = null;
var aeMcpAttachExistingRuntime = false;

try {
    aeMcpPreviousRuntime = $.global.__adobeMcpBridgeRuntime;
    if (aeMcpPreviousRuntime && aeMcpPreviousRuntime.getState) {
        aeMcpPreviousState = aeMcpPreviousRuntime.getState();
        aeMcpPreviousInstanceId = aeMcpPreviousState.instanceId || "";
        aeMcpAttachExistingRuntime = !aeMcpHeadless &&
            aeMcpPreviousState.running === true;
    }
} catch (_previousRuntimeStateErr) {}

// A CEP runtime owns this AE process until it exits, even after a manual stop.
if (aeMcpPreviousRuntime && (aeMcpCepSession ||
    aeMcpPreviousRuntime.lifecycleMode === "cep-headless")) return;
if (aeMcpCepSession && (!aeMcpHeadless || typeof aeMcpCepSession !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(aeMcpCepSession) ||
    typeof aeMcpBootstrapConfig.bridgeRoot !== "string" ||
    aeMcpBootstrapConfig.bridgeRoot.charAt(0) !== "/")) return;

// Never replace a runtime while its request or scheduler callback is on stack.
// AE can re-enter scripts during host operations; replacing it loses ownership
// of the pending callback and can leave two command loops alive.
if (aeMcpPreviousState && (aeMcpPreviousState.callbackActive || aeMcpPreviousState.renderQueueActive)) {
    if (!aeMcpHeadless) attachDiagnosticsPanel(aeMcpPreviousRuntime);
    return;
}

function attachDiagnosticsPanel(runtime) {
    var attachedPanel = (thisObj instanceof Panel)
        ? thisObj
        : new Window("palette", "MCP Bridge Auto " + AE_MCP_BRIDGE_VERSION, undefined, { resizeable: true });
    var attachedDockable = attachedPanel instanceof Panel;
    attachedPanel.orientation = "column";
    attachedPanel.alignChildren = ["fill", "top"];
    attachedPanel.spacing = 8;
    attachedPanel.margins = 12;

    // Do not rely on auto-sizing an initially empty multiline label.
    // Reserve the status area before the first layout, including when docked.
    var attachedStatus = attachedPanel.add("statictext", undefined, "Bridge runtime: checking", { multiline: true });
    attachedStatus.preferredSize.width = 280;
    attachedStatus.preferredSize.height = 220;
    attachedStatus.minimumSize.height = 220;
    var attachedRestartMessage = "Not requested";
    var attachedDiagnostics = attachedPanel.add(
        "checkbox",
        undefined,
        "Write diagnostic debug log"
    );
    var attachedRefresh = attachedPanel.add("button", undefined, "Refresh Bridge Status");
    var attachedRestart = attachedPanel.add("button", undefined, "Restart Bridge");
    var attachedAutoRun = attachedPanel.add("checkbox", undefined, "Auto-run commands");

    function resolveAttachedRuntime() {
        // A panel can outlive the runtime it originally attached to.
        var current = $.global.__adobeMcpBridgeRuntime;
        if (!current || !current.getState) throw new Error("Bridge runtime unavailable");
        runtime = current;
        return current;
    }

    function refreshAttachedStatus() {
        try {
            resolveAttachedRuntime();
            var runtimeState = runtime.getState();
            var runtimeLabel = !runtimeState.running
                ? "STOPPED"
                : (runtimeState.callbackActive ? "BUSY" :
                    (runtimeState.healthy === false ? "STALE" : "RUNNING"));
            attachedStatus.text = "Bridge runtime: " + runtimeLabel +
                "\nHealth: " + (runtimeState.healthReason || "unknown") +
                "\nHeartbeat age: " +
                (runtimeState.heartbeatAgeMs === null || runtimeState.heartbeatAgeMs === undefined
                    ? "unknown"
                    : runtimeState.heartbeatAgeMs + " ms") +
                "\nRender queue: " + (runtimeState.renderQueueActive ? "BUSY" : "idle") +
                "\nRequest: " + (runtimeState.currentRequestId || "none") +
                "\nLast restart: " + attachedRestartMessage +
                "\nInstance: " + (runtimeState.instanceId || "") +
                "\nRuntime: " + (runtimeState.runtimeId || "") +
                "\nScheduler: " + (runtimeState.schedulerMode || "legacy-repeat") +
                "\nRecoveries: " + (runtimeState.schedulerRecoveryCount || 0) +
                "\nLast scheduler error: " + (runtimeState.lastSchedulerError || "none");
            if (runtime.getDiagnosticsConfig) {
                attachedDiagnostics.value =
                    runtime.getDiagnosticsConfig().enabled === true;
                attachedDiagnostics.enabled = true;
            } else {
                attachedDiagnostics.value = false;
                attachedDiagnostics.enabled = false;
            }
            attachedAutoRun.enabled = !!runtime.getAutoRunEnabled && !!runtime.setAutoRunEnabled;
            attachedAutoRun.value = runtime.getAutoRunEnabled ? runtime.getAutoRunEnabled() : true;
        } catch (error) {
            attachedStatus.text = "Bridge runtime unavailable: " + error.toString() +
                "\nLast restart: " + attachedRestartMessage;
        }
        try { attachedPanel.layout.layout(true); } catch (_attachedLayoutErr) {}
    }

    function recordAttachedAction(action, outcome) {
        try {
            if (runtime.recordPanelAction) runtime.recordPanelAction(action, outcome);
        } catch (_attachedRecordErr) {}
    }

    attachedRefresh.onClick = function () {
        refreshAttachedStatus();
        recordAttachedAction("refresh", attachedRestartMessage);
    };
    attachedAutoRun.onClick = function () {
        try {
            resolveAttachedRuntime();
            if (runtime.setAutoRunEnabled) runtime.setAutoRunEnabled(attachedAutoRun.value === true);
        } catch (_attachedAutoRunErr) {}
        refreshAttachedStatus();
    };
    attachedDiagnostics.onClick = function () {
        try {
            resolveAttachedRuntime();
            if (runtime.setDiagnosticsEnabled) {
                runtime.setDiagnosticsEnabled(attachedDiagnostics.value === true);
            }
        } catch (_attachedDiagnosticsErr) {}
        refreshAttachedStatus();
    };
    attachedRestart.onClick = function () {
        try {
            resolveAttachedRuntime();
            var beforeRestart = runtime.getState();
            recordAttachedAction("restart-requested", "Requested; outcome not yet known");
            var afterRestart = runtime.restart({ reason: "diagnostics-panel-manual-restart" }) || runtime.getState();
            if (afterRestart.callbackActive || afterRestart.currentRequestId) {
                attachedRestartMessage = "Deferred: callback/request active";
            } else if (afterRestart.renderQueueActive) {
                attachedRestartMessage = "Deferred: render queue active";
            } else if (afterRestart.recoveryProbeTaskId ||
                afterRestart.recoveryResumeAfterMs > new Date().getTime()) {
                attachedRestartMessage = "Deferred: scheduler resume grace";
            } else if (afterRestart.runtimeId && afterRestart.runtimeId !== beforeRestart.runtimeId && afterRestart.running) {
                attachedRestartMessage = "Rescheduled; refresh to verify progress";
            } else {
                attachedRestartMessage = "Unchanged; refresh to inspect health";
            }
        } catch (attachedRestartError) {
            attachedRestartMessage = "Failed: " + (attachedRestartError.message || attachedRestartError.toString());
        }
        recordAttachedAction("restart-returned", attachedRestartMessage);
        refreshAttachedStatus();
    };
    attachedPanel.onActivate = refreshAttachedStatus;
    attachedPanel.onClose = function () {
        // This panel does not own the runtime. Closing it must never stop its
        // command and heartbeat schedules.
        return true;
    };
    attachedPanel.onResizing = attachedPanel.onResize = function () {
        this.layout.resize();
    };
    refreshAttachedStatus();
    attachedPanel.layout.layout(true);
    if (!attachedDockable) {
        attachedPanel.center();
        attachedPanel.show();
    }
}

if (aeMcpAttachExistingRuntime) {
    attachDiagnosticsPanel(aeMcpPreviousRuntime);
    return;
}

// A reload can otherwise leave repeating scheduleTask callbacks alive. Ask the
// previous runtime to cancel its task IDs before installing this generation.
try {
    if (aeMcpPreviousRuntime && aeMcpPreviousRuntime.stop) {
        var stoppedPrevious = aeMcpPreviousRuntime.stop({ removeHeartbeat: false, reason: "superseded" });
        if (stoppedPrevious && stoppedPrevious.running) return;
    }
} catch (_previousRuntimeStopErr) {}

// --- createComposition (from createComposition.jsx) --- 
function createComposition(args) {
    try {
        var name = args.name || "New Composition";
        var width = parseInt(args.width) || 1920;
        var height = parseInt(args.height) || 1080;
        var pixelAspect = parseFloat(args.pixelAspect) || 1.0;
        var duration = parseFloat(args.duration) || 10.0;
        var frameRate = parseFloat(args.frameRate) || 30.0;
        var bgColor = args.backgroundColor ? [args.backgroundColor.r/255, args.backgroundColor.g/255, args.backgroundColor.b/255] : [0, 0, 0];
        var newComp = app.project.items.addComp(name, width, height, pixelAspect, duration, frameRate);
        if (args.backgroundColor) {
            newComp.bgColor = bgColor;
        }
        return JSON.stringify({
            status: "success", message: "Composition created successfully",
            composition: { name: newComp.name, id: newComp.id, width: newComp.width, height: newComp.height, pixelAspect: newComp.pixelAspect, duration: newComp.duration, frameRate: newComp.frameRate, bgColor: newComp.bgColor }
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- createTextLayer (from createTextLayer.jsx) ---
function createTextLayer(args) {
    try {
        var compName = args.compName || "";
        var text = args.text || "Text Layer";
        var position = args.position || [960, 540]; 
        var fontSize = args.fontSize || 72;
        var color = args.color || [1, 1, 1]; 
        var startTime = args.startTime || 0;
        var duration = args.duration || 5; 
        var fontFamily = args.fontFamily || "Arial";
        var alignment = args.alignment || "center"; 
        var comp = null;
        for (var i = 1; i <= app.project.numItems; i++) {
            var item = app.project.item(i);
            if (item instanceof CompItem && item.name === compName) { comp = item; break; }
        }
        if (!comp) {
            if (app.project.activeItem instanceof CompItem) { comp = app.project.activeItem; } 
            else { throw new Error("No composition found with name '" + compName + "' and no active composition"); }
        }
        var textLayer = comp.layers.addText(text);
        var textProp = textLayer.property("ADBE Text Properties").property("ADBE Text Document");
        var textDocument = textProp.value;
        textDocument.fontSize = fontSize;
        textDocument.fillColor = color;
        textDocument.font = fontFamily;
        if (alignment === "left") { textDocument.justification = ParagraphJustification.LEFT_JUSTIFY; } 
        else if (alignment === "center") { textDocument.justification = ParagraphJustification.CENTER_JUSTIFY; } 
        else if (alignment === "right") { textDocument.justification = ParagraphJustification.RIGHT_JUSTIFY; }
        textProp.setValue(textDocument);
        textLayer.property("Position").setValue(position);
        textLayer.startTime = startTime;
        if (duration > 0) { textLayer.outPoint = startTime + duration; }
        return JSON.stringify({
            status: "success", message: "Text layer created successfully",
            layer: { name: textLayer.name, index: textLayer.index, id: fxGetLayerId(textLayer), type: "text", inPoint: textLayer.inPoint, outPoint: textLayer.outPoint, position: textLayer.property("Position").value }
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- createShapeLayer (from createShapeLayer.jsx) --- 
function createShapeLayer(args) {
    try {
        var compName = args.compName || "";
        var shapeType = args.shapeType || "rectangle"; 
        var position = args.position || [960, 540]; 
        var size = args.size || [200, 200]; 
        var fillColor = args.fillColor || [1, 0, 0]; 
        var strokeColor = args.strokeColor || [0, 0, 0]; 
        var strokeWidth = args.strokeWidth || 0; 
        var startTime = args.startTime || 0;
        var duration = args.duration || 5; 
        var name = args.name || "Shape Layer";
        var points = args.points || 5; 
        var comp = null;
        for (var i = 1; i <= app.project.numItems; i++) {
            var item = app.project.item(i);
            if (item instanceof CompItem && item.name === compName) { comp = item; break; }
        }
        if (!comp) {
            if (app.project.activeItem instanceof CompItem) { comp = app.project.activeItem; } 
            else { throw new Error("No composition found with name '" + compName + "' and no active composition"); }
        }
        var shapeLayer = comp.layers.addShape();
        shapeLayer.name = name;
        var contents = shapeLayer.property("Contents"); 
        var shapeGroup = contents.addProperty("ADBE Vector Group");
        var groupContents = shapeGroup.property("Contents"); 
        var shapePathProperty;
        if (shapeType === "rectangle") {
            shapePathProperty = groupContents.addProperty("ADBE Vector Shape - Rect");
            shapePathProperty.property("Size").setValue(size);
        } else if (shapeType === "ellipse") {
            shapePathProperty = groupContents.addProperty("ADBE Vector Shape - Ellipse");
            shapePathProperty.property("Size").setValue(size);
        } else if (shapeType === "polygon" || shapeType === "star") { 
            shapePathProperty = groupContents.addProperty("ADBE Vector Shape - Star");
            shapePathProperty.property("Type").setValue(shapeType === "polygon" ? 1 : 2); 
            shapePathProperty.property("Points").setValue(points);
            shapePathProperty.property("Outer Radius").setValue(size[0] / 2);
            if (shapeType === "star") { shapePathProperty.property("Inner Radius").setValue(size[0] / 3); }
        }
        var fill = groupContents.addProperty("ADBE Vector Graphic - Fill");
        fill.property("Color").setValue(fillColor);
        fill.property("Opacity").setValue(100);
        if (strokeWidth > 0) {
            var stroke = groupContents.addProperty("ADBE Vector Graphic - Stroke");
            stroke.property("Color").setValue(strokeColor);
            stroke.property("Stroke Width").setValue(strokeWidth);
            stroke.property("Opacity").setValue(100);
        }
        shapeLayer.property("Position").setValue(position);
        shapeLayer.startTime = startTime;
        if (duration > 0) { shapeLayer.outPoint = startTime + duration; }
        return JSON.stringify({
            status: "success", message: "Shape layer created successfully",
            layer: { name: shapeLayer.name, index: shapeLayer.index, id: fxGetLayerId(shapeLayer), type: "shape", shapeType: shapeType, inPoint: shapeLayer.inPoint, outPoint: shapeLayer.outPoint, position: shapeLayer.property("Position").value }
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- createSolidLayer (from createSolidLayer.jsx) --- 
function createSolidLayer(args) {
    try {
        var compName = args.compName || "";
        var color = args.color || [1, 1, 1]; 
        var name = args.name || "Solid Layer";
        var position = args.position || [960, 540]; 
        var size = args.size; 
        var startTime = args.startTime || 0;
        var duration = args.duration || 5; 
        var isAdjustment = args.isAdjustment || false; 
        var comp = null;
        for (var i = 1; i <= app.project.numItems; i++) {
            var item = app.project.item(i);
            if (item instanceof CompItem && item.name === compName) { comp = item; break; }
        }
        if (!comp) {
            if (app.project.activeItem instanceof CompItem) { comp = app.project.activeItem; } 
            else { throw new Error("No composition found with name '" + compName + "' and no active composition"); }
        }
        if (!size) { size = [comp.width, comp.height]; }
        var solidLayer;
        if (isAdjustment) {
            solidLayer = comp.layers.addSolid([0, 0, 0], name, size[0], size[1], 1);
            solidLayer.adjustmentLayer = true;
        } else {
            solidLayer = comp.layers.addSolid(color, name, size[0], size[1], 1);
        }
        solidLayer.property("Position").setValue(position);
        solidLayer.startTime = startTime;
        if (duration > 0) { solidLayer.outPoint = startTime + duration; }
        return JSON.stringify({
            status: "success", message: isAdjustment ? "Adjustment layer created successfully" : "Solid layer created successfully",
            layer: { name: solidLayer.name, index: solidLayer.index, id: fxGetLayerId(solidLayer), type: isAdjustment ? "adjustment" : "solid", inPoint: solidLayer.inPoint, outPoint: solidLayer.outPoint, position: solidLayer.property("Position").value, isAdjustment: solidLayer.adjustmentLayer }
        }, null, 2);
    } catch (error) {
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

// --- setLayerProperties (modified to handle text properties) ---
function setLayerProperties(args) {
    try {
        var compName = args.compName || "";
        var layerName = args.layerName || "";
        var layerIndex = args.layerIndex; 
        
        // General Properties
        var position = args.position; 
        var scale = args.scale; 
        var rotation = args.rotation; 
        var opacity = args.opacity; 
        var startTime = args.startTime; 
        var duration = args.duration; 

        // Text Specific Properties
        var textContent = args.text; // New: text content
        var fontFamily = args.fontFamily; // New: font family
        var fontSize = args.fontSize; // New: font size
        var fillColor = args.fillColor; // New: font color
        
        // Find the composition (same logic as before)
        var comp = null;
        for (var i = 1; i <= app.project.numItems; i++) {
            var item = app.project.item(i);
            if (item instanceof CompItem && item.name === compName) { comp = item; break; }
        }
        if (!comp) {
            if (app.project.activeItem instanceof CompItem) { comp = app.project.activeItem; } 
            else { throw new Error("No composition found with name '" + compName + "' and no active composition"); }
        }
        
        // Find the layer (same logic as before)
        var layer = null;
        if (layerIndex !== undefined && layerIndex !== null) {
            if (layerIndex > 0 && layerIndex <= comp.numLayers) { layer = comp.layer(layerIndex); } 
            else { throw new Error("Layer index out of bounds: " + layerIndex); }
        } else if (layerName) {
            for (var j = 1; j <= comp.numLayers; j++) {
                if (comp.layer(j).name === layerName) { layer = comp.layer(j); break; }
            }
        }
        if (!layer) { throw new Error("Layer not found: " + (layerName || "index " + layerIndex)); }
        
        var changedProperties = [];
        var textDocumentChanged = false;
        var textProp = null;
        var textDocument = null;

        // --- Text Property Handling ---
        if (layer instanceof TextLayer && (textContent !== undefined || fontFamily !== undefined || fontSize !== undefined || fillColor !== undefined)) {
            var sourceTextProp = layer.property("Source Text");
            if (sourceTextProp && sourceTextProp.value) {
                var currentTextDocument = sourceTextProp.value; // Get the current value
                var updated = false;

                if (textContent !== undefined && textContent !== null && currentTextDocument.text !== textContent) {
                    currentTextDocument.text = textContent;
                    changedProperties.push("text");
                    updated = true;
                }
                if (fontFamily !== undefined && fontFamily !== null && currentTextDocument.font !== fontFamily) {
                    // Add basic validation/logging for font existence if needed
                    // try { app.fonts.findFont(fontFamily); } catch (e) { logToPanel("Warning: Font '"+fontFamily+"' might not be installed."); }
                    currentTextDocument.font = fontFamily;
                    changedProperties.push("fontFamily");
                    updated = true;
                }
                if (fontSize !== undefined && fontSize !== null && currentTextDocument.fontSize !== fontSize) {
                    currentTextDocument.fontSize = fontSize;
                    changedProperties.push("fontSize");
                    updated = true;
                }
                // Comparing colors needs care due to potential floating point inaccuracies if set via UI
                // Simple comparison for now
                if (fillColor !== undefined && fillColor !== null && 
                    (currentTextDocument.fillColor[0] !== fillColor[0] || 
                     currentTextDocument.fillColor[1] !== fillColor[1] || 
                     currentTextDocument.fillColor[2] !== fillColor[2])) {
                    currentTextDocument.fillColor = fillColor;
                    changedProperties.push("fillColor");
                    updated = true;
                }

                // Only set the value if something actually changed
                if (updated) {
                    try {
                        sourceTextProp.setValue(currentTextDocument);
                        logToPanel("Applied changes to Text Document for layer: " + layer.name);
                    } catch (e) {
                        logToPanel("ERROR applying Text Document changes: " + e.toString());
                        // Decide if we should throw or just log the error for text properties
                        // For now, just log, other properties might still succeed
                    }
                }
                 // Store the potentially updated document for the return value
                 textDocument = currentTextDocument; 

            } else {
                logToPanel("Warning: Could not access Source Text property for layer: " + layer.name);
            }
        }

        // --- General Property Handling ---
        if (position !== undefined && position !== null) { layer.property("Position").setValue(position); changedProperties.push("position"); }
        if (scale !== undefined && scale !== null) { layer.property("Scale").setValue(scale); changedProperties.push("scale"); }
        if (rotation !== undefined && rotation !== null) {
            if (layer.threeDLayer) { 
                // For 3D layers, Z rotation is often what's intended by a single value
                layer.property("Z Rotation").setValue(rotation);
            } else { 
                layer.property("Rotation").setValue(rotation); 
            }
            changedProperties.push("rotation");
        }
        if (opacity !== undefined && opacity !== null) { layer.property("Opacity").setValue(opacity); changedProperties.push("opacity"); }
        if (startTime !== undefined && startTime !== null) { layer.startTime = startTime; changedProperties.push("startTime"); }
        if (duration !== undefined && duration !== null && duration > 0) {
            var actualStartTime = (startTime !== undefined && startTime !== null) ? startTime : layer.startTime;
            layer.outPoint = actualStartTime + duration;
            changedProperties.push("duration");
        }

        // Return success with updated layer details (including text if changed)
        var returnLayerInfo = {
            name: layer.name,
            index: layer.index,
            position: layer.property("Position").value,
            scale: layer.property("Scale").value,
            rotation: layer.threeDLayer ? layer.property("Z Rotation").value : layer.property("Rotation").value, // Return appropriate rotation
            opacity: layer.property("Opacity").value,
            inPoint: layer.inPoint,
            outPoint: layer.outPoint,
            changedProperties: changedProperties
        };
        // Add text properties to the return object if it was a text layer
        if (layer instanceof TextLayer && textDocument) {
            returnLayerInfo.text = textDocument.text;
            returnLayerInfo.fontFamily = textDocument.font;
            returnLayerInfo.fontSize = textDocument.fontSize;
            returnLayerInfo.fillColor = textDocument.fillColor;
        }

        // *** ADDED LOGGING HERE ***
        logToPanel("Final check before return:");
        logToPanel("  Changed Properties: " + changedProperties.join(", "));
        logToPanel("  Return Layer Info Font: " + (returnLayerInfo.fontFamily || "N/A")); 
        logToPanel("  TextDocument Font: " + (textDocument ? textDocument.font : "N/A"));

        return JSON.stringify({
            status: "success", message: "Layer properties updated successfully",
            layer: returnLayerInfo
        }, null, 2);
    } catch (error) {
        // Error handling remains similar, but add more specific checks if needed
        return JSON.stringify({ status: "error", message: error.toString() }, null, 2);
    }
}

/**
 * Sets a keyframe for a specific property on a layer.
 * Indices are 1-based for After Effects collections.
 * @param {number} compIndex - The index of the composition (1-based).
 * @param {number} layerIndex - The index of the layer within the composition (1-based).
 * @param {string} propertyName - The name of the property (e.g., "Position", "Scale", "Rotation", "Opacity").
 * @param {number} timeInSeconds - The time (in seconds) for the keyframe.
 * @param {any} value - The value for the keyframe (e.g., [x, y] for Position, [w, h] for Scale, angle for Rotation, percentage for Opacity).
 * @returns {string} JSON string indicating success or error.
 */
function setLayerKeyframe(compIndex, layerIndex, propertyName, timeInSeconds, value) {
    try {
        // Use 1-based indices as per After Effects API
        var comp = app.project.items[compIndex];
        if (!comp || !(comp instanceof CompItem)) {
            return JSON.stringify({ success: false, message: "Composition not found at index " + compIndex });
        }
        var layer = comp.layers[layerIndex];
        if (!layer) {
            return JSON.stringify({ success: false, message: "Layer not found at index " + layerIndex + " in composition '" + comp.name + "'"});
        }

        var transformGroup = layer.property("Transform");
        if (!transformGroup) {
             return JSON.stringify({ success: false, message: "Transform properties not found for layer '" + layer.name + "' (type: " + layer.matchName + ")." });
        }

        var property = transformGroup.property(propertyName);
        if (!property) {
            // Check other common property groups if not in Transform
             if (layer.property("Effects") && layer.property("Effects").property(propertyName)) {
                 property = layer.property("Effects").property(propertyName);
             } else if (layer.property("Text") && layer.property("Text").property(propertyName)) {
                 property = layer.property("Text").property(propertyName);
            } // Add more groups if needed (e.g., Masks, Shapes)

            if (!property) {
                 return JSON.stringify({ success: false, message: "Property '" + propertyName + "' not found on layer '" + layer.name + "'." });
            }
        }


        // Ensure the property can be keyframed
        if (!property.canVaryOverTime) {
             return JSON.stringify({ success: false, message: "Property '" + propertyName + "' cannot be keyframed." });
        }

        // Make sure the property is enabled for keyframing
        if (property.numKeys === 0 && !property.isTimeVarying) {
             property.setValueAtTime(comp.time, property.value); // Set initial keyframe if none exist
        }


        property.setValueAtTime(timeInSeconds, value);

        return JSON.stringify({ success: true, message: "Keyframe set for '" + propertyName + "' on layer '" + layer.name + "' at " + timeInSeconds + "s." });
    } catch (e) {
        return JSON.stringify({ success: false, message: "Error setting keyframe: " + e.toString() + " (Line: " + e.line + ")" });
    }
}


/**
 * Sets an expression for a specific property on a layer.
 * @param {number} compIndex - The index of the composition (1-based).
 * @param {number} layerIndex - The index of the layer within the composition (1-based).
 * @param {string} propertyName - The name of the property (e.g., "Position", "Scale", "Rotation", "Opacity").
 * @param {string} expressionString - The JavaScript expression string. Use "" to remove expression.
 * @returns {string} JSON string indicating success or error.
 */
function setLayerExpression(compIndex, layerIndex, propertyName, expressionString) {
    try {
         // Adjust indices to be 0-based for ExtendScript arrays
        var comp = app.project.items[compIndex];
         if (!comp || !(comp instanceof CompItem)) {
            return JSON.stringify({ success: false, message: "Composition not found at index " + compIndex });
        }
        var layer = comp.layers[layerIndex];
         if (!layer) {
            return JSON.stringify({ success: false, message: "Layer not found at index " + layerIndex + " in composition '" + comp.name + "'"});
        }

        var transformGroup = layer.property("Transform");
         if (!transformGroup) {
             // Allow expressions on non-transformable layers if property exists elsewhere
             // return JSON.stringify({ success: false, message: "Transform properties not found for layer '" + layer.name + "' (type: " + layer.matchName + ")." });
        }

        var property = transformGroup ? transformGroup.property(propertyName) : null;
         if (!property) {
            // Check other common property groups if not in Transform
             if (layer.property("Effects") && layer.property("Effects").property(propertyName)) {
                 property = layer.property("Effects").property(propertyName);
             } else if (layer.property("Text") && layer.property("Text").property(propertyName)) {
                 property = layer.property("Text").property(propertyName);
             } // Add more groups if needed

            if (!property) {
                 return JSON.stringify({ success: false, message: "Property '" + propertyName + "' not found on layer '" + layer.name + "'." });
            }
        }

        if (!property.canSetExpression) {
            return JSON.stringify({ success: false, message: "Property '" + propertyName + "' does not support expressions." });
        }

        property.expression = expressionString;

        var action = expressionString === "" ? "removed" : "set";
        return JSON.stringify({ success: true, message: "Expression " + action + " for '" + propertyName + "' on layer '" + layer.name + "'." });
    } catch (e) {
        return JSON.stringify({ success: false, message: "Error setting expression: " + e.toString() + " (Line: " + e.line + ")" });
    }
}

// --- applyEffect/applyEffectTemplate helpers ---
function fxListOwnKeys(obj) {
    var keys = [];
    if (!obj) {
        return keys;
    }
    for (var k in obj) {
        if (obj.hasOwnProperty(k)) {
            keys.push(k);
        }
    }
    return keys;
}

function fxHasOwnEntries(obj) {
    if (!obj) {
        return false;
    }
    for (var k in obj) {
        if (obj.hasOwnProperty(k)) {
            return true;
        }
    }
    return false;
}

function fxGetBooleanArg(args, key, defaultValue) {
    if (!args || args[key] === undefined || args[key] === null) {
        return defaultValue === true;
    }
    return args[key] === true;
}

function fxGetNumberArg(value, fallback) {
    if (value === undefined || value === null || value === "") {
        return fallback;
    }
    var parsed = parseFloat(value);
    if (isNaN(parsed)) {
        return fallback;
    }
    return parsed;
}

function fxEnsureParentFolder(file) {
    if (!file || !file.parent) {
        return;
    }
    if (!file.parent.exists) {
        file.parent.create();
    }
}

function fxDateToIsoString(dateObj) {
    var d = dateObj || new Date();
    if (d && typeof d.toISOString === "function") {
        return d.toISOString();
    }
    try {
        return d.toUTCString();
    } catch (_e) {
        return "" + d;
    }
}

function fxSetSuppressDialogs(enabled) {
    if (enabled) {
        if (!fxDialogsSuppressed) {
            app.beginSuppressDialogs();
            fxDialogsSuppressed = true;
        }
    } else {
        if (fxDialogsSuppressed) {
            app.endSuppressDialogs();
            fxDialogsSuppressed = false;
        }
    }
}

function fxWithSuppressDialogs(enabled, fn) {
    var shouldSet = (enabled === true || enabled === false);
    var previous = fxDialogsSuppressed;
    if (shouldSet) {
        fxSetSuppressDialogs(enabled === true);
    }
    var result;
    try {
        result = fn();
    } finally {
        if (shouldSet) {
            fxSetSuppressDialogs(previous);
        }
    }
    return result;
}

function fxParseNumericId(value) {
    if (value === undefined || value === null || value === "") {
        return null;
    }
    var parsed = parseInt(value, 10);
    if (isNaN(parsed)) {
        return null;
    }
    return parsed;
}

function fxGetCompId(comp) {
    try {
        if (comp && comp.id !== undefined && comp.id !== null) {
            var parsed = parseInt(comp.id, 10);
            if (!isNaN(parsed)) {
                return parsed;
            }
        }
    } catch (_e) {}
    return null;
}

function fxGetLayerId(layer) {
    try {
        if (layer && layer.id !== undefined && layer.id !== null) {
            var parsed = parseInt(layer.id, 10);
            if (!isNaN(parsed)) {
                return parsed;
            }
        }
    } catch (_e) {}
    return null;
}

function fxResolveComposition(args) {
    var compId = fxParseNumericId(args.compId);
    var compName = args.compName || args.compositionName;
    var compIndex = args.compIndex;
    var i;

    if (compId !== null) {
        for (i = 1; i <= app.project.numItems; i++) {
            var byId = app.project.item(i);
            if (byId instanceof CompItem && fxGetCompId(byId) === compId) {
                return byId;
            }
        }
        throw new Error("Composition not found by id " + compId);
    }

    if (compName) {
        for (i = 1; i <= app.project.numItems; i++) {
            var byName = app.project.item(i);
            if (byName instanceof CompItem && byName.name === compName) {
                return byName;
            }
        }
        throw new Error("Composition not found by name '" + compName + "'");
    }

    if (compIndex !== undefined && compIndex !== null) {
        var parsedCompIndex = parseInt(compIndex, 10);
        if (!isNaN(parsedCompIndex)) {
            var byIndex = app.project.item(parsedCompIndex);
            if (byIndex && byIndex instanceof CompItem) {
                return byIndex;
            }
            throw new Error("Composition not found at index " + parsedCompIndex);
        }
    }

    if (app.project.activeItem && app.project.activeItem instanceof CompItem) {
        return app.project.activeItem;
    }

    for (i = 1; i <= app.project.numItems; i++) {
        var firstComp = app.project.item(i);
        if (firstComp instanceof CompItem) {
            return firstComp;
        }
    }

    throw new Error("No composition found in project");
}

function fxResolveLayer(comp, args) {
    var layerId = fxParseNumericId(args.layerId);
    var layerName = args.layerName;
    var layerIndex = args.layerIndex;
    var j;

    if (layerId !== null) {
        for (j = 1; j <= comp.numLayers; j++) {
            var byId = comp.layer(j);
            if (fxGetLayerId(byId) === layerId) {
                return byId;
            }
        }
        throw new Error("Layer not found by id " + layerId + " in composition '" + comp.name + "'");
    }

    if (layerName) {
        for (j = 1; j <= comp.numLayers; j++) {
            if (comp.layer(j).name === layerName) {
                return comp.layer(j);
            }
        }
        throw new Error("Layer not found by name '" + layerName + "' in composition '" + comp.name + "'");
    }

    if (layerIndex !== undefined && layerIndex !== null) {
        var parsedLayerIndex = parseInt(layerIndex, 10);
        if (!isNaN(parsedLayerIndex) && parsedLayerIndex > 0 && parsedLayerIndex <= comp.numLayers) {
            return comp.layer(parsedLayerIndex);
        }
        throw new Error("Layer index out of bounds: " + layerIndex + " in composition '" + comp.name + "'");
    }

    if (comp.selectedLayers && comp.selectedLayers.length > 0) {
        return comp.selectedLayers[0];
    }

    if (comp.numLayers > 0) {
        return comp.layer(1);
    }

    throw new Error("No layer found in composition '" + comp.name + "'");
}

function fxPushUnique(targetArray, value) {
    if (!value || typeof value !== "string") {
        return;
    }
    for (var i = 0; i < targetArray.length; i++) {
        if (targetArray[i] === value) {
            return;
        }
    }
    targetArray.push(value);
}

function fxAddEffectWithFallback(layer, effectName, effectMatchName) {
    var candidates = [];
    var failures = [];

    fxPushUnique(candidates, effectMatchName);
    fxPushUnique(candidates, effectName);

    var isRampRequest =
        effectMatchName === "ADBE Ramp" ||
        effectName === "ADBE Ramp" ||
        effectName === "Ramp" ||
        effectName === "Gradient Ramp";

    if (isRampRequest) {
        fxPushUnique(candidates, "ADBE Ramp");
        fxPushUnique(candidates, "Ramp");
        fxPushUnique(candidates, "ADBE 4ColorGradient");
        fxPushUnique(candidates, "ADBE 4 Color Gradient");
    }

    if (candidates.length === 0) {
        throw new Error("No valid effect identifier was provided");
    }

    for (var i = 0; i < candidates.length; i++) {
        var candidate = candidates[i];
        try {
            var effect = layer.Effects.addProperty(candidate);
            if (effect) {
                return {
                    effect: effect,
                    identifier: candidate
                };
            }
        } catch (e) {
            failures.push(candidate + ": " + e.toString());
        }
    }

    throw new Error(
        "Failed to add effect. Tried identifiers: " +
        candidates.join(", ") +
        (failures.length ? " | details: " + failures.join(" ; ") : "")
    );
}

// --- applyEffect (from applyEffect.jsx) ---
function applyEffect(args) {
    try {
        var effectName = args.effectName;
        var effectMatchName = args.effectMatchName;
        var presetPath = args.presetPath;
        var effectSettings = args.effectSettings || {};

        if (!effectName && !effectMatchName && !presetPath) {
            throw new Error("You must specify either effectName, effectMatchName, or presetPath");
        }

        var comp = fxResolveComposition(args);
        var layer = fxResolveLayer(comp, args);
        var effectResult;

        if (presetPath) {
            var presetFile = new File(presetPath);
            if (!presetFile.exists) {
                throw new Error("Effect preset file not found: " + presetPath);
            }

            layer.applyPreset(presetFile);
            effectResult = {
                type: "preset",
                name: presetPath.split("/").pop().split("\\").pop(),
                applied: true
            };
        } else {
            var added = fxAddEffectWithFallback(layer, effectName, effectMatchName);
            effectResult = {
                type: "effect",
                name: added.effect.name,
                matchName: added.effect.matchName,
                index: added.effect.propertyIndex,
                usedIdentifier: added.identifier
            };
            applyEffectSettings(added.effect, effectSettings);
        }

        return JSON.stringify({
            status: "success",
            message: "Effect applied successfully",
            effect: effectResult,
            layer: {
                name: layer.name,
                index: layer.index,
                id: fxGetLayerId(layer)
            },
            composition: {
                name: comp.name,
                id: comp.id
            }
        }, null, 2);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

// Helper function to apply effect settings
function applyEffectSettings(effect, settings) {
    if (!fxHasOwnEntries(settings)) {
        return;
    }

    var settingKeys = fxListOwnKeys(settings);
    for (var x = 0; x < settingKeys.length; x++) {
        var propName = settingKeys[x];
        try {
            var property = null;
            try {
                property = effect.property(propName);
            } catch (e) {
                for (var i = 1; i <= effect.numProperties; i++) {
                    var prop = effect.property(i);
                    if (prop.name === propName) {
                        property = prop;
                        break;
                    }
                }
            }
            if (property && property.setValue) {
                property.setValue(settings[propName]);
            }
        } catch (e2) {
            $.writeln("Error setting effect property '" + propName + "': " + e2.toString());
        }
    }
}

function fxApplyTemplateSettings(effect, settings) {
    if (!settings) {
        return;
    }
    var keys = fxListOwnKeys(settings);
    for (var i = 0; i < keys.length; i++) {
        var propName = keys[i];
        try {
            var property = effect.property(propName);
            if (property) {
                property.setValue(settings[propName]);
            }
        } catch (e) {
            $.writeln("Warning: Could not set " + propName + " on effect " + effect.name + ": " + e);
        }
    }
}

function fxAddTemplateEffectWithFallback(layer, primaryMatchName, fallbackMatchNames) {
    var candidates = [];
    var failures = [];
    fxPushUnique(candidates, primaryMatchName);

    if (fallbackMatchNames && fallbackMatchNames.length) {
        for (var i = 0; i < fallbackMatchNames.length; i++) {
            fxPushUnique(candidates, fallbackMatchNames[i]);
        }
    }

    for (var x = 0; x < candidates.length; x++) {
        var candidate = candidates[x];
        try {
            var effect = layer.Effects.addProperty(candidate);
            if (effect) {
                return {
                    effect: effect,
                    identifier: candidate
                };
            }
        } catch (e) {
            failures.push(candidate + ": " + e.toString());
        }
    }

    throw new Error(
        "Failed to add template effect. Tried identifiers: " +
        candidates.join(", ") +
        (failures.length ? " | details: " + failures.join(" ; ") : "")
    );
}

// --- applyEffectTemplate (from applyEffectTemplate.jsx) ---
function applyEffectTemplate(args) {
    try {
        var templateName = args.templateName;
        var customSettings = args.customSettings || {};

        if (!templateName) {
            throw new Error("You must specify a templateName");
        }

        var comp = fxResolveComposition(args);
        var layer = fxResolveLayer(comp, args);

        var templates = {
            "gaussian-blur": {
                effects: [
                    {
                        effectMatchName: "ADBE Gaussian Blur 2",
                        settings: { "Blurriness": customSettings.blurriness || 20 }
                    }
                ]
            },
            "directional-blur": {
                effects: [
                    {
                        effectMatchName: "ADBE Directional Blur",
                        settings: {
                            "Direction": customSettings.direction || 0,
                            "Blur Length": customSettings.length || 10
                        }
                    }
                ]
            },
            "color-balance": {
                effects: [
                    {
                        effectMatchName: "ADBE Color Balance (HLS)",
                        settings: {
                            "Hue": customSettings.hue || 0,
                            "Lightness": customSettings.lightness || 0,
                            "Saturation": customSettings.saturation || 0
                        }
                    }
                ]
            },
            "brightness-contrast": {
                effects: [
                    {
                        effectMatchName: "ADBE Brightness & Contrast 2",
                        settings: {
                            "Brightness": customSettings.brightness || 0,
                            "Contrast": customSettings.contrast || 0,
                            "Use Legacy": false
                        }
                    }
                ]
            },
            "curves": {
                effects: [
                    {
                        effectMatchName: "ADBE CurvesCustom",
                        settings: {}
                    }
                ]
            },
            "glow": {
                effects: [
                    {
                        effectMatchName: "ADBE Glow",
                        settings: {
                            "Glow Threshold": customSettings.threshold || 50,
                            "Glow Radius": customSettings.radius || 15,
                            "Glow Intensity": customSettings.intensity || 1
                        }
                    }
                ]
            },
            "drop-shadow": {
                effects: [
                    {
                        effectMatchName: "ADBE Drop Shadow",
                        settings: {
                            "Shadow Color": customSettings.color || [0, 0, 0, 1],
                            "Opacity": customSettings.opacity || 50,
                            "Direction": customSettings.direction || 135,
                            "Distance": customSettings.distance || 10,
                            "Softness": customSettings.softness || 10
                        }
                    }
                ]
            },
            "smooth-gradient": {
                effects: [
                    {
                        effectMatchName: "ADBE Ramp",
                        fallbackMatchNames: ["Ramp", "ADBE 4ColorGradient", "ADBE 4 Color Gradient"],
                        settings: {
                            "Start Color": customSettings.startColor || [0.02, 0.08, 0.2],
                            "End Color": customSettings.endColor || [0.75, 0.85, 1.0],
                            "Start of Ramp": customSettings.startPoint || [0, 0],
                            "End of Ramp": customSettings.endPoint || [1920, 1080],
                            "Ramp Scatter": customSettings.scatter || 0,
                            "Blend With Original": customSettings.blend || 0
                        }
                    }
                ]
            },
            "cinematic-look": {
                effects: [
                    {
                        effectMatchName: "ADBE CurvesCustom",
                        settings: {}
                    },
                    {
                        effectMatchName: "ADBE Vibrance",
                        settings: {
                            "Vibrance": 15,
                            "Saturation": -5
                        }
                    }
                ]
            },
            "text-pop": {
                effects: [
                    {
                        effectMatchName: "ADBE Drop Shadow",
                        settings: {
                            "Shadow Color": [0, 0, 0, 1],
                            "Opacity": 75,
                            "Distance": 5,
                            "Softness": 10
                        }
                    },
                    {
                        effectMatchName: "ADBE Glow",
                        settings: {
                            "Glow Threshold": 50,
                            "Glow Radius": 10,
                            "Glow Intensity": 1.5
                        }
                    }
                ]
            }
        };

        var template = templates[templateName];
        if (!template) {
            var availableTemplates = fxListOwnKeys(templates).join(", ");
            throw new Error("Template '" + templateName + "' not found. Available templates: " + availableTemplates);
        }

        var appliedEffects = [];
        var effects = template.effects || [];
        for (var i = 0; i < effects.length; i++) {
            var effectData = effects[i];
            var added = fxAddTemplateEffectWithFallback(layer, effectData.effectMatchName, effectData.fallbackMatchNames || []);
            fxApplyTemplateSettings(added.effect, effectData.settings || {});
            appliedEffects.push({
                name: added.effect.name,
                matchName: added.effect.matchName,
                usedIdentifier: added.identifier
            });
        }

        return JSON.stringify({
            status: "success",
            message: "Effect template '" + templateName + "' applied successfully",
            appliedEffects: appliedEffects,
            layer: {
                name: layer.name,
                index: layer.index,
                id: fxGetLayerId(layer)
            },
            composition: {
                name: comp.name,
                id: comp.id
            }
        }, null, 2);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function fxHasExplicitLayerTarget(args) {
    return args.layerId !== undefined ||
        args.layerName !== undefined ||
        args.layerIndex !== undefined;
}

function fxResolveProbeLayer(comp, args) {
    if (fxHasExplicitLayerTarget(args)) {
        return {
            layer: fxResolveLayer(comp, args),
            cleanup: false
        };
    }

    if (comp.selectedLayers && comp.selectedLayers.length > 0) {
        return {
            layer: comp.selectedLayers[0],
            cleanup: false
        };
    }

    if (comp.numLayers > 0) {
        return {
            layer: comp.layer(1),
            cleanup: false
        };
    }

    var probeLayer = comp.layers.addSolid(
        [0.5, 0.5, 0.5],
        "__mcp_probe_layer__",
        Math.max(1, comp.width),
        Math.max(1, comp.height),
        1,
        Math.max(1, comp.duration)
    );
    probeLayer.enabled = false;
    return {
        layer: probeLayer,
        cleanup: true
    };
}

function fxKnownEffectsCatalog() {
    return [
        { name: "Gaussian Blur", matchName: "ADBE Gaussian Blur 2", category: "Blur & Sharpen" },
        { name: "Directional Blur", matchName: "ADBE Directional Blur", category: "Blur & Sharpen" },
        { name: "Brightness & Contrast", matchName: "ADBE Brightness & Contrast 2", category: "Color Correction" },
        { name: "Color Balance (HLS)", matchName: "ADBE Color Balance (HLS)", category: "Color Correction" },
        { name: "Curves", matchName: "ADBE CurvesCustom", category: "Color Correction" },
        { name: "Vibrance", matchName: "ADBE Vibrance", category: "Color Correction" },
        { name: "Glow", matchName: "ADBE Glow", category: "Stylize" },
        { name: "Drop Shadow", matchName: "ADBE Drop Shadow", category: "Perspective" },
        { name: "Gradient Ramp", matchName: "ADBE Ramp", category: "Generate" },
        { name: "4 Color Gradient", matchName: "ADBE 4ColorGradient", category: "Generate" },
        { name: "Fractal Noise", matchName: "ADBE Fractal Noise", category: "Noise & Grain" },
        { name: "Noise", matchName: "ADBE Noise", category: "Noise & Grain" }
    ];
}

function fxProbeEffect(layer, entry) {
    var candidates = [];
    var failures = [];
    fxPushUnique(candidates, entry.matchName);
    fxPushUnique(candidates, entry.name);

    if (entry.matchName === "ADBE Ramp") {
        fxPushUnique(candidates, "Ramp");
        fxPushUnique(candidates, "ADBE 4ColorGradient");
        fxPushUnique(candidates, "ADBE 4 Color Gradient");
    }

    for (var i = 0; i < candidates.length; i++) {
        var candidate = candidates[i];
        var addedEffect = null;
        try {
            addedEffect = layer.Effects.addProperty(candidate);
            if (addedEffect) {
                var resolvedName = addedEffect.name;
                var resolvedMatchName = addedEffect.matchName;
                try {
                    addedEffect.remove();
                } catch (_removeErr) {}
                return {
                    available: true,
                    usedIdentifier: candidate,
                    resolvedName: resolvedName,
                    resolvedMatchName: resolvedMatchName
                };
            }
        } catch (e) {
            failures.push(candidate + ": " + e.toString());
        }
    }

    return {
        available: false,
        error: failures.join(" ; ")
    };
}

function fxSerializeValue(value) {
    if (value === null || value === undefined) {
        return value;
    }
    var t = typeof value;
    if (t === "number" || t === "string" || t === "boolean") {
        return value;
    }
    if (value instanceof Array) {
        var arr = [];
        for (var i = 0; i < value.length; i++) {
            arr.push(fxSerializeValue(value[i]));
        }
        return arr;
    }
    try {
        return value.toString();
    } catch (_e) {}
    return null;
}

function fxDescribeEffectProperties(effect) {
    var properties = [];

    for (var i = 1; i <= effect.numProperties; i++) {
        var prop = effect.property(i);
        if (!prop) {
            continue;
        }

        var row = {
            index: i,
            name: prop.name || "",
            matchName: prop.matchName || "",
            propertyValueType: prop.propertyValueType,
            canSetExpression: !!prop.canSetExpression
        };

        try {
            if (prop.hasMin) {
                row.minValue = prop.minValue;
            }
        } catch (_minErr) {}

        try {
            if (prop.hasMax) {
                row.maxValue = prop.maxValue;
            }
        } catch (_maxErr) {}

        try {
            row.currentValue = fxSerializeValue(prop.value);
        } catch (_valueErr) {}

        properties.push(row);
    }

    return properties;
}

function listSupportedEffects(args) {
    var probeContext = null;

    try {
        var options = args || {};
        var includeUnavailable = options.includeUnavailable === true;
        var comp = fxResolveComposition(options);
        probeContext = fxResolveProbeLayer(comp, options);
        var probeLayer = probeContext.layer;
        var catalog = fxKnownEffectsCatalog();
        var effects = [];
        var availableCount = 0;
        var unavailableCount = 0;

        for (var i = 0; i < catalog.length; i++) {
            var entry = catalog[i];
            var probe = fxProbeEffect(probeLayer, entry);
            if (probe.available) {
                availableCount++;
            } else {
                unavailableCount++;
            }
            if (probe.available || includeUnavailable) {
                effects.push({
                    name: entry.name,
                    matchName: entry.matchName,
                    category: entry.category,
                    available: probe.available,
                    usedIdentifier: probe.usedIdentifier || null,
                    resolvedName: probe.resolvedName || null,
                    resolvedMatchName: probe.resolvedMatchName || null,
                    error: probe.error || null
                });
            }
        }

        return JSON.stringify({
            status: "success",
            composition: {
                id: fxGetCompId(comp),
                name: comp.name
            },
            probeLayer: {
                id: fxGetLayerId(probeLayer),
                name: probeLayer.name,
                index: probeLayer.index,
                temporary: probeContext.cleanup
            },
            summary: {
                catalogSize: catalog.length,
                availableCount: availableCount,
                unavailableCount: unavailableCount
            },
            effects: effects
        }, null, 2);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    } finally {
        if (probeContext && probeContext.cleanup && probeContext.layer) {
            try {
                probeContext.layer.remove();
            } catch (_cleanupError) {}
        }
    }
}

function describeEffect(args) {
    var probeContext = null;
    var added = null;

    try {
        var options = args || {};
        var effectName = options.effectName;
        var effectMatchName = options.effectMatchName;
        if (!effectName && !effectMatchName) {
            throw new Error("You must specify either effectName or effectMatchName");
        }

        var comp = fxResolveComposition(options);
        probeContext = fxResolveProbeLayer(comp, options);
        var layer = probeContext.layer;
        added = fxAddEffectWithFallback(layer, effectName, effectMatchName);
        var effect = added.effect;
        var properties = fxDescribeEffectProperties(effect);

        return JSON.stringify({
            status: "success",
            composition: {
                id: fxGetCompId(comp),
                name: comp.name
            },
            layer: {
                id: fxGetLayerId(layer),
                name: layer.name,
                index: layer.index,
                temporary: probeContext.cleanup
            },
            effect: {
                name: effect.name,
                matchName: effect.matchName,
                usedIdentifier: added.identifier,
                propertyCount: properties.length,
                properties: properties
            }
        }, null, 2);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    } finally {
        if (added && added.effect) {
            try {
                added.effect.remove();
            } catch (_removeEffectErr) {}
        }
        if (probeContext && probeContext.cleanup && probeContext.layer) {
            try {
                probeContext.layer.remove();
            } catch (_cleanupErr) {}
        }
    }
}

function fxResolveRenderQueueItem(queueIndex) {
    var rq = app.project.renderQueue;
    if (!rq) {
        throw new Error("Render queue is not available");
    }
    var index = parseInt(queueIndex, 10);
    if (isNaN(index) || index < 1) {
        throw new Error("queueIndex must be a positive integer");
    }
    var item = null;
    try {
        if (rq.item) {
            item = rq.item(index);
        }
    } catch (_e) {}
    if (!item && rq.items) {
        try {
            item = rq.items[index];
        } catch (_e2) {}
        if (!item && index > 0) {
            try {
                item = rq.items[index - 1];
            } catch (_e3) {}
        }
    }
    if (!item) {
        throw new Error("Render queue item not found at index " + index);
    }
    return item;
}

function fxGetRenderStatusName(statusValue) {
    if (statusValue === null || statusValue === undefined) {
        return null;
    }
    if (typeof RQItemStatus === "undefined") {
        return "" + statusValue;
    }
    try {
        if (statusValue === RQItemStatus.UNQUEUED) return "UNQUEUED";
        if (statusValue === RQItemStatus.QUEUED) return "QUEUED";
        if (statusValue === RQItemStatus.NEEDS_OUTPUT) return "NEEDS_OUTPUT";
        if (statusValue === RQItemStatus.RENDERING) return "RENDERING";
        if (statusValue === RQItemStatus.USER_STOPPED) return "USER_STOPPED";
        if (statusValue === RQItemStatus.ERR_STOPPED) return "ERR_STOPPED";
        if (statusValue === RQItemStatus.DONE) return "DONE";
        if (statusValue === RQItemStatus.WILL_CONTINUE) return "WILL_CONTINUE";
    } catch (_e) {}
    return "" + statusValue;
}

function fxRenderQueueSnapshot(includeItems) {
    var rq = app.project ? app.project.renderQueue : null;
    if (!rq) {
        return {
            available: false,
            isRendering: false,
            totalItems: 0,
            items: []
        };
    }

    var total = 0;
    try {
        total = rq.numItems || 0;
    } catch (_e) {}

    var snapshot = {
        available: true,
        isRendering: false,
        totalItems: total,
        items: []
    };

    try {
        snapshot.isRendering = rq.rendering === true;
    } catch (_e2) {}

    if (includeItems === false) {
        return snapshot;
    }

    for (var i = 1; i <= total; i++) {
        var item = null;
        try {
            item = rq.item(i);
        } catch (_itemErr) {}
        if (!item) {
            continue;
        }

        var statusValue = null;
        try {
            statusValue = item.status;
        } catch (_statusErr) {}

        var outputPath = null;
        try {
            var om = item.outputModule(1);
            if (om && om.file) {
                outputPath = om.file.fsName;
            }
        } catch (_omErr) {}

        var compInfo = null;
        try {
            if (item.comp) {
                compInfo = {
                    id: fxGetCompId(item.comp),
                    name: item.comp.name
                };
            }
        } catch (_compErr) {}

        snapshot.items.push({
            queueIndex: i,
            status: statusValue,
            statusName: fxGetRenderStatusName(statusValue),
            render: item.render === true,
            outputPath: outputPath,
            composition: compInfo
        });
    }

    return snapshot;
}

function fxRenderItemDiagnostics(item, queueIndex) {
    var statusValue = null;
    try {
        statusValue = item.status;
    } catch (_statusErr) {}

    var outputPath = null;
    var outputExists = null;
    try {
        var om = item.outputModule(1);
        if (om && om.file) {
            outputPath = om.file.fsName;
            outputExists = om.file.exists === true;
        }
    } catch (_omErr) {}

    var startTime = null;
    try {
        if (item.startTime) {
            startTime = item.startTime.toString();
        }
    } catch (_startErr) {}

    var endTime = null;
    try {
        if (item.endTime) {
            endTime = item.endTime.toString();
        }
    } catch (_endErr) {}

    return {
        queueIndex: queueIndex,
        status: statusValue,
        statusName: fxGetRenderStatusName(statusValue),
        render: item.render === true,
        outputPath: outputPath,
        outputExists: outputExists,
        startTime: startTime,
        endTime: endTime
    };
}

function fxCanToggleRenderFlag(statusValue) {
    if (typeof RQItemStatus === "undefined") {
        return true;
    }
    try {
        if (statusValue === RQItemStatus.QUEUED) return true;
        if (statusValue === RQItemStatus.UNQUEUED) return true;
        if (statusValue === RQItemStatus.NEEDS_OUTPUT) return true;
        return false;
    } catch (_e) {
        return true;
    }
}

function fxResolveCloseOption(rawValue, defaultName) {
    if (typeof CloseOptions === "undefined") {
        throw new Error("CloseOptions is not available in this host.");
    }
    var name = rawValue;
    if (name === undefined || name === null || name === "") {
        name = defaultName || "DO_NOT_SAVE_CHANGES";
    }
    name = ("" + name).toUpperCase();

    if (name === "SAVE" || name === "SAVE_CHANGES") {
        return {
            key: "SAVE_CHANGES",
            value: CloseOptions.SAVE_CHANGES
        };
    }
    if (
        name === "DO_NOT_SAVE" ||
        name === "DONT_SAVE" ||
        name === "DO_NOT_SAVE_CHANGES"
    ) {
        return {
            key: "DO_NOT_SAVE_CHANGES",
            value: CloseOptions.DO_NOT_SAVE_CHANGES
        };
    }
    if (name === "PROMPT" || name === "PROMPT_TO_SAVE_CHANGES") {
        return {
            key: "PROMPT_TO_SAVE_CHANGES",
            value: CloseOptions.PROMPT_TO_SAVE_CHANGES
        };
    }
    throw new Error("Unsupported closeOption: " + rawValue);
}

function fxCurrentProjectInfo() {
    var proj = app.project;
    var path = null;
    if (proj && proj.file) {
        path = proj.file.fsName;
    }
    var dirty = null;
    try {
        dirty = proj.dirty;
    } catch (_e) {}
    return {
        name: (proj && proj.file) ? proj.file.name : "Untitled Project",
        path: path,
        dirty: dirty,
        numItems: proj ? proj.numItems : 0
    };
}

function fxCloseProjectWithMode(options, defaultCloseOptionName, interactive) {
    if (!app.project) {
        throw new Error("No project is currently open.");
    }
    var closeOption = fxResolveCloseOption(options.closeOption, defaultCloseOptionName || "DO_NOT_SAVE_CHANGES");
    var saveAsPath = options.saveAsPath || options.filePath || options.path || null;

    if (closeOption.key === "PROMPT_TO_SAVE_CHANGES") {
        if (!interactive) {
            throw new Error(
                "PROMPT_TO_SAVE_CHANGES is not supported in non-interactive mode. " +
                "Use interactive=true with suppressDialogs=false, or use SAVE_CHANGES/DO_NOT_SAVE_CHANGES."
            );
        }
    }

    if (closeOption.key === "SAVE_CHANGES") {
        var existingFile = null;
        try {
            existingFile = app.project.file;
        } catch (_fileErr) {}

        if (existingFile && existingFile.exists === true) {
            app.project.save();
        } else {
            if (saveAsPath) {
                var saveFile = new File(saveAsPath);
                fxEnsureParentFolder(saveFile);
                app.project.save(saveFile);
            } else if (!interactive) {
                throw new Error(
                    "Current project has no concrete file path. " +
                    "Provide saveAsPath/filePath/path before closing with SAVE_CHANGES in non-interactive mode."
                );
            }
            // interactive mode without explicit path is allowed:
            // app.project.close(SAVE_CHANGES) may show Save As dialog for user input.
        }
    }

    app.project.close(closeOption.value);
    return closeOption.key;
}

function saveFramePng(args) {
    try {
        var options = args || {};
        var outputPath = options.outputPath;
        if (!outputPath) {
            throw new Error("outputPath is required");
        }
        var comp = fxResolveComposition(options);
        var timeSeconds = fxGetNumberArg(options.timeSeconds, comp.time);
        var overwrite = fxGetBooleanArg(options, "overwrite", true);
        var suppressDialogs = fxGetBooleanArg(options, "suppressDialogs", true);

        return fxWithSuppressDialogs(suppressDialogs, function () {
            var file = new File(outputPath);
            fxEnsureParentFolder(file);
            if (file.exists) {
                if (!overwrite) {
                    throw new Error("output file already exists");
                }
                if (!file.remove()) {
                    throw new Error("failed to remove existing file");
                }
            }
            comp.saveFrameToPng(timeSeconds, file);
            return JSON.stringify({
                status: "success",
                composition: {
                    id: fxGetCompId(comp),
                    name: comp.name
                },
                timeSeconds: timeSeconds,
                outputPath: file.fsName,
                fileExists: file.exists === true
            }, null, 2);
        });
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function renderQueueAdd(args) {
    try {
        var options = args || {};
        var outputPath = options.outputPath;
        if (!outputPath) {
            throw new Error("outputPath is required");
        }
        var comp = fxResolveComposition(options);
        var suppressDialogs = fxGetBooleanArg(options, "suppressDialogs", true);

        return fxWithSuppressDialogs(suppressDialogs, function () {
            var rqItem = app.project.renderQueue.items.add(comp);
            var renderSettingsTemplate = options.renderSettingsTemplate;
            if (renderSettingsTemplate && renderSettingsTemplate !== "") {
                rqItem.applyTemplate(renderSettingsTemplate);
            }
            var timeSpanStart = fxGetNumberArg(options.timeSpanStart, null);
            if (timeSpanStart !== null) {
                rqItem.timeSpanStart = timeSpanStart;
            }
            var timeSpanDuration = fxGetNumberArg(options.timeSpanDuration, null);
            if (timeSpanDuration !== null) {
                rqItem.timeSpanDuration = timeSpanDuration;
            }
            var outputModule = rqItem.outputModule(1);
            var outputModuleTemplate = options.outputModuleTemplate;
            if (outputModuleTemplate && outputModuleTemplate !== "") {
                outputModule.applyTemplate(outputModuleTemplate);
            }
            var file = new File(outputPath);
            fxEnsureParentFolder(file);
            outputModule.file = file;

            var queueIndex = (rqItem.index !== undefined && rqItem.index !== null)
                ? rqItem.index
                : app.project.renderQueue.numItems;

            return JSON.stringify({
                status: "success",
                composition: {
                    id: fxGetCompId(comp),
                    name: comp.name
                },
                queueIndex: queueIndex,
                outputPath: file.fsName,
                renderSettingsTemplate: renderSettingsTemplate || null,
                outputModuleTemplate: outputModuleTemplate || null
            }, null, 2);
        });
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function renderQueueStatus(args) {
    try {
        var options = args || {};
        var queueIndex = options.queueIndex;
        if (queueIndex === undefined || queueIndex === null) {
            throw new Error("queueIndex is required");
        }
        var item = fxResolveRenderQueueItem(queueIndex);
        var outputPath = null;
        try {
            var om = item.outputModule(1);
            if (om && om.file) {
                outputPath = om.file.fsName;
            }
        } catch (_omErr) {}
        var compInfo = null;
        try {
            if (item.comp) {
                compInfo = {
                    id: fxGetCompId(item.comp),
                    name: item.comp.name
                };
            }
        } catch (_compErr) {}
        var statusValue = null;
        try {
            statusValue = item.status;
        } catch (_statusErr) {}
        var elapsedSeconds = null;
        try {
            elapsedSeconds = item.elapsedSeconds;
        } catch (_elapsedErr) {}
        var startTime = null;
        try {
            if (item.startTime) {
                startTime = item.startTime.toString();
            }
        } catch (_startErr) {}
        var endTime = null;
        try {
            if (item.endTime) {
                endTime = item.endTime.toString();
            }
        } catch (_endErr) {}
        var renderEnabled = null;
        try {
            renderEnabled = item.render;
        } catch (_renderErr) {}

        return JSON.stringify({
            status: "success",
            queueIndex: parseInt(queueIndex, 10),
            renderStatus: statusValue,
            elapsedSeconds: elapsedSeconds,
            startTime: startTime,
            endTime: endTime,
            render: renderEnabled,
            composition: compInfo,
            outputPath: outputPath
        }, null, 2);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function renderQueueStart(args) {
    var renderStateBackup = null;
    var previousOnError = null;
    var renderErrors = [];
    try {
        var options = args || {};
        var suppressDialogs = fxGetBooleanArg(options, "suppressDialogs", true);
        var includeItems = fxGetBooleanArg(options, "includeItems", true);
        var targetQueueIndex = fxGetNumberArg(options.queueIndex, null);
        if (targetQueueIndex !== null) {
            targetQueueIndex = parseInt(targetQueueIndex, 10);
            if (isNaN(targetQueueIndex) || targetQueueIndex < 1) {
                throw new Error("queueIndex must be a positive integer");
            }
        }

        return fxWithSuppressDialogs(suppressDialogs, function () {
            var rq = app.project.renderQueue;
            if (!rq) {
                throw new Error("Render queue is not available");
            }
            if (!rq.numItems || rq.numItems < 1) {
                throw new Error("Render queue is empty");
            }

            if (targetQueueIndex !== null) {
                fxResolveRenderQueueItem(targetQueueIndex);
                renderStateBackup = [];
                for (var i = 1; i <= rq.numItems; i++) {
                    var item = fxResolveRenderQueueItem(i);
                    var currentRender = item.render === true;
                    var desiredRender = (i === targetQueueIndex);
                    if (currentRender === desiredRender) {
                        continue;
                    }

                    var statusValue = null;
                    try {
                        statusValue = item.status;
                    } catch (_statusErr) {}

                    if (!fxCanToggleRenderFlag(statusValue)) {
                        if (i === targetQueueIndex) {
                            throw new Error(
                                "Cannot enable rendering for queue item " + i +
                                " with status " + fxGetRenderStatusName(statusValue) + "."
                            );
                        }
                        continue;
                    }

                    item.render = desiredRender;
                    renderStateBackup.push({
                        queueIndex: i,
                        render: currentRender
                    });
                }
            }

            var targetBefore = null;
            if (targetQueueIndex !== null) {
                targetBefore = fxRenderItemDiagnostics(
                    fxResolveRenderQueueItem(targetQueueIndex),
                    targetQueueIndex
                );
            }

            previousOnError = app.onError;
            app.onError = function (errString, severityString) {
                try {
                    renderErrors.push({
                        message: "" + errString,
                        severity: severityString ? ("" + severityString) : null,
                        timestamp: fxDateToIsoString(new Date())
                    });
                } catch (_captureErr) {}
            };

            var before = fxRenderQueueSnapshot(includeItems);
            var startedAt = new Date();
            rq.render();
            var finishedAt = new Date();
            var after = fxRenderQueueSnapshot(includeItems);

            var targetAfter = null;
            var targetDone = null;
            if (targetQueueIndex !== null) {
                var targetItem = fxResolveRenderQueueItem(targetQueueIndex);
                targetAfter = fxRenderItemDiagnostics(targetItem, targetQueueIndex);
                try {
                    targetDone = targetItem.status === RQItemStatus.DONE;
                } catch (_doneErr) {
                    targetDone = null;
                }
            }

            var outputExists = null;
            if (targetAfter) {
                outputExists = targetAfter.outputExists;
            }

            var blockingErrors = [];
            for (var eIdx = 0; eIdx < renderErrors.length; eIdx++) {
                var evt = renderErrors[eIdx];
                var sev = evt && evt.severity ? ("" + evt.severity).toUpperCase() : "";
                if (sev === "PROGRESS" || sev === "INFO") {
                    continue;
                }
                blockingErrors.push(evt);
            }

            var successState = true;
            if (blockingErrors.length > 0) {
                successState = false;
            }
            if (targetDone === false) {
                successState = false;
            }
            if (outputExists === false) {
                successState = false;
            }

            return JSON.stringify({
                status: successState ? "success" : "error",
                message: successState
                    ? "Render queue processing completed."
                    : "Render queue did not finish cleanly. See diagnostics.",
                startedAt: fxDateToIsoString(startedAt),
                finishedAt: fxDateToIsoString(finishedAt),
                durationSeconds: (finishedAt.getTime() - startedAt.getTime()) / 1000,
                queueIndex: targetQueueIndex,
                targetBefore: targetBefore,
                targetAfter: targetAfter,
                targetDone: targetDone,
                outputExists: outputExists,
                errors: blockingErrors,
                events: renderErrors,
                before: before,
                after: after
            }, null, 2);
        });
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    } finally {
        try {
            app.onError = previousOnError;
        } catch (_restoreOnErrorErr) {}

        if (renderStateBackup && app.project && app.project.renderQueue) {
            for (var b = 0; b < renderStateBackup.length; b++) {
                try {
                    var state = renderStateBackup[b];
                    var rqItem = fxResolveRenderQueueItem(state.queueIndex);
                    rqItem.render = state.render;
                } catch (_restoreErr) {}
            }
        }
    }
}

function renderQueueIsRendering(args) {
    try {
        var options = args || {};
        var includeItems = fxGetBooleanArg(options, "includeItems", true);
        var snapshot = fxRenderQueueSnapshot(includeItems);
        var queueIndex = fxGetNumberArg(options.queueIndex, null);
        var targetItem = null;

        if (queueIndex !== null) {
            var item = fxResolveRenderQueueItem(queueIndex);
            var statusValue = null;
            try {
                statusValue = item.status;
            } catch (_statusErr) {}
            targetItem = {
                queueIndex: parseInt(queueIndex, 10),
                status: statusValue,
                statusName: fxGetRenderStatusName(statusValue),
                render: item.render === true
            };
        }

        return JSON.stringify({
            status: "success",
            isRendering: snapshot.isRendering === true,
            queue: snapshot,
            targetItem: targetItem
        }, null, 2);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function projectOpen(args) {
    try {
        var options = args || {};
        var filePath = options.filePath || options.path || options.projectPath;
        if (!filePath) {
            throw new Error("filePath is required");
        }
        var closeCurrent = fxGetBooleanArg(options, "closeCurrent", true);
        var closeOption = fxResolveCloseOption(options.closeOption, "DO_NOT_SAVE_CHANGES");
        var interactive = fxGetBooleanArg(options, "interactive", false);
        var suppressDialogs = interactive ? false : fxGetBooleanArg(options, "suppressDialogs", true);

        return fxWithSuppressDialogs(suppressDialogs, function () {
            if (closeCurrent && app.project) {
                closeOption.key = fxCloseProjectWithMode(options, "DO_NOT_SAVE_CHANGES", interactive);
            }
            var file = new File(filePath);
            if (!file.exists) {
                throw new Error("Project file not found: " + filePath);
            }
            app.open(file);
            return JSON.stringify({
                status: "success",
                action: "opened",
                project: fxCurrentProjectInfo(),
                closeOption: closeOption.key
            }, null, 2);
        });
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function projectClose(args) {
    try {
        var options = args || {};
        var closeOption = fxResolveCloseOption(options.closeOption, "DO_NOT_SAVE_CHANGES");
        var interactive = fxGetBooleanArg(options, "interactive", false);
        var suppressDialogs = interactive ? false : fxGetBooleanArg(options, "suppressDialogs", true);
        var before = fxCurrentProjectInfo();

        return fxWithSuppressDialogs(suppressDialogs, function () {
            closeOption.key = fxCloseProjectWithMode(options, "DO_NOT_SAVE_CHANGES", interactive);
            return JSON.stringify({
                status: "success",
                action: "closed",
                closeOption: closeOption.key,
                closedProject: before,
                currentProject: fxCurrentProjectInfo()
            }, null, 2);
        });
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function projectSave(args) {
    try {
        var options = args || {};
        var saveAsPath = options.saveAsPath || options.filePath || options.path || null;
        var interactive = fxGetBooleanArg(options, "interactive", false);
        var suppressDialogs = interactive ? false : fxGetBooleanArg(options, "suppressDialogs", true);

        return fxWithSuppressDialogs(suppressDialogs, function () {
            if (!app.project) {
                throw new Error("No project is currently open.");
            }

            if (saveAsPath) {
                var file = new File(saveAsPath);
                fxEnsureParentFolder(file);
                app.project.save(file);
            } else {
                var existingFile = null;
                try {
                    existingFile = app.project.file;
                } catch (_fileErr) {}

                if (!existingFile || existingFile.exists !== true) {
                    if (!interactive) {
                        throw new Error(
                            "Current project is not saved to a concrete file path. " +
                            "Provide saveAsPath/filePath/path to save without dialogs, or set interactive=true."
                        );
                    }
                }
                app.project.save();
            }

            return JSON.stringify({
                status: "success",
                action: "saved",
                project: fxCurrentProjectInfo()
            }, null, 2);
        });
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function projectSaveAs(args) {
    try {
        var options = args || {};
        var filePath = options.filePath || options.path || options.saveAsPath;
        if (!filePath) {
            throw new Error("filePath is required");
        }
        options.saveAsPath = filePath;
        return projectSave(options);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function applicationQuit(args) {
    try {
        var options = args || {};
        var closeProject = fxGetBooleanArg(options, "closeProject", true);
        var closeOption = fxResolveCloseOption(options.closeOption, "DO_NOT_SAVE_CHANGES");
        var interactive = fxGetBooleanArg(options, "interactive", false);
        var suppressDialogs = interactive ? false : fxGetBooleanArg(options, "suppressDialogs", true);
        var before = fxCurrentProjectInfo();

        return fxWithSuppressDialogs(suppressDialogs, function () {
            if (closeProject && app.project) {
                closeOption.key = fxCloseProjectWithMode(options, "DO_NOT_SAVE_CHANGES", interactive);
            } else if (!closeProject && app.project) {
                var dirty = false;
                try {
                    dirty = app.project.dirty === true;
                } catch (_dirtyErr) {}
                if (dirty && !interactive) {
                    throw new Error(
                        "closeProject=false is not allowed when the current project has unsaved changes. " +
                        "Use closeProject=true with closeOption/saveAsPath, or set interactive=true."
                    );
                }
            }
            return JSON.stringify({
                status: "success",
                action: "quit-requested",
                closeProject: closeProject,
                closeOption: closeOption.key,
                previousProject: before,
                currentProject: fxCurrentProjectInfo(),
                _quitRequested: true
            }, null, 2);
        });
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function setCurrentTime(args) {
    try {
        var options = args || {};
        var timeSeconds = fxGetNumberArg(options.timeSeconds, null);
        if (timeSeconds === null) {
            throw new Error("timeSeconds is required");
        }
        var comp = fxResolveComposition(options);
        var suppressDialogs = fxGetBooleanArg(options, "suppressDialogs", true);

        return fxWithSuppressDialogs(suppressDialogs, function () {
            comp.time = timeSeconds;
            return JSON.stringify({
                status: "success",
                composition: {
                    id: fxGetCompId(comp),
                    name: comp.name
                },
                timeSeconds: comp.time
            }, null, 2);
        });
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function getCurrentTime(args) {
    try {
        var options = args || {};
        var comp = fxResolveComposition(options);
        return JSON.stringify({
            status: "success",
            composition: {
                id: fxGetCompId(comp),
                name: comp.name
            },
            timeSeconds: comp.time
        }, null, 2);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function setWorkArea(args) {
    try {
        var options = args || {};
        var workAreaStart = fxGetNumberArg(options.workAreaStart, null);
        var workAreaDuration = fxGetNumberArg(options.workAreaDuration, null);
        if (workAreaStart === null || workAreaDuration === null) {
            throw new Error("workAreaStart and workAreaDuration are required");
        }
        var comp = fxResolveComposition(options);
        var suppressDialogs = fxGetBooleanArg(options, "suppressDialogs", true);

        return fxWithSuppressDialogs(suppressDialogs, function () {
            comp.workAreaStart = workAreaStart;
            comp.workAreaDuration = workAreaDuration;
            return JSON.stringify({
                status: "success",
                composition: {
                    id: fxGetCompId(comp),
                    name: comp.name
                },
                workAreaStart: comp.workAreaStart,
                workAreaDuration: comp.workAreaDuration
            }, null, 2);
        });
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function getWorkArea(args) {
    try {
        var options = args || {};
        var comp = fxResolveComposition(options);
        return JSON.stringify({
            status: "success",
            composition: {
                id: fxGetCompId(comp),
                name: comp.name
            },
            workAreaStart: comp.workAreaStart,
            workAreaDuration: comp.workAreaDuration
        }, null, 2);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function getCompositionMarkers(args) {
    try {
        var options = args || {};
        var comp = fxResolveComposition(options);
        var markerProperty = comp.markerProperty;
        var markers = [];

        if (markerProperty) {
            for (var i = 1; i <= markerProperty.numKeys; i++) {
                var markerValue = markerProperty.keyValue(i);
                var timeSeconds = markerProperty.keyTime(i);
                var marker = {
                    index: i,
                    timeSeconds: timeSeconds,
                    frame: Math.round(timeSeconds * comp.frameRate),
                    comment: markerValue.comment,
                    chapter: markerValue.chapter,
                    url: markerValue.url,
                    frameTarget: markerValue.frameTarget,
                    cuePointName: markerValue.cuePointName,
                    duration: markerValue.duration,
                    eventCuePoint: markerValue.eventCuePoint
                };

                try {
                    marker.protectedRegion = markerValue.protectedRegion;
                } catch (_protectedRegionError) {}

                try {
                    marker.label = markerValue.label;
                } catch (_labelError) {}

                try {
                    var rawParameters = markerValue.getParameters();
                    var parameters = {};
                    if (rawParameters) {
                        for (var p = 0; p < rawParameters.length; p += 2) {
                            parameters[rawParameters[p]] = rawParameters[p + 1];
                        }
                    }
                    marker.parameters = parameters;
                } catch (_parametersError) {
                    marker.parameters = {};
                }

                markers.push(marker);
            }
        }

        return JSON.stringify({
            status: "success",
            composition: {
                id: fxGetCompId(comp),
                name: comp.name,
                frameRate: comp.frameRate,
                duration: comp.duration
            },
            markerCount: markers.length,
            markers: markers
        }, null, 2);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function cleanupPreviewFolder(args) {
    try {
        var options = args || {};
        var folderPath = options.folderPath;
        if (!folderPath) {
            throw new Error("folderPath is required");
        }
        var extension = options.extension || "png";
        extension = extension.toLowerCase();
        if (extension.charAt(0) === ".") {
            extension = extension.substring(1);
        }
        var prefix = options.prefix;
        var maxAgeSeconds = fxGetNumberArg(options.maxAgeSeconds, null);

        var folder = new Folder(folderPath);
        if (!folder.exists) {
            return JSON.stringify({
                status: "success",
                folderPath: folder.fsName || folderPath,
                removedCount: 0,
                removed: [],
                message: "Folder does not exist"
            }, null, 2);
        }

        var now = new Date().getTime();
        var removed = [];
        var files = folder.getFiles();
        for (var i = 0; i < files.length; i++) {
            var file = files[i];
            if (!(file instanceof File)) {
                continue;
            }
            var lowerName = file.name.toLowerCase();
            if (extension) {
                var dotIndex = lowerName.lastIndexOf(".");
                var ext = (dotIndex >= 0) ? lowerName.substring(dotIndex + 1) : "";
                if (ext !== extension) {
                    continue;
                }
            }
            if (prefix && file.name.indexOf(prefix) !== 0) {
                continue;
            }
            if (maxAgeSeconds !== null && file.modified) {
                var ageSeconds = (now - file.modified.getTime()) / 1000;
                if (ageSeconds < maxAgeSeconds) {
                    continue;
                }
            }
            if (file.remove()) {
                removed.push(file.name);
            }
        }

        return JSON.stringify({
            status: "success",
            folderPath: folder.fsName,
            removedCount: removed.length,
            removed: removed
        }, null, 2);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function setSuppressDialogs(args) {
    try {
        var enabled = args && args.enabled === true;
        fxSetSuppressDialogs(enabled);
        return JSON.stringify({
            status: "success",
            enabled: fxDialogsSuppressed
        }, null, 2);
    } catch (error) {
        return JSON.stringify({
            status: "error",
            message: error.toString()
        }, null, 2);
    }
}

function getSuppressDialogs() {
    return JSON.stringify({
        status: "success",
        enabled: fxDialogsSuppressed
    }, null, 2);
}

// --- End of Function Definitions ---

// --- Bridge test function to verify communication and effects application ---
function bridgeTestEffects(args) {
    try {
        var compIndex = (args && args.compIndex) ? args.compIndex : 1;
        var layerIndex = (args && args.layerIndex) ? args.layerIndex : 1;

        // Apply a light Gaussian Blur
        var blurRes = JSON.parse(applyEffect({
            compIndex: compIndex,
            layerIndex: layerIndex,
            effectMatchName: "ADBE Gaussian Blur 2",
            effectSettings: { "Blurriness": 5 }
        }));

        // Apply a simple drop shadow via template
        var shadowRes = JSON.parse(applyEffectTemplate({
            compIndex: compIndex,
            layerIndex: layerIndex,
            templateName: "drop-shadow"
        }));

        return JSON.stringify({
            status: "success",
            message: "Bridge test effects applied.",
            results: [blurRes, shadowRes]
        }, null, 2);
    } catch (e) {
        return JSON.stringify({ status: "error", message: e.toString() }, null, 2);
    }
}

// JSON polyfill for ExtendScript (when JSON is undefined)
if (typeof JSON === "undefined") {
    JSON = {};
}
if (typeof JSON.parse !== "function") {
    JSON.parse = function (text) {
        // Safe-ish fallback for trusted input (our own command file)
        return eval("(" + text + ")");
    };
}
if (typeof JSON.stringify !== "function") {
    (function () {
        function esc(str) {
            return (str + "")
                .replace(/\\/g, "\\\\")
                .replace(/"/g, '\\"')
                .replace(/\n/g, "\\n")
                .replace(/\r/g, "\\r")
                .replace(/\t/g, "\\t");
        }
        function toJSON(val) {
            if (val === null) return "null";
            var t = typeof val;
            if (t === "number" || t === "boolean") return String(val);
            if (t === "string") return '"' + esc(val) + '"';
            if (val instanceof Array) {
                var a = [];
                for (var i = 0; i < val.length; i++) a.push(toJSON(val[i]));
                return "[" + a.join(",") + "]";
            }
            if (t === "object") {
                var props = [];
                for (var k in val) {
                    if (val.hasOwnProperty(k) && typeof val[k] !== "function" && typeof val[k] !== "undefined") {
                        props.push('"' + esc(k) + '":' + toJSON(val[k]));
                    }
                }
                return "{" + props.join(",") + "}";
            }
            return "null";
        }
        JSON.stringify = function (value, _replacer, _space) {
            return toJSON(value);
        };
    })();
}

// Startup mode deliberately creates no Window/Panel. ScriptUI remains a
// manual diagnostics fallback when this file is launched without bootstrap.
var panel = null;
var isDockablePanel = false;
var statusText = null;
var logPanel = null;
var logText = null;
var autoRunCheckbox = null;
var debugLogCheckbox = null;
var checkButton = null;

if (!aeMcpHeadless) {
    panel = (thisObj instanceof Panel)
        ? thisObj
        : new Window("palette", "MCP Bridge Auto " + AE_MCP_BRIDGE_VERSION, undefined, { resizeable: true });
    isDockablePanel = panel instanceof Panel;
    if (isDockablePanel) {
        panel.text = "MCP Bridge Auto " + AE_MCP_BRIDGE_VERSION;
    }
    panel.orientation = "column";
    panel.alignChildren = ["fill", "top"];
    panel.spacing = 10;
    panel.margins = 16;

    statusText = panel.add("statictext", undefined, "Waiting for commands... (v" + AE_MCP_BRIDGE_VERSION + ")");
    statusText.alignment = ["fill", "top"];

    logPanel = panel.add("panel", undefined, "Command Log");
    logPanel.orientation = "column";
    logPanel.alignChildren = ["fill", "fill"];
    logText = logPanel.add("edittext", undefined, "", {multiline: true, readonly: true});
    logText.preferredSize.height = 200;

    autoRunCheckbox = panel.add("checkbox", undefined, "Auto-run commands");
    autoRunCheckbox.value = true;

    debugLogCheckbox = panel.add("checkbox", undefined, "Write diagnostic debug log");
    debugLogCheckbox.value = false;
}

// Check interval (ms)
var checkInterval = 2000;
var heartbeatInterval = 3000;
var heartbeatStaleAfterMs = Math.max(heartbeatInterval * 4, 10000);
var isChecking = false;
var permissionStateKnown = false;
var hasFileNetworkPermission = false;
var hasShownPermissionDialog = false;
var autoRunValueBeforePermissionLock = true;
var autoRunEnabled = true;
var commandCheckerTaskId = 0;
var heartbeatTaskId = 0;
var watchdogTaskId = 0;
var commandTickActive = false;
var heartbeatTickActive = false;
var commandPhase = "idle";
var lastCommandTickStartedAtMs = 0;
var lastHeartbeatTickStartedAtMs = 0;
var commandTickCallback = null;
var heartbeatTickCallback = null;
var watchdogTickCallback = null;
var lastCommandCheckerState = "";
var debugLogEnabled = false;
var debugLogPathOverride = "";
var bridgeInstanceId = aeMcpPreviousInstanceId;
var currentRequestId = "";
var currentCommandName = "";
var schedulerMode = "one-shot-with-watchdog";
var lastHeartbeatWriteAtMs = 0;
var lastHeartbeatWriteAt = "";
var lastCommandPollAtMs = 0;
var lastCommandTickCompletedAtMs = 0;
var lastHeartbeatTickCompletedAtMs = 0;
var heartbeatTickBlockedMs = 0;
var commandTickSequence = 0;
var heartbeatTickSequence = 0;
var watchdogTickSequence = 0;
var lastWatchdogTickAt = "";
var lastWatchdogTickAtMs = 0;
var watchdogResumeAfterMs = 0;
var lastRecoveryObservationAtMs = 0;
var recoveryProbeTaskId = 0;
var runtimeEngineName = String($.engineName || "");
var commandTickEngineName = "";
var heartbeatTickEngineName = "";
var watchdogTickEngineName = "";
var lastCommandPollAt = "";
var heartbeatSequence = 0;
var commandPollSequence = 0;
var schedulerRecoveryCount = 0;
var lastSchedulerRecoveryAt = "";
var lastSchedulerRecoveryReason = "";
var lastSchedulerError = "";
var bridgeRuntimeId = "runtime-" + (new Date().getTime()) + "-" + Math.floor(Math.random() * 1000000);
var bridgeStartedAt = fxDateToIsoString(new Date());
var bridgeStartedAtMs = new Date().getTime();
var bridgeRuntimeRunning = false;
var bridgeHasStarted = false;
var bridgeRuntime = null;

function isControlValid(control) {
    try {
        if (!control) return false;
        var _visible = control.visible;
        return true;
    } catch (_e) {
        return false;
    }
}

function setStatus(message) {
    try {
        if (isControlValid(statusText)) {
            statusText.text = message;
        }
    } catch (_e) {}
}

function isAutoRunEnabled() {
    try {
        if (isControlValid(autoRunCheckbox)) {
            // A permission lock is temporary; preserve the user's pause choice.
            if (!autoRunCheckbox.enabled) return false;
            autoRunEnabled = autoRunCheckbox.value === true;
        }
    } catch (_e) {}
    return autoRunEnabled;
}

function setAutoRunEnabled(enabled) {
    autoRunEnabled = enabled === true;
    autoRunValueBeforePermissionLock = autoRunEnabled;
    try {
        if (isControlValid(autoRunCheckbox) && autoRunCheckbox.enabled) {
            autoRunCheckbox.value = autoRunEnabled;
        }
    } catch (_autoRunSetErr) {}
    return autoRunEnabled;
}

function safePanelUpdate() {
    try {
        if (panel) {
            panel.update();
        }
    } catch (_e) {}
}

function logCommandCheckerState(key, message) {
    if (lastCommandCheckerState === key) {
        return;
    }
    lastCommandCheckerState = key;
    logToPanel(message);
}

function getBridgeFolderPath() {
    if (aeMcpCepSession) return aeMcpBootstrapConfig.bridgeRoot;
    return Folder.myDocuments.fsName + "/ae-mcp-bridge";
}

function ensureBridgeFolder() {
    var bridgeFolder = new Folder(getBridgeFolderPath());
    if (!bridgeFolder.exists) {
        if (!bridgeFolder.create()) {
            throw new Error("Unable to create bridge folder: " + bridgeFolder.fsName);
        }
    }
    return bridgeFolder;
}

function sanitizeBridgePathSegment(value) {
    return String(value || "unknown").replace(/[^A-Za-z0-9_.-]/g, "_");
}

function createBridgeInstanceId() {
    var version = "unknown";
    try {
        version = app.version || "unknown";
    } catch (_versionErr) {}
    return "ae-" +
        sanitizeBridgePathSegment(version) +
        "-" +
        (new Date().getTime()) +
        "-" +
        Math.floor(Math.random() * 1000000);
}

function getBridgeInstanceId() {
    if (!bridgeInstanceId) {
        bridgeInstanceId = createBridgeInstanceId();
    }
    return bridgeInstanceId;
}

function ensureInstanceFolder() {
    var root = ensureBridgeFolder();
    var instancesFolder = new Folder(root.fsName + "/instances");
    if (!instancesFolder.exists) {
        if (!instancesFolder.create()) {
            throw new Error("Unable to create instances folder: " + instancesFolder.fsName);
        }
    }
    var instanceFolder = new Folder(instancesFolder.fsName + "/" + getBridgeInstanceId());
    if (!instanceFolder.exists) {
        if (!instanceFolder.create()) {
            throw new Error("Unable to create instance folder: " + instanceFolder.fsName);
        }
    }
    return instanceFolder;
}

// Command file path - use Documents folder for reliable access
function getCommandFilePath() {
    var instanceFolder = ensureInstanceFolder();
    return instanceFolder.fsName + "/ae_command.json";
}

// Result file path - use Documents folder for reliable access
function getResultFilePath() {
    var instanceFolder = ensureInstanceFolder();
    return instanceFolder.fsName + "/ae_mcp_result.json";
}

function getHeartbeatFilePath() {
    var instanceFolder = ensureInstanceFolder();
    return instanceFolder.fsName + "/heartbeat.json";
}

var atomicWriteCounter = 0;

function cleanupAtomicResidues(file, minimumAgeMs) {
    try {
        var prefix = "." + file.name + ".tmp-";
        var backupPrefix = "." + file.name + ".bak-";
        var now = new Date().getTime();
        var minimumAge = typeof minimumAgeMs === "number" ? minimumAgeMs : 60 * 60 * 1000;
        var entries = file.parent.getFiles();
        for (var i = 0; i < entries.length; i++) {
            var entry = entries[i];
            if (!(entry instanceof File) ||
                (entry.name.indexOf(prefix) !== 0 && entry.name.indexOf(backupPrefix) !== 0)) {
                continue;
            }
            var modified = entry.modified ? entry.modified.getTime() : now;
            if (now - modified >= minimumAge) {
                try { entry.remove(); } catch (_cleanupErr) {}
            }
        }
    } catch (_scanErr) {}
}

function writeAtomicTextFile(file, text, skipResidueScan) {
    if (file.parent && !file.parent.exists && !file.parent.create()) {
        throw new Error("Failed to create directory: " + file.parent.fsName);
    }
    if (!skipResidueScan) cleanupAtomicResidues(file);
    // File.rename mutates the ExtendScript File object's name/path. Capture the
    // destination name before preserving the current target so the subsequent
    // publish and rollback still address the original file.
    var targetName = file.name;
    atomicWriteCounter += 1;
    var suffix = new Date().getTime() + "-" + atomicWriteCounter + "-" +
        Math.floor(Math.random() * 0x7fffffff).toString(16);
    var tempFile = new File(file.parent.fsName + "/." + file.name + ".tmp-" + suffix);
    tempFile.encoding = "UTF-8";
    if (!tempFile.open("w")) {
        throw new Error("Failed to open temporary file: " + tempFile.fsName);
    }
    if (!tempFile.write(text)) {
        try { tempFile.close(); } catch (_writeCloseErr) {}
        try { tempFile.remove(); } catch (_writeRemoveErr) {}
        throw new Error("Failed to write temporary file: " + tempFile.fsName);
    }
    // ExtendScript exposes no fsync; a successful close is the host flush boundary.
    if (!tempFile.close()) {
        try { tempFile.remove(); } catch (_closeRemoveErr) {}
        throw new Error("Failed to flush temporary file: " + tempFile.fsName);
    }

    // Prefer a direct same-directory rename. Hosts that allow overwrite make this atomic.
    if (tempFile.rename(targetName)) {
        return;
    }

    // Some legacy hosts reject overwrite. Keep the old valid file as a backup and
    // restore it if publishing fails. Readers retry a transient missing target.
    var backupPath = file.parent.fsName + "/." + file.name + ".bak-" + suffix;
    var backupFile = new File(backupPath);
    var hadTarget = file.exists;
    if (hadTarget && !file.rename(backupFile.name)) {
        try { tempFile.remove(); } catch (_targetRemoveErr) {}
        throw new Error("Failed to preserve previous file: " + file.fsName);
    }
    if (!tempFile.rename(targetName)) {
        var rollbackFile = new File(backupPath);
        if (hadTarget && rollbackFile.exists) {
            try { rollbackFile.rename(targetName); } catch (_rollbackErr) {}
        }
        try { tempFile.remove(); } catch (_publishRemoveErr) {}
        throw new Error("Failed to publish temporary file: " + file.fsName);
    }
    var publishedBackup = new File(backupPath);
    if (publishedBackup.exists) {
        try { publishedBackup.remove(); } catch (_backupRemoveErr) {}
    }
}

function writeHeartbeatTextFile(file, text) {
    if (file.parent && !file.parent.exists && !file.parent.create()) {
        throw new Error("Failed to create directory: " + file.parent.fsName);
    }
    // ExtendScript cannot replace an existing file with File.rename on
    // Windows. The atomic fallback therefore creates a short missing-file
    // window that is unacceptable for liveness discovery. Keep heartbeat.json
    // present and rely on the Rust reader's retry for a transient partial JSON
    // read. Heartbeat writes are serialized by the host's script engine.
    cleanupAtomicResidues(file, 0);
    file.encoding = "UTF-8";
    if (!file.open("w")) {
        throw new Error("Failed to open heartbeat file: " + file.fsName);
    }
    if (!file.write(text)) {
        try { file.close(); } catch (_heartbeatWriteCloseErr) {}
        throw new Error("Failed to write heartbeat file: " + file.fsName);
    }
    if (!file.close()) {
        throw new Error("Failed to close heartbeat file: " + file.fsName);
    }
}

function getDebugConfigFilePath() {
    return getBridgeFolderPath() + "/ae_mcp_debug_config.json";
}

function getDefaultDebugLogFilePath() {
    return getBridgeFolderPath() + "/ae_mcp_debug.log";
}

function getDebugLogFilePath() {
    if (debugLogPathOverride && debugLogPathOverride !== "") {
        return debugLogPathOverride;
    }
    return getDefaultDebugLogFilePath();
}

function readDebugLogConfig() {
    var config = {
        enabled: false,
        logPath: getDefaultDebugLogFilePath()
    };
    try {
        var configFile = new File(getDebugConfigFilePath());
        configFile.encoding = "UTF-8";
        if (!configFile.exists) {
            return config;
        }
        if (!configFile.open("r")) {
            return config;
        }
        var raw = configFile.read();
        configFile.close();
        if (!raw) {
            return config;
        }
        var parsed = JSON.parse(raw);
        if (parsed) {
            config.enabled = parsed.enabled === true;
            if (parsed.logPath && typeof parsed.logPath === "string") {
                config.logPath = parsed.logPath;
            }
        }
    } catch (_e) {}
    return config;
}

function writeDebugLogConfig(enabled, logPath) {
    try {
        ensureBridgeFolder();
        var configFile = new File(getDebugConfigFilePath());
        writeAtomicTextFile(configFile, JSON.stringify({
            enabled: enabled === true,
            logPath: logPath || getDefaultDebugLogFilePath()
        }, null, 2));
    } catch (_e) {}
}

function applyDebugLogConfig(config) {
    config = config || readDebugLogConfig();
    debugLogEnabled = config.enabled === true;
    debugLogPathOverride = config.logPath || getDefaultDebugLogFilePath();
    try {
        if (isControlValid(debugLogCheckbox)) {
            debugLogCheckbox.value = debugLogEnabled;
        }
    } catch (_e) {}
}

function setDebugLogEnabled(enabled) {
    debugLogEnabled = enabled === true;
    if (!debugLogPathOverride) {
        debugLogPathOverride = getDefaultDebugLogFilePath();
    }
    writeDebugLogConfig(debugLogEnabled, debugLogPathOverride);
    applyDebugLogConfig({
        enabled: debugLogEnabled,
        logPath: debugLogPathOverride
    });
}

function refreshDebugLogConfig() {
    try {
        var previousEnabled = debugLogEnabled;
        var previousLogPath = debugLogPathOverride;
        var nextConfig = readDebugLogConfig();
        var nextLogPath =
            nextConfig.logPath || getDefaultDebugLogFilePath();
        if (
            previousEnabled === (nextConfig.enabled === true) &&
            previousLogPath === nextLogPath
        ) {
            return;
        }
        applyDebugLogConfig(nextConfig);
        if (previousEnabled !== debugLogEnabled) {
            logToPanel(
                "Debug file logging changed by config: " +
                (debugLogEnabled ? "enabled" : "disabled")
            );
        }
    } catch (_refreshDebugConfigErr) {}
}

function getDiagnosticsConfig() {
    refreshDebugLogConfig();
    return {
        enabled: debugLogEnabled,
        configPath: getDebugConfigFilePath(),
        logPath: getDebugLogFilePath(),
        schedulerDiagnosticPath:
            getBridgeFolderPath() + "/ae_mcp_scheduler_diagnostic.json"
    };
}

function setDiagnosticsEnabled(enabled) {
    setDebugLogEnabled(enabled === true);
    return getDiagnosticsConfig();
}

function resetDebugLogFileForSession() {
    if (!debugLogEnabled) {
        return;
    }
    try {
        var logFile = new File(getDebugLogFilePath());
        logFile.encoding = "UTF-8";
        try {
            if (logFile.parent && !logFile.parent.exists) {
                logFile.parent.create();
            }
        } catch (_parentErr) {}
        if (logFile.exists) {
            logFile.remove();
        }
        if (logFile.open("w")) {
            logFile.close();
        }
    } catch (_e) {}
}

function appendDebugLog(message) {
    if (!debugLogEnabled) {
        return;
    }
    try {
        var logPath = getDebugLogFilePath();
        var logFile = new File(logPath);
        logFile.encoding = "UTF-8";
        try {
            if (logFile.parent && !logFile.parent.exists) {
                logFile.parent.create();
            }
        } catch (_parentErr) {}
        if (logFile.open("a")) {
            logFile.writeln(fxDateToIsoString(new Date()) + " " + message);
            logFile.close();
        }
    } catch (_e) {}
}

function getProjectPathForHeartbeat() {
    try {
        if (app.project && app.project.file) {
            return app.project.file.fsName;
        }
    } catch (_e) {}
    return "";
}

function isRenderQueueActive() {
    try {
        return !!(
            app.project &&
            app.project.renderQueue &&
            app.project.renderQueue.rendering === true
        );
    } catch (_renderingStateErr) {}
    return false;
}

function getBridgeInstanceStatus() {
    if (!bridgeRuntimeRunning) {
        return "stopped";
    }
    if (currentRequestId) {
        return "running";
    }
    try {
        if (!isAutoRunEnabled()) {
            return "paused";
        }
    } catch (_e) {}
    return "idle";
}

function getHostInstanceMetadata() {
    var bridgeRoot = ensureBridgeFolder().fsName;
    var updatedAt = fxDateToIsoString(new Date());
    return {
        protocolVersion: 1,
        instanceId: getBridgeInstanceId(),
        appName: "After Effects",
        appVersion: (app && app.version) ? String(app.version) : "",
        displayName: "Adobe After Effects " + ((app && app.version) ? String(app.version) : ""),
        bridgeVersion: AE_MCP_BRIDGE_VERSION,
        bridgeRuntime: aeMcpHeadless ? "extendscript-startup" : "extendscript-scriptui",
        lifecycleMode: aeMcpLifecycleMode,
        runtimeId: bridgeRuntimeId,
        runtimeStartedAt: bridgeStartedAt,
        hostId: "aftereffects",
        capabilities: ["run-jsx", "projects.read", "compositions.read", "layers.read", "render-queue"],
        projectPath: getProjectPathForHeartbeat(),
        status: getBridgeInstanceStatus(),
        currentRequestId: currentRequestId || null,
        currentCommandName: currentCommandName || null,
        bridgeRoot: bridgeRoot,
        commandFile: getCommandFilePath(),
        resultFile: getResultFilePath(),
        schedulerMode: schedulerMode,
        schedulerReady: hasScheduledBridgeProgress(),
        runtimeEngineName: runtimeEngineName,
        commandTickEngineName: commandTickEngineName || null,
        heartbeatTickEngineName: heartbeatTickEngineName || null,
        watchdogTickEngineName: watchdogTickEngineName || null,
        commandTickSequence: commandTickSequence,
        heartbeatTickSequence: heartbeatTickSequence,
        watchdogTickSequence: watchdogTickSequence,
        lastWatchdogTickAt: lastWatchdogTickAt || null,
        heartbeatSequence: heartbeatSequence,
        commandPollSequence: commandPollSequence,
        lastCommandPollAt: lastCommandPollAt || null,
        schedulerRecoveryCount: schedulerRecoveryCount,
        lastSchedulerRecoveryAt: lastSchedulerRecoveryAt || null,
        lastSchedulerRecoveryReason: lastSchedulerRecoveryReason || null,
        lastSchedulerError: lastSchedulerError || null,
        diagnosticsEnabled: debugLogEnabled,
        renderQueueActive: isRenderQueueActive(),
        lastHeartbeatAt: updatedAt,
        updatedAt: updatedAt
    };
}

function writeInstanceHeartbeat() {
    try {
        heartbeatSequence += 1;
        var heartbeatFile = new File(getHeartbeatFilePath());
        var metadata = getHostInstanceMetadata();
        writeHeartbeatTextFile(heartbeatFile, JSON.stringify(metadata, null, 2));
        lastHeartbeatWriteAtMs = new Date().getTime();
        lastHeartbeatWriteAt = metadata.updatedAt;
        return true;
    } catch (heartbeatError) {
        lastSchedulerError = "heartbeat-write: " + heartbeatError.toString();
        logToPanel("Failed to write instance heartbeat: " + heartbeatError.toString());
        return false;
    }
}

function heartbeatTick() {
    refreshDebugLogConfig();
    writeInstanceHeartbeat();
}

function hasFileNetworkAccessPermission() {
    var probeFile = null;
    try {
        var bridgeFolder = ensureBridgeFolder();
        probeFile = new File(bridgeFolder.fsName + "/.ae_mcp_permission_probe");
        probeFile.encoding = "UTF-8";
        if (!probeFile.open("w")) {
            return false;
        }
        probeFile.write("ok");
        probeFile.close();
        if (probeFile.exists) {
            probeFile.remove();
        }
        return true;
    } catch (_e) {
        try {
            if (probeFile && probeFile.opened) {
                probeFile.close();
            }
        } catch (_closeErr) {}
        return false;
    }
}

function showPermissionDialog() {
    var shouldResume = commandCheckerTaskId !== 0;
    if (shouldResume) {
        stopCommandChecker();
    }
    alert(
        "MCP Bridge Auto cannot access files/network.\n\n" +
        "Enable \"Allow Scripts to Write Files and Access Network\" in:\n" +
        "Edit > Preferences > Scripting & Expressions\n\n" +
        "After enabling, restart After Effects or reopen this panel."
    );
    if (shouldResume) {
        startCommandChecker();
    }
}

function isModalDialogError(error) {
    var message = "";
    try {
        message = (error && error.toString) ? error.toString() : ("" + error);
    } catch (_e) {
        return false;
    }
    var normalized = message.toLowerCase();
    return normalized.indexOf("cannot run a script while a modal dialog") >= 0 ||
           normalized.indexOf("modal dialog") >= 0;
}

function applyPermissionState(showDialog) {
    if (!hasFileNetworkPermission) {
        if (isControlValid(autoRunCheckbox)) {
            if (autoRunCheckbox.enabled) {
                autoRunValueBeforePermissionLock = autoRunCheckbox.value;
            }
            autoRunCheckbox.value = false;
            autoRunCheckbox.enabled = false;
        }
        if (isControlValid(checkButton)) {
            checkButton.enabled = false;
        }
        setStatus("Permission required - Enable Scripts to Write Files and Access Network");

        if (showDialog && !aeMcpHeadless && !hasShownPermissionDialog) {
            hasShownPermissionDialog = true;
            showPermissionDialog();
        }
        return;
    }

    var wasLocked = false;
    if (isControlValid(autoRunCheckbox)) {
        wasLocked = !autoRunCheckbox.enabled;
        autoRunCheckbox.enabled = true;
        if (wasLocked) {
            autoRunCheckbox.value = autoRunValueBeforePermissionLock;
        }
    }
    if (isControlValid(checkButton)) {
        wasLocked = wasLocked || !checkButton.enabled;
        checkButton.enabled = true;
    }
    if (wasLocked) {
        hasShownPermissionDialog = false;
        logToPanel("File/network access detected. Controls re-enabled.");
    }
    setStatus("Ready - Auto-run is " + (isAutoRunEnabled() ? "ON" : "OFF"));
}

function refreshPermissionState(showDialog) {
    var granted = hasFileNetworkAccessPermission();
    if (!permissionStateKnown || granted !== hasFileNetworkPermission) {
        permissionStateKnown = true;
        hasFileNetworkPermission = granted;
        if (granted) {
            logToPanel("File/network access is enabled.");
        } else {
            logToPanel("File/network access is disabled.");
        }
    }
    applyPermissionState(showDialog);
    return hasFileNetworkPermission;
}

// Functions for each script type
function getProjectInfo() {
    var project = app.project;
    var result = {
        projectName: project.file ? project.file.name : "Untitled Project",
        path: project.file ? project.file.fsName : "",
        numItems: project.numItems,
        bitsPerChannel: project.bitsPerChannel,
        timeMode: project.timeDisplayType === TimeDisplayType.FRAMES ? "Frames" : "Timecode",
        items: []
    };

    // Count item types
    var countByType = {
        compositions: 0,
        footage: 0,
        folders: 0,
        solids: 0
    };

    // Get item information (limited for performance)
    for (var i = 1; i <= Math.min(project.numItems, 50); i++) {
        var item = project.item(i);
        var itemType = "";
        
        if (item instanceof CompItem) {
            itemType = "Composition";
            countByType.compositions++;
        } else if (item instanceof FolderItem) {
            itemType = "Folder";
            countByType.folders++;
        } else if (item instanceof FootageItem) {
            if (item.mainSource instanceof SolidSource) {
                itemType = "Solid";
                countByType.solids++;
            } else {
                itemType = "Footage";
                countByType.footage++;
            }
        }
        
        result.items.push({
            id: item.id,
            name: item.name,
            type: itemType
        });
    }
    
    result.itemCounts = countByType;

    // Include active composition metadata if available
    if (app.project.activeItem instanceof CompItem) {
        var ac = app.project.activeItem;
        result.activeComp = {
            id: ac.id,
            name: ac.name,
            width: ac.width,
            height: ac.height,
            duration: ac.duration,
            frameRate: ac.frameRate,
            numLayers: ac.numLayers
        };
    }

    return JSON.stringify(result, null, 2);
}

function listCompositions() {
    var project = app.project;
    var result = {
        compositions: []
    };
    
    // Loop through items in the project
    for (var i = 1; i <= project.numItems; i++) {
        var item = project.item(i);
        
        // Check if the item is a composition
        if (item instanceof CompItem) {
            result.compositions.push({
                id: item.id,
                name: item.name,
                duration: item.duration,
                frameRate: item.frameRate,
                width: item.width,
                height: item.height,
                numLayers: item.numLayers
            });
        }
    }
    
    return JSON.stringify(result, null, 2);
}

function getLayerInfo() {
    var project = app.project;
    var result = {
        layers: []
    };
    
    // Get the active composition
    var activeComp = null;
    if (app.project.activeItem instanceof CompItem) {
        activeComp = app.project.activeItem;
    } else {
        return JSON.stringify({ error: "No active composition" }, null, 2);
    }
    
    // Loop through layers in the active composition
    for (var i = 1; i <= activeComp.numLayers; i++) {
        var layer = activeComp.layer(i);
        var layerInfo = {
            id: fxGetLayerId(layer),
            index: layer.index,
            name: layer.name,
            enabled: layer.enabled,
            locked: layer.locked,
            inPoint: layer.inPoint,
            outPoint: layer.outPoint
        };
        
        result.layers.push(layerInfo);
    }
    
    return JSON.stringify(result, null, 2);
}

// Execute command
function fxMakeJsonSafe(value) {
    if (typeof value === "undefined") {
        return null;
    }
    try {
        return JSON.parse(JSON.stringify(value));
    } catch (_jsonErr) {
        return fxSerializeValue(value);
    }
}

function executeJsx(args) {
    var description = "";
    var useUndoGroup = true;
    try {
        args = args || {};
        var code = args.code;
        var mode = args.mode;
        description = args.description || "";
        useUndoGroup = args.undoGroup !== false;
        if (mode !== "unsafe" && mode !== "trusted") {
            throw new Error("executeJsx requires mode='unsafe' or mode='trusted'");
        }
        if (!description) {
            throw new Error("executeJsx requires a non-empty description");
        }
        if (!code || typeof code !== "string") {
            throw new Error("executeJsx requires string code");
        }

        var userArgs = args.args || {};
        var sourcePath = args.sourcePath || "";
        var mcp = {
            log: function (message) {
                logToPanel("[executeJsx] " + message);
            },
            shouldCancel: function () {
                return false;
            }
        };

        logToPanel("executeJsx started: " + description + (sourcePath ? " (" + sourcePath + ")" : ""));
        var startedUndo = false;
        if (useUndoGroup) {
            try {
                app.beginUndoGroup(description);
                startedUndo = true;
            } catch (beginErr) {
                logToPanel("executeJsx beginUndoGroup error: " + beginErr.toString());
            }
        }
        try {
            var result = evaluateUserJsx(userArgs, mcp, code);

            logToPanel("executeJsx completed: " + description);
            return JSON.stringify({
                status: "success",
                description: description,
                mode: mode,
                undoGroup: useUndoGroup,
                sourcePath: sourcePath,
                sourceSha256: args.sourceSha256 || "",
                sourceSizeBytes: args.sourceSizeBytes,
                result: fxMakeJsonSafe(result)
            }, null, 2);
        } finally {
            if (startedUndo) {
                try {
                    app.endUndoGroup();
                } catch (endErr) {
                    logToPanel("executeJsx endUndoGroup warning: " + endErr.toString());
                }
            }
        }
    } catch (error) {
        logToPanel("executeJsx error: " + error.toString());
        return JSON.stringify({
            status: "error",
            description: description,
            message: error.toString(),
            line: error.line,
            fileName: error.fileName
        }, null, 2);
    }
}

function executeJsxFile(args) {
    try {
        args = args || {};
        var path = args.path || "";
        if (!path) {
            throw new Error("executeJsxFile requires path");
        }
        var file = new File(path);
        file.encoding = "UTF-8";
        if (!file.exists) {
            throw new Error("JSX file not found: " + path);
        }
        if (!file.open("r")) {
            throw new Error("Unable to open JSX file: " + path);
        }
        var code = file.read();
        file.close();
        args.code = code;
        args.sourcePath = file.fsName;
        return executeJsx(args);
    } catch (error) {
        logToPanel("executeJsxFile error: " + error.toString());
        return JSON.stringify({
            status: "error",
            message: error.toString(),
            line: error.line,
            fileName: error.fileName
        }, null, 2);
    }
}

function executeCommand(command, args, requestId) {
    var result = "";
    var shouldQuitAfterWrite = false;
    requestId = requestId || "";
    try {
        currentRequestId = requestId;
        currentCommandName = command;
        writeInstanceHeartbeat();
        logToPanel("Executing command: " + command);
        setStatus("Running: " + command);
        safePanelUpdate();
        logToPanel("Attempting to execute: " + command); // Log before switch
        // Use a switch statement for clarity
        switch (command) {
            case "executeJsx":
                logToPanel("Calling executeJsx function...");
                result = executeJsx(args);
                logToPanel("Returned from executeJsx.");
                break;
            case "executeJsxFile":
                logToPanel("Calling executeJsxFile function...");
                result = executeJsxFile(args);
                logToPanel("Returned from executeJsxFile.");
                break;
            case "getProjectInfo":
                result = getProjectInfo();
                break;
            case "listCompositions":
                result = listCompositions();
                break;
            case "getLayerInfo":
                result = getLayerInfo();
                break;
            case "createComposition":
                logToPanel("Calling createComposition function...");
                result = createComposition(args);
                logToPanel("Returned from createComposition.");
                break;
            case "createTextLayer":
                logToPanel("Calling createTextLayer function...");
                result = createTextLayer(args);
                logToPanel("Returned from createTextLayer.");
                break;
            case "createShapeLayer":
                logToPanel("Calling createShapeLayer function...");
                result = createShapeLayer(args);
                logToPanel("Returned from createShapeLayer. Result type: " + typeof result);
                break;
            case "createSolidLayer":
                logToPanel("Calling createSolidLayer function...");
                result = createSolidLayer(args);
                logToPanel("Returned from createSolidLayer.");
                break;
            case "setLayerProperties":
                logToPanel("Calling setLayerProperties function...");
                result = setLayerProperties(args);
                logToPanel("Returned from setLayerProperties.");
                break;
            case "setLayerKeyframe":
                logToPanel("Calling setLayerKeyframe function...");
                result = setLayerKeyframe(args.compIndex, args.layerIndex, args.propertyName, args.timeInSeconds, args.value);
                logToPanel("Returned from setLayerKeyframe.");
                break;
            case "setLayerExpression":
                logToPanel("Calling setLayerExpression function...");
                result = setLayerExpression(args.compIndex, args.layerIndex, args.propertyName, args.expressionString);
                logToPanel("Returned from setLayerExpression.");
                break;
            case "applyEffect":
                logToPanel("Calling applyEffect function...");
                result = applyEffect(args);
                logToPanel("Returned from applyEffect.");
                break;
            case "applyEffectTemplate":
                logToPanel("Calling applyEffectTemplate function...");
                result = applyEffectTemplate(args);
                logToPanel("Returned from applyEffectTemplate.");
                break;
            case "listSupportedEffects":
                logToPanel("Calling listSupportedEffects function...");
                result = listSupportedEffects(args);
                logToPanel("Returned from listSupportedEffects.");
                break;
            case "describeEffect":
                logToPanel("Calling describeEffect function...");
                result = describeEffect(args);
                logToPanel("Returned from describeEffect.");
                break;
            case "saveFramePng":
                logToPanel("Calling saveFramePng function...");
                result = saveFramePng(args);
                logToPanel("Returned from saveFramePng.");
                break;
            case "renderQueueAdd":
                logToPanel("Calling renderQueueAdd function...");
                result = renderQueueAdd(args);
                logToPanel("Returned from renderQueueAdd.");
                break;
            case "renderQueueStatus":
                logToPanel("Calling renderQueueStatus function...");
                result = renderQueueStatus(args);
                logToPanel("Returned from renderQueueStatus.");
                break;
            case "renderQueueStart":
                logToPanel("Calling renderQueueStart function...");
                result = renderQueueStart(args);
                logToPanel("Returned from renderQueueStart.");
                break;
            case "renderQueueIsRendering":
                logToPanel("Calling renderQueueIsRendering function...");
                result = renderQueueIsRendering(args);
                logToPanel("Returned from renderQueueIsRendering.");
                break;
            case "setCurrentTime":
                logToPanel("Calling setCurrentTime function...");
                result = setCurrentTime(args);
                logToPanel("Returned from setCurrentTime.");
                break;
            case "getCurrentTime":
                logToPanel("Calling getCurrentTime function...");
                result = getCurrentTime(args);
                logToPanel("Returned from getCurrentTime.");
                break;
            case "setWorkArea":
                logToPanel("Calling setWorkArea function...");
                result = setWorkArea(args);
                logToPanel("Returned from setWorkArea.");
                break;
            case "getWorkArea":
                logToPanel("Calling getWorkArea function...");
                result = getWorkArea(args);
                logToPanel("Returned from getWorkArea.");
                break;
            case "getCompositionMarkers":
                logToPanel("Calling getCompositionMarkers function...");
                result = getCompositionMarkers(args);
                logToPanel("Returned from getCompositionMarkers.");
                break;
            case "cleanupPreviewFolder":
                logToPanel("Calling cleanupPreviewFolder function...");
                result = cleanupPreviewFolder(args);
                logToPanel("Returned from cleanupPreviewFolder.");
                break;
            case "setSuppressDialogs":
                logToPanel("Calling setSuppressDialogs function...");
                result = setSuppressDialogs(args);
                logToPanel("Returned from setSuppressDialogs.");
                break;
            case "getSuppressDialogs":
                logToPanel("Calling getSuppressDialogs function...");
                result = getSuppressDialogs();
                logToPanel("Returned from getSuppressDialogs.");
                break;
            case "projectOpen":
                logToPanel("Calling projectOpen function...");
                result = projectOpen(args);
                logToPanel("Returned from projectOpen.");
                break;
            case "projectClose":
                logToPanel("Calling projectClose function...");
                result = projectClose(args);
                logToPanel("Returned from projectClose.");
                break;
            case "projectSave":
                logToPanel("Calling projectSave function...");
                result = projectSave(args);
                logToPanel("Returned from projectSave.");
                break;
            case "projectSaveAs":
                logToPanel("Calling projectSaveAs function...");
                result = projectSaveAs(args);
                logToPanel("Returned from projectSaveAs.");
                break;
            case "applicationQuit":
                logToPanel("Calling applicationQuit function...");
                result = applicationQuit(args);
                logToPanel("Returned from applicationQuit.");
                break;
            case "bridgeTestEffects":
                logToPanel("Calling bridgeTestEffects function...");
                result = bridgeTestEffects(args);
                logToPanel("Returned from bridgeTestEffects.");
                break;
            default:
                result = JSON.stringify({ error: "Unknown command: " + command });
        }
        logToPanel("Execution finished for: " + command); // Log after switch
        
        // Save the result (ensure result is always a string)
        logToPanel("Preparing to write result file...");
        var resultString = (typeof result === 'string') ? result : JSON.stringify(result);
        
        // Try to parse the result as JSON to add a timestamp
        try {
            var resultObj = JSON.parse(resultString);
            if (resultObj && resultObj._quitRequested === true) {
                shouldQuitAfterWrite = true;
                try {
                    delete resultObj._quitRequested;
                } catch (_deleteQuitFlagErr) {}
            }
            // Add a timestamp to help identify if we're getting fresh results
            resultObj._responseTimestamp = fxDateToIsoString(new Date());
            resultObj._commandExecuted = command;
            resultObj._requestId = requestId;
            resultObj._hostInstance = getHostInstanceMetadata();
            resultString = JSON.stringify(resultObj, null, 2);
            logToPanel("Added timestamp to result JSON for tracking freshness.");
        } catch (parseError) {
            logToPanel("Could not parse result as JSON to add timestamp: " + parseError.toString());
            resultString = JSON.stringify({
                status: "success",
                result: resultString,
                _responseTimestamp: fxDateToIsoString(new Date()),
                _commandExecuted: command,
                _requestId: requestId,
                _hostInstance: getHostInstanceMetadata()
            }, null, 2);
        }
        
        var published = publishRequestResult(requestId, command, resultString, "completed", shouldQuitAfterWrite);
        
        logToPanel("Command completed successfully: " + command); // Changed log message
        setStatus("Command completed: " + command);
        
        // Update command file status
        logToPanel("Updating command status to completed...");
        if (published) finishCommandStatus("completed", requestId);
        logToPanel("Command status updated.");
        currentRequestId = "";
        currentCommandName = "";
        writeInstanceHeartbeat();

    } catch (error) {
        var modalDialogError = isModalDialogError(error);
        if (modalDialogError) {
            // Dispatch has already begun. A host error can occur after partial
            // changes or during result publication; it is not proof of no-op.
            logToPanel("Modal error after dispatch. Command will not be replayed.");
        }

        var errorMsg = "ERROR in executeCommand for '" + command + "': " + error.toString() + (error.line ? " (line: " + error.line + ")" : "");
        logToPanel(errorMsg); // Log detailed error
        setStatus("Error: " + error.toString());
        
        // Write detailed error to result file
        try {
            logToPanel("Attempting to write ERROR to result file...");
            var errorResult = JSON.stringify({ 
                status: "error", 
                command: command,
                _commandExecuted: command,
                _requestId: requestId,
                _hostInstance: getHostInstanceMetadata(),
                _responseTimestamp: fxDateToIsoString(new Date()),
                message: error.toString(),
                hostModalBlocked: modalDialogError,
                line: error.line,
                fileName: error.fileName
            });
            var errorPublished = publishRequestResult(requestId, command, errorResult, "error");
            logToPanel("Successfully wrote ERROR to result file.");
        } catch (writeError) {
             logToPanel("CRITICAL ERROR: Failed to write error to result file: " + writeError.toString());
        }
        
        // Update command file status even after error
        logToPanel("Updating command status to error...");
        if (errorPublished) finishCommandStatus("error", requestId);
        logToPanel("Command status updated to error.");
    } finally {
        currentRequestId = "";
        currentCommandName = "";
        writeInstanceHeartbeat();
    }
}

// Receipts belong to the AE instance, not a scheduler generation. Never replay
// a claimed request after a reload, result delivery failure, or duplicate file.
function getRequestReceiptFile(requestId, resultReceipt) {
    if (typeof requestId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(requestId)) {
        throw new Error("A valid broker requestId is required; use the daemon command path.");
    }
    return new File(ensureInstanceFolder().fsName + "/request-receipts/" + requestId +
        (resultReceipt ? ".result.json" : ".json"));
}

function readJsonFileStrict(file) {
    file.encoding = "UTF-8";
    if (!file.open("r")) throw new Error("Unable to read: " + file.fsName);
    try { return JSON.parse(file.read()); } finally { file.close(); }
}

function readRequestReceipt(requestId, command) {
    if (pendingResultReceipt && pendingResultReceipt.requestId === requestId) {
        if (pendingResultReceipt.command !== command) throw new Error("Conflicting requestId.");
        return pendingResultReceipt;
    }
    var file = getRequestReceiptFile(requestId);
    if (!file.exists) return null;
    var receipt = readJsonFileStrict(file);
    if (!receipt || receipt.requestId !== requestId || receipt.command !== command ||
        (receipt.phase !== "claimed" && receipt.phase !== "finished")) {
        throw new Error("Invalid request receipt; refusing execution.");
    }
    // The claim is never rewritten. Even failed result publication and rollback
    // cannot remove the durable evidence that this request was already claimed.
    var resultFile = getRequestReceiptFile(requestId, true);
    if (resultFile.exists) {
        var finished = readJsonFileStrict(resultFile);
        if (!finished || finished.requestId !== requestId || finished.command !== command ||
            finished.phase !== "finished") throw new Error("Invalid result receipt; refusing execution.");
        return finished;
    }
    return receipt;
}

function publishRequestReceipt(receipt) {
    commandPhase = "publish-result";
    pendingResultReceipt = receipt;
    try {
        writeAtomicTextFile(getRequestReceiptFile(receipt.requestId, true), JSON.stringify(receipt), true);
        writeAtomicTextFile(new File(getResultFilePath()), receipt.result);
        if (receipt.quitAfterPublish) {
            receipt.quitAfterPublish = false;
            // Consume the post-delivery action before scheduling it, so a
            // duplicate result or a cancelled quit dialog cannot replay it.
            writeAtomicTextFile(getRequestReceiptFile(receipt.requestId, true), JSON.stringify(receipt), true);
            app.scheduleTask("app.quit()", 300, false);
        }
        pendingResultReceipt = null;
        return true;
    } catch (error) {
        // Keep the computed result in memory for the next poll. The durable
        // claim still prevents replay if AE exits before delivery succeeds.
        lastSchedulerError = "result-publication: " + error.toString();
        logToPanel(lastSchedulerError);
        return false;
    }
}

function publishRequestResult(requestId, command, result, commandStatus, quitAfterPublish) {
    return publishRequestReceipt({requestId: requestId, command: command,
        phase: "finished", result: result, commandStatus: commandStatus,
        quitAfterPublish: quitAfterPublish === true});
}

// A failed claim/status write is not permission to execute. Do not overwrite
// a different request if another writer replaced the mailbox meanwhile.
function updateCommandStatus(status, expectedRequestId) {
    var commandFile = new File(getCommandFilePath());
    if (!commandFile.exists) return false;
    var commandData = readJsonFileStrict(commandFile);
    if ((commandData.requestId || "") !== expectedRequestId) return false;
    commandData.status = status;
    writeAtomicTextFile(commandFile, JSON.stringify(commandData));
    return true;
}

function finishCommandStatus(status, requestId) {
    try { return updateCommandStatus(status, requestId); }
    catch (error) {
        // The result is already durable. Failure to mark the mailbox consumed
        // must not replace that result with a different command outcome.
        lastSchedulerError = "command-status: " + error.toString();
        logToPanel(lastSchedulerError);
        return false;
    }
}

// Log message to panel
function logToPanel(message) {
    var timestamp = new Date().toLocaleTimeString();
    appendDebugLog(message);
    try {
        if (!isControlValid(logText)) {
            return;
        }
        logText.text = timestamp + ": " + message + "\n" + logText.text;
    } catch (_e) {}
}

// Check for new commands
function checkForCommands() {
    commandPhase = "poll-config";
    var commandCheckStartedAtMs = new Date().getTime();
    refreshDebugLogConfig();
    lastCommandPollAtMs = new Date().getTime();
    lastCommandPollAt = fxDateToIsoString(new Date());
    commandPollSequence += 1;
    if (!isControlValid(autoRunCheckbox) || !isControlValid(checkButton)) {
        logCommandCheckerState(
            "controls-unavailable",
            "Command checker continuing without visible panel controls."
        );
    }
    if (isChecking) {
        logCommandCheckerState("already-checking", "Command checker skipped: previous check is still running.");
        return;
    }
    if (!refreshPermissionState(false)) {
        logCommandCheckerState("permission-missing", "Command checker paused: file/network permission is missing.");
        return;
    }
    writeInstanceHeartbeat();
    if (!isAutoRunEnabled()) {
        setStatus("Ready - Auto-run is OFF");
        logCommandCheckerState("auto-run-off", "Command checker paused: Auto-run commands is OFF.");
        return;
    }
    
    isChecking = true;
    
    try {
        var commandFile = new File(getCommandFilePath());
        if (commandFile.exists) {
            commandFile.open("r");
            var content = commandFile.read();
            commandFile.close();
            
            if (content) {
                var commandData = (typeof JSON !== "undefined" && JSON.parse)
                    ? JSON.parse(content)
                    : eval("(" + content + ")");
                
                if (commandData.status === "pending" || commandData.status === "running") {
                    var requestId = commandData.requestId || "";
                    var receipt = readRequestReceipt(requestId, commandData.command);
                    if (receipt || commandData.status === "running") {
                        if (!receipt || receipt.phase !== "finished") {
                            receipt = {requestId: requestId, command: commandData.command,
                                phase: "finished", commandStatus: "error", result: JSON.stringify({
                                    status: "error", _requestId: requestId, _commandExecuted: commandData.command,
                                    executionState: "unknown", outcomeUnknown: true,
                                    message: "Request was already claimed; its outcome is unknown. It will not be replayed."
                                })};
                        }
                        if (typeof receipt.result !== "string") throw new Error("Invalid receipt result.");
                        if (publishRequestReceipt(receipt)) finishCommandStatus(receipt.commandStatus || "completed", requestId);
                        return;
                    }
                    logCommandCheckerState(
                        "pending:" + commandData.command,
                        "Command checker picked pending command: " + commandData.command
                    );
                    commandPhase = "claim";
                    writeAtomicTextFile(getRequestReceiptFile(requestId), JSON.stringify({
                        requestId: requestId, command: commandData.command, phase: "claimed"
                    }), true);
                    if (!updateCommandStatus("running", requestId)) return;
                    
                    // Execute the command
                    commandPhase = "execute";
                    executeCommand(commandData.command, commandData.args || {}, requestId);
                } else {
                    logCommandCheckerState(
                        "status:" + commandData.status + ":" + commandData.command,
                        "Command checker saw command status=" + commandData.status + " command=" + commandData.command
                    );
                }
            } else {
                logCommandCheckerState("empty-command-file", "Command checker saw an empty command file.");
            }
        } else {
            logCommandCheckerState("no-command-file", "Command checker waiting: command file does not exist.");
        }
    } catch (e) {
        logToPanel("Error checking for commands: " + e.toString());
    } finally {
        isChecking = false;
        lastCommandTickCompletedAtMs = new Date().getTime();
        // Include manual panel checks as well as scheduled checks. Neither
        // allows heartbeat progress while a host command blocks AE.
        heartbeatTickBlockedMs += Math.max(0, lastCommandTickCompletedAtMs -
            Math.max(commandCheckStartedAtMs, lastHeartbeatTickCompletedAtMs));
    }
}

function setCommandCheckerTaskId(taskId) {
    commandCheckerTaskId = taskId || 0;
    if (bridgeRuntime) {
        bridgeRuntime.commandTaskId = commandCheckerTaskId;
    }
}

function setHeartbeatTaskId(taskId) {
    heartbeatTaskId = taskId || 0;
    if (bridgeRuntime) {
        bridgeRuntime.heartbeatTaskId = heartbeatTaskId;
    }
}

function scheduleNextCommandCheck() {
    if (!bridgeRuntimeRunning) {
        setCommandCheckerTaskId(0);
        return 0;
    }
    var taskId = app.scheduleTask(
        "$.global.__adobeMcpBridgeCommandTick('" + bridgeRuntimeId + "',function(args,mcp,code){return eval(code);})",
        checkInterval,
        false
    );
    if (!taskId) {
        throw new Error("After Effects did not return a command scheduler task ID.");
    }
    setCommandCheckerTaskId(taskId);
    return taskId;
}

function scheduleNextHeartbeat() {
    if (!bridgeRuntimeRunning) {
        setHeartbeatTaskId(0);
        return 0;
    }
    var taskId = app.scheduleTask(
        "$.global.__adobeMcpBridgeHeartbeatTick('" + bridgeRuntimeId + "')",
        heartbeatInterval,
        false
    );
    if (!taskId) {
        throw new Error("After Effects did not return a heartbeat scheduler task ID.");
    }
    setHeartbeatTaskId(taskId);
    return taskId;
}

// Use one-shot tasks that re-arm only after a callback completes. This avoids
// relying on repeat=true task persistence across modal dialogs and long host
// operations. Generation IDs make any delayed callback from an older restart
// harmless if AE eventually dispatches it.
function startCommandChecker() {
    stopCommandChecker();
    var taskId = scheduleNextCommandCheck();
    logToPanel("Command checker scheduled. taskId=" + taskId + " intervalMs=" + checkInterval + " mode=" + schedulerMode);
}

function stopCommandChecker() {
    if (!commandCheckerTaskId) {
        return;
    }
    logToPanel("Stopping command checker. taskId=" + commandCheckerTaskId);
    try {
        app.cancelTask(commandCheckerTaskId);
    } catch (_e) {}
    setCommandCheckerTaskId(0);
}

function startHeartbeatTask() {
    stopHeartbeatTask();
    writeInstanceHeartbeat();
    var taskId = scheduleNextHeartbeat();
    logToPanel("Heartbeat task scheduled. taskId=" + taskId + " intervalMs=" + heartbeatInterval + " mode=" + schedulerMode);
}

function stopHeartbeatTask() {
    if (!heartbeatTaskId) {
        return;
    }
    logToPanel("Stopping heartbeat task. taskId=" + heartbeatTaskId);
    try {
        app.cancelTask(heartbeatTaskId);
    } catch (_e) {}
    setHeartbeatTaskId(0);
}

function removeInstanceHeartbeat() {
    try {
        var heartbeatFile = new File(getHeartbeatFilePath());
        if (heartbeatFile.exists) {
            heartbeatFile.remove();
        }
    } catch (_heartbeatRemoveErr) {}
}

function getHeartbeatAgeMs() {
    if (!lastHeartbeatWriteAtMs) {
        return null;
    }
    return Math.max(0, new Date().getTime() - lastHeartbeatWriteAtMs);
}

function hasScheduledBridgeProgress() {
    // Initial/manual writes do not prove that AE dispatched scheduled code.
    // These counters belong to the current generation, not the AE process.
    return bridgeRuntimeRunning && commandTickSequence > 0 &&
        heartbeatTickSequence > 0 && watchdogTickSequence > 0;
}

function getBridgeRuntimeHealth() {
    var heartbeatAgeMs = getHeartbeatAgeMs();
    var callbacksRegistered =
        $.global.__adobeMcpBridgeCommandTick === commandTickCallback &&
        $.global.__adobeMcpBridgeHeartbeatTick === heartbeatTickCallback &&
        $.global.__adobeMcpBridgeWatchdogTick === watchdogTickCallback;
    var callbackActive = commandTickActive || heartbeatTickActive || isChecking || !!currentRequestId;
    var tasksScheduled = (!!commandCheckerTaskId || commandTickActive) &&
        (!!heartbeatTaskId || heartbeatTickActive) && !!watchdogTaskId;
    var heartbeatFresh =
        heartbeatAgeMs !== null &&
        heartbeatAgeMs <= heartbeatStaleAfterMs;
    // A slow script is progress when it returns, even if its poll began long
    // ago. Do not immediately mistake successful completion for an idle stall.
    var commandPollAgeMs = Math.max(0, new Date().getTime() - Math.max(
        lastCommandPollAtMs, lastCommandTickCompletedAtMs, bridgeStartedAtMs
    ));
    var commandPollFresh = commandPollAgeMs <= heartbeatStaleAfterMs;
    // Commands also write heartbeats. Their writes must not hide a lost
    // heartbeat callback whose task ID is still present after startup.
    var heartbeatTickAgeMs = Math.max(0, new Date().getTime() - Math.max(
        lastHeartbeatTickCompletedAtMs, bridgeStartedAtMs
    ) - heartbeatTickBlockedMs);
    var heartbeatTickFresh = heartbeatTickAgeMs <= heartbeatStaleAfterMs;
    var schedulerHealthy =
        bridgeRuntimeRunning &&
        callbacksRegistered &&
        tasksScheduled &&
        commandPollFresh && heartbeatTickFresh;
    var healthy = schedulerHealthy && heartbeatFresh && !callbackActive;
    var reason = "healthy";

    if (!bridgeRuntimeRunning) {
        reason = "runtime-stopped";
    } else if (!callbacksRegistered) {
        reason = "callbacks-missing";
    } else if (!tasksScheduled) {
        reason = "task-id-missing";
    } else if (callbackActive) {
        reason = "callback-in-flight";
    } else if (!commandPollFresh) {
        reason = "command-poll-stale";
    } else if (!heartbeatTickFresh) {
        reason = "heartbeat-tick-stale";
    } else if (!heartbeatFresh) {
        reason = heartbeatAgeMs === null
            ? "heartbeat-never-written"
            : "heartbeat-stale";
    }

    return {
        healthy: healthy,
        schedulerHealthy: schedulerHealthy,
        heartbeatFresh: heartbeatFresh,
        reason: reason,
        heartbeatAgeMs: heartbeatAgeMs,
        callbacksRegistered: callbacksRegistered,
        tasksScheduled: tasksScheduled,
        callbackActive: callbackActive,
        commandPollAgeMs: commandPollAgeMs,
        heartbeatTickAgeMs: heartbeatTickAgeMs
    };
}

function getBridgeRuntimeState() {
    var health = getBridgeRuntimeHealth();
    return {
        version: AE_MCP_BRIDGE_VERSION,
        running: bridgeRuntimeRunning,
        healthy: health.healthy,
        schedulerHealthy: health.schedulerHealthy,
        heartbeatFresh: health.heartbeatFresh,
        healthReason: health.reason,
        lifecycleMode: aeMcpLifecycleMode,
        runtimeId: bridgeRuntimeId,
        instanceId: getBridgeInstanceId(),
        commandTaskId: commandCheckerTaskId,
        heartbeatTaskId: heartbeatTaskId,
        watchdogTaskId: watchdogTaskId,
        recoveryProbeTaskId: recoveryProbeTaskId,
        recoveryResumeAfterMs: watchdogResumeAfterMs,
        schedulerReady: hasScheduledBridgeProgress(),
        runtimeEngineName: runtimeEngineName,
        commandTickEngineName: commandTickEngineName || null,
        heartbeatTickEngineName: heartbeatTickEngineName || null,
        watchdogTickEngineName: watchdogTickEngineName || null,
        runtimeScriptPath: aeMcpBootstrapConfig.runtimeScriptPath || "",
        commandTickSequence: commandTickSequence,
        heartbeatTickSequence: heartbeatTickSequence,
        watchdogTickSequence: watchdogTickSequence,
        lastWatchdogTickAt: lastWatchdogTickAt || null,
        heartbeatTickAgeMs: health.heartbeatTickAgeMs,
        callbackActive: health.callbackActive,
        commandTickActive: commandTickActive,
        heartbeatTickActive: heartbeatTickActive,
        commandCheckActive: isChecking,
        commandPhase: commandPhase,
        lastCommandTickStartedAtMs: lastCommandTickStartedAtMs,
        lastCommandTickCompletedAtMs: lastCommandTickCompletedAtMs,
        lastHeartbeatTickStartedAtMs: lastHeartbeatTickStartedAtMs,
        lastHeartbeatTickCompletedAtMs: lastHeartbeatTickCompletedAtMs,
        commandPollAgeMs: health.commandPollAgeMs,
        currentRequestId: currentRequestId || null,
        schedulerMode: schedulerMode,
        heartbeatStaleAfterMs: heartbeatStaleAfterMs,
        heartbeatAgeMs: health.heartbeatAgeMs,
        lastHeartbeatAt: lastHeartbeatWriteAt || null,
        lastCommandPollAt: lastCommandPollAt || null,
        heartbeatSequence: heartbeatSequence,
        commandPollSequence: commandPollSequence,
        callbacksRegistered: health.callbacksRegistered,
        tasksScheduled: health.tasksScheduled,
        schedulerRecoveryCount: schedulerRecoveryCount,
        lastSchedulerRecoveryAt: lastSchedulerRecoveryAt || null,
        lastSchedulerRecoveryReason: lastSchedulerRecoveryReason || null,
        lastSchedulerError: lastSchedulerError || null,
        renderQueueActive: isRenderQueueActive(),
        startedAt: bridgeStartedAt,
        bootstrapSource: aeMcpBootstrapConfig.source || "manual"
    };
}

function writeSchedulerDiagnosticEvent(eventName, reason, state) {
    try {
        var diagnosticFile = new File(
            ensureBridgeFolder().fsName + "/ae_mcp_scheduler_diagnostic.json"
        );
        writeAtomicTextFile(diagnosticFile, JSON.stringify({
            diagnosticVersion: 1,
            event: eventName,
            observedAt: fxDateToIsoString(new Date()),
            reason: reason || "",
            state: state || getBridgeRuntimeState()
        }, null, 2));
    } catch (diagnosticError) {
        logToPanel(
            "Failed to write scheduler diagnostic: " +
            diagnosticError.toString()
        );
    }
}

function recordPanelAction(action, outcome) {
    // Keep manual observations separate from the last scheduler incident.
    // This also makes a clipped panel's restart result available to diagnostics.
    if (bridgeRuntime && $.global.__adobeMcpBridgeRuntime !== bridgeRuntime) return;
    try {
        var diagnosticFile = new File(ensureBridgeFolder().fsName + "/ae_mcp_panel_diagnostic.json");
        writeAtomicTextFile(diagnosticFile, JSON.stringify({
            diagnosticVersion: 1,
            observedAt: fxDateToIsoString(new Date()),
            action: String(action),
            outcome: String(outcome),
            state: getBridgeRuntimeState()
        }, null, 2));
    } catch (diagnosticError) {
        logToPanel("Failed to write panel diagnostic: " + diagnosticError.toString());
    }
}

function stopBridgeRuntime(options) {
    options = options || {};
    if (bridgeRuntime && $.global.__adobeMcpBridgeRuntime !== bridgeRuntime) return getBridgeRuntimeState();
    if (getBridgeRuntimeHealth().callbackActive || isRenderQueueActive()) return getBridgeRuntimeState();
    stopCommandChecker();
    stopHeartbeatTask();
    if (recoveryProbeTaskId) {
        try { app.cancelTask(recoveryProbeTaskId); } catch (_probeCancelErr) {}
        recoveryProbeTaskId = 0;
    }
    if (watchdogTaskId) {
        try { app.cancelTask(watchdogTaskId); } catch (_watchdogCancelErr) {}
        watchdogTaskId = 0;
    }
    bridgeRuntimeRunning = false;
    if (bridgeRuntime) {
        bridgeRuntime.running = false;
        bridgeRuntime.stoppedAt = fxDateToIsoString(new Date());
        bridgeRuntime.stopReason = options.reason || "requested";
    }
    if (options.removeHeartbeat !== false) {
        removeInstanceHeartbeat();
    }
    setStatus("Bridge stopped");
    return getBridgeRuntimeState();
}

function registerScheduledBridgeFunctions() {
    $.global.__adobeMcpBridgeRecoveryProbe = function (scheduledRuntimeId) {
        if (!bridgeRuntimeRunning || scheduledRuntimeId !== bridgeRuntimeId ||
            $.global.__adobeMcpBridgeRuntime !== bridgeRuntime) return;
        recoveryProbeTaskId = 0;
        try { ensureBridgeRuntimeHealthy({ reason: "resume-probe" }); }
        catch (probeError) { lastSchedulerError = "resume-probe: " + probeError.toString(); }
    };
    commandTickCallback = $.global.__adobeMcpBridgeCommandTick = function (scheduledRuntimeId, userEvaluator) {
        if (!bridgeRuntimeRunning || scheduledRuntimeId !== bridgeRuntimeId ||
            $.global.__adobeMcpBridgeRuntime !== bridgeRuntime || commandTickActive) {
            return;
        }
        setCommandCheckerTaskId(0);
        commandTickActive = true;
        try {
            commandPhase = "callback-entry";
            lastCommandTickStartedAtMs = new Date().getTime();
            if (typeof userEvaluator !== "function") throw new Error("Global-scope evaluator required");
            evaluateUserJsx = userEvaluator;
            commandTickSequence += 1;
            commandTickEngineName = String($.engineName || "");
            checkForCommands();
        } catch (commandTickError) {
            lastSchedulerError = "command-tick: " + commandTickError.toString();
            logToPanel("Command scheduler tick failed: " + commandTickError.toString());
        } finally {
            try {
                if (bridgeRuntimeRunning && scheduledRuntimeId === bridgeRuntimeId &&
                    $.global.__adobeMcpBridgeRuntime === bridgeRuntime) {
                    try {
                        scheduleNextCommandCheck();
                    } catch (commandScheduleError) {
                        lastSchedulerError = "command-reschedule: " + commandScheduleError.toString();
                        logToPanel("Command scheduler re-arm failed: " + commandScheduleError.toString());
                    }
                }
            } finally {
                evaluateUserJsx = null;
                commandTickActive = false;
                commandPhase = "idle";
                lastCommandTickCompletedAtMs = new Date().getTime();
            }
        }
    };
    heartbeatTickCallback = $.global.__adobeMcpBridgeHeartbeatTick = function (scheduledRuntimeId) {
        if (!bridgeRuntimeRunning || scheduledRuntimeId !== bridgeRuntimeId ||
            $.global.__adobeMcpBridgeRuntime !== bridgeRuntime || heartbeatTickActive) {
            return;
        }
        setHeartbeatTaskId(0);
        heartbeatTickActive = true;
        try {
            lastHeartbeatTickStartedAtMs = new Date().getTime();
            heartbeatTickSequence += 1;
            heartbeatTickEngineName = String($.engineName || "");
            heartbeatTick();
        } catch (heartbeatTickError) {
            lastSchedulerError = "heartbeat-tick: " + heartbeatTickError.toString();
            logToPanel("Heartbeat scheduler tick failed: " + heartbeatTickError.toString());
        } finally {
            try {
                if (bridgeRuntimeRunning && scheduledRuntimeId === bridgeRuntimeId &&
                    $.global.__adobeMcpBridgeRuntime === bridgeRuntime) {
                    try {
                        scheduleNextHeartbeat();
                    } catch (heartbeatScheduleError) {
                        lastSchedulerError = "heartbeat-reschedule: " + heartbeatScheduleError.toString();
                        logToPanel("Heartbeat scheduler re-arm failed: " + heartbeatScheduleError.toString());
                    }
                }
            } finally {
                heartbeatTickActive = false;
                lastHeartbeatTickCompletedAtMs = new Date().getTime();
                heartbeatTickBlockedMs = 0;
            }
        }
    };
    watchdogTickCallback = $.global.__adobeMcpBridgeWatchdogTick = function (scheduledRuntimeId) {
        if (!bridgeRuntimeRunning || scheduledRuntimeId !== bridgeRuntimeId ||
            $.global.__adobeMcpBridgeRuntime !== bridgeRuntime) return;
        try {
            var watchdogNowMs = new Date().getTime();
            observeSchedulerResume(watchdogNowMs);
            lastWatchdogTickAtMs = watchdogNowMs;
            watchdogTickSequence += 1;
            watchdogTickEngineName = String($.engineName || "");
            lastWatchdogTickAt = fxDateToIsoString(new Date());
            if (watchdogNowMs < watchdogResumeAfterMs) return;
            ensureBridgeRuntimeHealthy({ reason: "scheduler-watchdog" });
        } catch (watchdogError) {
            lastSchedulerError = "watchdog: " + watchdogError.toString();
            logToPanel(lastSchedulerError);
        }
    };
    // Neutralize callbacks left by the pre-generation runtime. New scheduled
    // callbacks always use the generation-aware functions above.
    $.global.checkForCommands = function () { return null; };
    $.global.aeMcpHeartbeatTick = function () { return null; };
}

function startBridgeRuntime() {
    if (bridgeRuntime && $.global.__adobeMcpBridgeRuntime !== bridgeRuntime) return getBridgeRuntimeState();
    if (deferRuntimeMutation()) return getBridgeRuntimeState();
    if (bridgeRuntimeRunning) {
        var currentState = getBridgeRuntimeState();
        if (!currentState.healthy) {
            return recoverBridgeRuntime("start-request:" + currentState.healthReason);
        }
        writeInstanceHeartbeat();
        return getBridgeRuntimeState();
    }
    if (bridgeHasStarted) {
        bridgeRuntimeId = "runtime-" + (new Date().getTime()) + "-" + Math.floor(Math.random() * 1000000);
        bridgeStartedAt = fxDateToIsoString(new Date());
        if (bridgeRuntime) {
            bridgeRuntime.runtimeId = bridgeRuntimeId;
            bridgeRuntime.startedAt = bridgeStartedAt;
        }
    }
    bridgeHasStarted = true;
    bridgeStartedAtMs = new Date().getTime();
    lastCommandPollAtMs = 0;
    lastCommandTickStartedAtMs = 0;
    lastHeartbeatTickStartedAtMs = 0;
    commandPhase = "idle";
    lastCommandTickCompletedAtMs = 0;
    lastHeartbeatTickCompletedAtMs = 0;
    heartbeatTickBlockedMs = 0;
    commandTickSequence = 0;
    heartbeatTickSequence = 0;
    watchdogTickSequence = 0;
    commandTickEngineName = "";
    heartbeatTickEngineName = "";
    watchdogTickEngineName = "";
    lastWatchdogTickAt = "";
    lastWatchdogTickAtMs = 0;
    watchdogResumeAfterMs = 0;
    lastRecoveryObservationAtMs = bridgeStartedAtMs;
    bridgeRuntimeRunning = true;
    if (bridgeRuntime) {
        bridgeRuntime.running = true;
        bridgeRuntime.stoppedAt = null;
        bridgeRuntime.stopReason = null;
    }
    registerScheduledBridgeFunctions();
    refreshPermissionState(false);
    // Separate repeating task survives a lost one-shot re-arm. It still uses
    // AE's scheduler, so it cannot run while AE blocks all scheduled scripts.
    // Arm it first so a partial failure starting either one-shot is recoverable.
    watchdogTaskId = app.scheduleTask(
        "$.global.__adobeMcpBridgeWatchdogTick('" + bridgeRuntimeId + "')",
        heartbeatInterval,
        true
    );
    if (!watchdogTaskId) throw new Error("After Effects did not return a watchdog task ID.");
    startHeartbeatTask();
    startCommandChecker();
    return getBridgeRuntimeState();
}

function restartBridgeRuntime(options) {
    options = options || {};
    if (bridgeRuntime && $.global.__adobeMcpBridgeRuntime !== bridgeRuntime) return getBridgeRuntimeState();
    if (deferRuntimeMutation()) return getBridgeRuntimeState();
    stopBridgeRuntime({
        removeHeartbeat: false,
        reason: options.reason || "restart"
    });
    bridgeRuntimeId =
        "runtime-" +
        (new Date().getTime()) +
        "-" +
        Math.floor(Math.random() * 1000000);
    bridgeStartedAt = fxDateToIsoString(new Date());
    if (bridgeRuntime) {
        bridgeRuntime.runtimeId = bridgeRuntimeId;
        bridgeRuntime.startedAt = bridgeStartedAt;
    }
    return startBridgeRuntime();
}

function recoverBridgeRuntime(reason) {
    var previousState = getBridgeRuntimeState();
    // Rendering may suspend scheduler callbacks. Consult the live host rather
    // than treating a pre-render idle heartbeat as permission to reinitialize.
    if (deferRuntimeMutation() || previousState.schedulerHealthy) return getBridgeRuntimeState();
    writeSchedulerDiagnosticEvent(
        "stale-scheduler-detected",
        reason || previousState.healthReason,
        previousState
    );
    schedulerRecoveryCount += 1;
    lastSchedulerRecoveryAt = fxDateToIsoString(new Date());
    lastSchedulerRecoveryReason =
        reason ||
        previousState.healthReason ||
        "scheduler-stale";
    logToPanel(
        "Recovering bridge scheduler. reason=" +
        lastSchedulerRecoveryReason +
        " heartbeatAgeMs=" +
        previousState.heartbeatAgeMs
    );
    return restartBridgeRuntime({
        reason: "scheduler-recovery:" + lastSchedulerRecoveryReason
    });
}

function ensureBridgeRuntimeHealthy(options) {
    options = options || {};
    if (bridgeRuntime && $.global.__adobeMcpBridgeRuntime !== bridgeRuntime) return getBridgeRuntimeState();
    var state = getBridgeRuntimeState();
    if (deferRuntimeMutation()) return getBridgeRuntimeState();
    if (!bridgeRuntimeRunning) {
        return startBridgeRuntime();
    }
    if (state.schedulerHealthy) {
        return state;
    }
    return recoverBridgeRuntime(
        options.reason
            ? options.reason + ":" + state.healthReason
            : state.healthReason
    );
}

function observeSchedulerResume(nowMs) {
    if (!bridgeRuntimeRunning) return;
    var previousMs = Math.max(lastRecoveryObservationAtMs, lastWatchdogTickAtMs, bridgeStartedAtMs);
    if (nowMs - previousMs > heartbeatStaleAfterMs) {
        // Every recovery entrance shares the same grace, including a panel or
        // native entry that runs before the overdue watchdog gets a turn.
        watchdogResumeAfterMs = nowMs + heartbeatInterval;
    }
    if (nowMs < watchdogResumeAfterMs && !recoveryProbeTaskId) {
        // AE may deliver a one-shot slightly before the wall-clock deadline.
        // Keep an observer until the grace actually expires, even when every
        // regular task was lost. A small floor avoids rapid timer churn.
        recoveryProbeTaskId = app.scheduleTask(
            "$.global.__adobeMcpBridgeRecoveryProbe('" + bridgeRuntimeId + "')",
            Math.max(50, watchdogResumeAfterMs - nowMs), false
        );
    }
    lastRecoveryObservationAtMs = nowMs;
}

function deferRuntimeMutation() {
    if (getBridgeRuntimeHealth().callbackActive || isRenderQueueActive()) return true;
    observeSchedulerResume(new Date().getTime());
    return new Date().getTime() < watchdogResumeAfterMs;
}

function installCepReadBridge() {
    bridgeInstanceId = "ae-cep-" + bridgeRuntimeId;
    bridgeRuntimeRunning = true;
    var runtime = {
        lifecycleMode: "cep-headless",
        getState: function () {
            return {
                running: bridgeRuntimeRunning,
                instanceId: bridgeInstanceId,
                runtimeId: bridgeRuntimeId,
                lifecycleMode: "cep-headless",
                callbackActive: isChecking
            };
        },
        stop: function () {
            bridgeRuntimeRunning = false;
            return runtime.getState();
        },
        read: function (request) {
            if ($.global.__adobeMcpBridgeRuntime !== runtime || isChecking ||
                !request || request.instanceId !== bridgeInstanceId ||
                request.runtimeId !== bridgeRuntimeId || request.sessionId !== aeMcpCepSession ||
                typeof request.requestId !== "string" ||
                !/^[A-Za-z0-9_-]{1,128}$/.test(request.requestId) ||
                request.attemptId !== request.requestId || request.command !== "listCompositions" ||
                (request.args != null && JSON.stringify(request.args) !== "{}") ||
                typeof request.startBeforeMs !== "number" || !isFinite(request.startBeforeMs)) return "";
            isChecking = true;
            try {
                var prior = readRequestReceipt(request.requestId, request.command);
                if (prior) {
                    return prior.phase === "finished" && prior.cepSessionId === aeMcpCepSession &&
                        prior.runtimeId === bridgeRuntimeId && prior.attemptId === request.attemptId &&
                        prior.startBeforeMs === request.startBeforeMs
                        ? prior.result : "";
                }
                var reason = preStartRefusal(request);
                var receipt = {
                    requestId: request.requestId, command: request.command, phase: "claimed",
                    attemptId: request.attemptId, cepSessionId: aeMcpCepSession, runtimeId: bridgeRuntimeId,
                    startBeforeMs: request.startBeforeMs
                };
                writeAtomicTextFile(getRequestReceiptFile(request.requestId), JSON.stringify(receipt), true);
                if (!reason) reason = preStartRefusal(request);
                var result;
                if (reason) {
                    result = {status: "error", notStarted: true, refusalReason: reason.code, message: reason.message};
                } else {
                    try {
                        result = JSON.parse(listCompositions());
                        result.status = "success";
                    } catch (error) {
                        result = {status: "error", message: String(error)};
                    }
                }
                result._requestId = request.requestId;
                result._commandExecuted = request.command;
                result.attemptId = request.attemptId;
                result.instanceId = bridgeInstanceId;
                result.runtimeId = bridgeRuntimeId;
                result.cepSessionId = aeMcpCepSession;
                result.startBeforeMs = request.startBeforeMs;
                receipt.phase = "finished";
                receipt.result = JSON.stringify(result);
                writeAtomicTextFile(getRequestReceiptFile(request.requestId, true), JSON.stringify(receipt), true);
                return receipt.result;
            } catch (_receiptError) {
                // Claim-only or unwritable evidence is not proof that execution did not start.
                return "";
            } finally {
                isChecking = false;
            }
        }
    };

    function preStartRefusal(request) {
        if (!bridgeRuntimeRunning || $.global.__adobeMcpBridgeRuntime !== runtime) {
            return {code: "stopped", message: "AE CEP runtime is stopped"};
        }
        if (new Date().getTime() >= request.startBeforeMs) {
            return {code: "expired", message: "AE start deadline expired"};
        }
        try {
            if (!app.project || !app.project.renderQueue ||
                app.project.renderQueue.rendering !== false) {
                return {code: "render-unavailable", message: "AE render state is busy or unknown"};
            }
        } catch (_renderError) {
            return {code: "render-unavailable", message: "AE render state is unknown"};
        }
        return null;
    }

    $.global.__adobeMcpBridgeRuntime = runtime;
    $.global.aeMcpBridgeStop = runtime.stop;
}

if (aeMcpBootstrapConfig.cepSessionId) {
    installCepReadBridge();
    return;
}

applyDebugLogConfig(readDebugLogConfig());
resetDebugLogFileForSession();

try {
    bridgeRuntime = {
        version: AE_MCP_BRIDGE_VERSION,
        running: false,
        lifecycleMode: aeMcpLifecycleMode,
        runtimeId: bridgeRuntimeId,
        startedAt: bridgeStartedAt,
        commandTaskId: 0,
        heartbeatTaskId: 0,
        start: startBridgeRuntime,
        stop: stopBridgeRuntime,
        restart: restartBridgeRuntime,
        ensureHealthy: ensureBridgeRuntimeHealthy,
        getState: getBridgeRuntimeState,
        recordPanelAction: recordPanelAction,
        getAutoRunEnabled: isAutoRunEnabled,
        setAutoRunEnabled: setAutoRunEnabled,
        writeHeartbeat: writeInstanceHeartbeat,
        getDiagnosticsConfig: getDiagnosticsConfig,
        setDiagnosticsEnabled: setDiagnosticsEnabled
    };
    $.global.__adobeMcpBridgeRuntime = bridgeRuntime;
    $.global.aeMcpBridgeStart = startBridgeRuntime;
    $.global.aeMcpBridgeStop = stopBridgeRuntime;
    $.global.aeMcpBridgeRestart = restartBridgeRuntime;
    $.global.aeMcpBridgeEnsureHealthy = ensureBridgeRuntimeHealthy;
    $.global.aeMcpBridgeGetState = getBridgeRuntimeState;
    $.global.aeMcpBridgeGetDiagnosticsConfig = getDiagnosticsConfig;
    $.global.aeMcpBridgeSetDiagnosticsEnabled = setDiagnosticsEnabled;
    registerScheduledBridgeFunctions();
    logToPanel("Registered bridge lifecycle and scheduled functions on $.global.");
} catch (globalRegisterError) {
    logToPanel("Failed to register bridge lifecycle on $.global: " + globalRegisterError.toString());
}

// Add manual check button
if (panel) {
    checkButton = panel.add("button", undefined, "Check for Commands Now");
    checkButton.onClick = function() {
        if (!refreshPermissionState(true)) {
            return;
        }
        logToPanel("Scheduling a command check");
        if (!getBridgeRuntimeHealth().callbackActive) startCommandChecker();
    };

    debugLogCheckbox.onClick = function() {
        setDebugLogEnabled(debugLogCheckbox.value === true);
        logToPanel(
            "Debug file logging " +
            (debugLogEnabled ? "enabled: " + getDebugLogFilePath() : "disabled")
        );
    };
}

// Log startup
logToPanel("MCP Bridge Auto started");
logToPanel("Lifecycle mode: " + aeMcpLifecycleMode);
try {
    logToPanel("AE instance: " + getBridgeInstanceId());
    logToPanel("Command file: " + getCommandFilePath());
    logToPanel("Heartbeat file: " + getHeartbeatFilePath());
    logToPanel("Debug file logging: " + (debugLogEnabled ? "ON" : "OFF"));
    logToPanel("Debug log file: " + getDebugLogFilePath());
} catch (pathError) {
    logToPanel("Command file path unavailable: " + pathError.toString());
}
refreshPermissionState(!aeMcpHeadless);

// Start the command checker
startBridgeRuntime();

if (panel) {
    panel.onClose = function () {
        // The fallback runtime also belongs to the AE process, not the panel.
        // Invalid controls are tolerated by the headless command checker.
        isAutoRunEnabled();
        return true;
    };

    panel.onResizing = panel.onResize = function () {
        this.layout.resize();
    };
    panel.layout.layout(true);

    if (!isDockablePanel) {
        panel.center();
        panel.show();
    }
}

})(this);
