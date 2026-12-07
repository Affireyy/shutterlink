
const SETTINGS_API = `${location.protocol}//${location.hostname}:8001`;
const VIEWER_API = `${location.protocol}//${location.hostname}:8000`;

const $ = id => document.getElementById(id);

let config = null;
let peer = null;
let reconnectTimer = null;
let statsTimer = null;
let cameraTimer = null;
let configTimer = null;
let saveTimer = null;
let reconnectAttempts = 0;
let lastFrames = 0;
let lastStatsTime = 0;
let cameraCache = [];
let videoFrameCallback = null;
let currentCamera = "";

const page = location.port === "8001" ? "settings" : "viewer";

async function getConfig() {
    const response = await fetch(`${SETTINGS_API}/api/config`, {
        cache: "no-store"
    });

    if (!response.ok) {
        throw new Error("Could not load settings");
    }

    return response.json();
}

async function saveConfig(data) {
    const response = await fetch(`${SETTINGS_API}/api/config`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json"
        },
        body: JSON.stringify(data)
    });

    const result = await response.json();

    if (!response.ok) {
        throw new Error(result.error || "Could not save settings");
    }

    return result;
}

async function getCameras() {
    const response = await fetch(`${SETTINGS_API}/api/cameras`, {
        cache: "no-store"
    });

    if (!response.ok) {
        throw new Error("Camera discovery failed");
    }

    return response.json();
}

function selectPage() {
    const isSettings = page === "settings";

    $("viewer-page").classList.toggle("hidden", isSettings);
    $("settings-page").classList.toggle("hidden", !isSettings);
}

function setMessage(message, visible = true) {
    $("viewer-message-text").textContent = message;
    $("viewer-message").classList.toggle("hidden", !visible);
}

function activeSource() {
    return config.active_camera;
}

function updateOverlays() {
    const raw = config.raw_mode;
    const overlays = config.overlays || {};

    $("overlay-layer").classList.toggle("hidden", raw);

    const visibility = {
        "camera-name": overlays.camera_name,
        "connection-status": overlays.connection,
        "fps-counter": overlays.fps,
        "resolution-display": overlays.resolution,
        "latency-display": overlays.latency,
        "video-delay-display": overlays.video_delay
    };

    Object.entries(visibility).forEach(([id, enabled]) => {
        $(id).classList.toggle("hidden", raw || !enabled);
    });

    $("camera-video").controls = !raw && !!overlays.controls;
}

function updateConnection(text) {
    $("connection-status").textContent = text;
}

function waitForIceGathering(pc) {
    if (pc.iceGatheringState === "complete") {
        return Promise.resolve();
    }

    return new Promise(resolve => {
        const timeout = setTimeout(resolve, 5000);

        pc.addEventListener("icegatheringstatechange", () => {
            if (pc.iceGatheringState === "complete") {
                clearTimeout(timeout);
                resolve();
            }
        });
    });
}

async function connectCamera() {
    clearTimeout(reconnectTimer);
    stopStats();

    if (peer) {
        peer.close();
        peer = null;
    }

    const camera = activeSource();

    if (!camera) {
        setMessage("No camera selected");
        return;
    }

    currentCamera = camera;
    $("camera-name").textContent = camera;
    setMessage("Connecting to camera...");

    try {
        const pc = new RTCPeerConnection({
            bundlePolicy: "max-bundle"
        });

        peer = pc;

        pc.addTransceiver("video", {
            direction: "recvonly"
        });

        pc.ontrack = event => {
            if (peer !== pc) return;

            if (event.streams && event.streams[0]) {
                $("camera-video").srcObject = event.streams[0];
            } else {
                const stream = $("camera-video").srcObject ||
                    new MediaStream();

                stream.addTrack(event.track);
                $("camera-video").srcObject = stream;
            }

            $("camera-video").play().catch(() => {});
            startVideoFrameMeasurement();
            setMessage("", false);
        };

        pc.onconnectionstatechange = () => {
            if (peer !== pc) return;

            const state = pc.connectionState;
            updateConnection(state);

            if (state === "connected") {
                reconnectAttempts = 0;
                setMessage("", false);
                startStats();
            }

            if (state === "failed" || state === "disconnected") {
                stopStats();
                stopVideoFrameMeasurement();
                setMessage("Connection lost");

                if (config.auto_reconnect) {
                    scheduleReconnect();
                }
            }
        };

        const offer = await pc.createOffer();

        await pc.setLocalDescription(offer);
        await waitForIceGathering(pc);

        const response = await fetch(`${VIEWER_API}/offer`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                sdp: pc.localDescription.sdp,
                type: pc.localDescription.type
            })
        });

        if (!response.ok) {
            const error = await response.json();
            throw new Error(error.error || "WebRTC connection failed");
        }

        const answer = await response.json();

        if (peer !== pc) return;

        await pc.setRemoteDescription(answer);

    } catch (error) {
        console.error("Camera connection failed:", error);

        if (peer && peer.connectionState !== "closed") {
            peer.close();
        }

        if (config.auto_reconnect) {
            scheduleReconnect();
        }

        setMessage("Unable to connect to camera");
        updateConnection("Disconnected");
    }
}

function scheduleReconnect() {
    clearTimeout(reconnectTimer);

    const delay = Math.min(
        1000 * Math.pow(2, reconnectAttempts),
        10000
    );

    reconnectAttempts++;

    reconnectTimer = setTimeout(async () => {
        try {
            config = await getConfig();
        } catch (error) {
            console.error(error);
        }

        connectCamera();
    }, delay);
}

function startStats() {
    stopStats();

    lastFrames = 0;
    lastStatsTime = 0;

    statsTimer = setInterval(async () => {
        if (!peer || peer.connectionState !== "connected") {
            return;
        }

        try {
            const stats = await peer.getStats();

            let fps = 0;
            let latency = null;

            stats.forEach(report => {
                if (
                    report.type === "inbound-rtp" &&
                    report.kind === "video"
                ) {
                    const frames = report.framesDecoded || 0;
                    const now = performance.now();

                    if (lastStatsTime) {
                        fps = Math.round(
                            (frames - lastFrames) * 1000 /
                            (now - lastStatsTime)
                        );
                    }

                    lastFrames = frames;
                    lastStatsTime = now;
                }

                if (
                    report.type === "candidate-pair" &&
                    report.state === "succeeded" &&
                    report.nominated &&
                    report.currentRoundTripTime !== undefined
                ) {
                    latency = Math.round(
                        report.currentRoundTripTime * 1000
                    );
                }
            });

            $("fps-counter").textContent = `${fps} FPS`;

            if (latency !== null) {
                $("latency-display").textContent =
                    `Network RTT: ${latency} ms`;
            }

            const video = $("camera-video");

            if (video.videoWidth && video.videoHeight) {
                $("resolution-display").textContent =
                    `${video.videoWidth} × ${video.videoHeight}`;
            }

        } catch (error) {
            console.error("Stats error:", error);
        }
    }, 1000);
}

function stopStats() {
    clearInterval(statsTimer);
}

function startVideoFrameMeasurement() {
    stopVideoFrameMeasurement();

    const video = $("camera-video");

    if (!("requestVideoFrameCallback" in video)) {
        $("video-delay-display").textContent =
            "Playback delay: unavailable";
        return;
    }

    const measure = (now, metadata) => {
        if (!video.isConnected) return;

        if (
            typeof metadata.captureTime === "number" &&
            Number.isFinite(metadata.captureTime)
        ) {
            const delay = performance.now() - metadata.captureTime;

            if (delay >= 0 && delay < 10000) {
                $("video-delay-display").textContent =
                    `Playback delay: ~${Math.round(delay)} ms`;
            } else {
                $("video-delay-display").textContent =
                    "Playback delay: unavailable";
            }
        } else {
            $("video-delay-display").textContent =
                "Playback delay: unsupported";
        }

        videoFrameCallback = video.requestVideoFrameCallback(measure);
    };

    videoFrameCallback = video.requestVideoFrameCallback(measure);
}

function stopVideoFrameMeasurement() {
    const video = $("camera-video");

    if (
        videoFrameCallback !== null &&
        "cancelVideoFrameCallback" in video
    ) {
        video.cancelVideoFrameCallback(videoFrameCallback);
    }

    videoFrameCallback = null;
}

async function initializeViewer() {
    config = await getConfig();

    updateOverlays();

    await connectCamera();

    configTimer = setInterval(async () => {
        try {
            const updated = await getConfig();

            const streamChanged =
                updated.active_camera !== config.active_camera ||
                updated.resolution !== config.resolution ||
                updated.target_fps !== config.target_fps;

            const appearanceChanged =
                JSON.stringify(updated.overlays) !==
                JSON.stringify(config.overlays) ||
                updated.raw_mode !== config.raw_mode;

            const reconnectChanged =
                updated.auto_reconnect !== config.auto_reconnect;

            config = updated;

            if (appearanceChanged) {
                updateOverlays();
            }

            if (streamChanged) {
                await connectCamera();
            }

            if (reconnectChanged && !config.auto_reconnect) {
                clearTimeout(reconnectTimer);
            }

        } catch (error) {
            console.error("Configuration refresh failed:", error);
        }
    }, 1000);
}

function populateCameraSelect(cameras, selected) {
    const select = $("active-camera");
    const previous = selected || select.value;

    select.innerHTML = "";

    if (!cameras.length) {
        const option = document.createElement("option");
        option.value = "";
        option.textContent = "No cameras detected";
        select.appendChild(option);

        $("camera-count").textContent = "No cameras detected";
        $("selected-camera-info").textContent =
            "Connect a camera and refresh the list.";

        return;
    }

    cameras.forEach(camera => {
        const option = document.createElement("option");

        option.value = camera.id;
        option.textContent = camera.name;

        select.appendChild(option);
    });

    if (cameras.some(camera => camera.id === previous)) {
        select.value = previous;
    }

    $("camera-count").textContent =
        `${cameras.length} camera${cameras.length === 1 ? "" : "s"} detected`;

    updateCameraInfo(cameras);
}

function updateCameraInfo(cameras) {
    const selected = cameras.find(
        camera => camera.id === $("active-camera").value
    );

    $("selected-camera-info").textContent = selected
        ? `${selected.type} · ${selected.device}`
        : "No camera selected";
}

async function refreshCameras() {
    const button = $("refresh-cameras");

    button.disabled = true;
    button.textContent = "Scanning...";

    try {
        cameraCache = await getCameras();

        populateCameraSelect(
            cameraCache,
            $("active-camera").value || config?.active_camera
        );

    } catch (error) {
        console.error(error);
        $("camera-count").textContent = "Camera discovery failed";
    } finally {
        button.disabled = false;
        button.textContent = "Refresh";
    }
}

function updateRawMode() {
    $("overlay-settings").classList.toggle(
        "hidden",
        $("raw-mode").checked
    );
}

function fillSettings() {
    $("raw-mode").checked = config.raw_mode;

    $("overlay-fps").checked = config.overlays.fps;
    $("overlay-controls").checked = config.overlays.controls;
    $("overlay-connection").checked = config.overlays.connection;
    $("overlay-resolution").checked = config.overlays.resolution;
    $("overlay-camera-name").checked = config.overlays.camera_name;
    $("overlay-latency").checked = config.overlays.latency;
    $("overlay-video-delay").checked = config.overlays.video_delay;

    $("resolution").value = config.resolution;
    $("target-fps").value = config.target_fps;
    $("auto-reconnect").checked = config.auto_reconnect;

    updateRawMode();
}

function collectSettings() {
    return {
        ...config,
        active_camera: $("active-camera").value,
        raw_mode: $("raw-mode").checked,
        overlays: {
            fps: $("overlay-fps").checked,
            controls: $("overlay-controls").checked,
            connection: $("overlay-connection").checked,
            resolution: $("overlay-resolution").checked,
            camera_name: $("overlay-camera-name").checked,
            latency: $("overlay-latency").checked,
            video_delay: $("overlay-video-delay").checked
        },
        resolution: $("resolution").value,
        target_fps: Number($("target-fps").value),
        auto_reconnect: $("auto-reconnect").checked
    };
}

async function saveCurrentSettings() {
    const status = $("save-status");
    const button = $("save-settings");

    button.disabled = true;
    status.textContent = "Saving...";

    try {
        const updatedConfig = collectSettings();
        const result = await saveConfig(updatedConfig);

        config = result.config;
        status.textContent = "Saved automatically";
    } catch (error) {
        console.error(error);
        status.textContent = error.message || "Save failed";
    } finally {
        button.disabled = false;
    }
}

function queueSettingsSave() {
    $("save-status").textContent = "Changes pending...";

    clearTimeout(saveTimer);

    saveTimer = setTimeout(() => {
        saveCurrentSettings();
    }, 350);
}

async function initializeSettings() {
    config = await getConfig();

    fillSettings();

    await refreshCameras();

    $("refresh-cameras").addEventListener(
        "click",
        refreshCameras
    );

    $("active-camera").addEventListener("change", () => {
        updateCameraInfo(cameraCache);
        queueSettingsSave();
    });

    $("raw-mode").addEventListener("change", () => {
        updateRawMode();
        queueSettingsSave();
    });

    const settingIds = [
        "overlay-fps",
        "overlay-controls",
        "overlay-connection",
        "overlay-resolution",
        "overlay-camera-name",
        "overlay-latency",
        "overlay-video-delay",
        "resolution",
        "target-fps",
        "auto-reconnect"
    ];

    settingIds.forEach(id => {
        $(id).addEventListener("change", queueSettingsSave);
    });

    $("target-fps").addEventListener("input", queueSettingsSave);

    $("save-settings").addEventListener("click", async () => {
        clearTimeout(saveTimer);
        await saveCurrentSettings();
    });

    cameraTimer = setInterval(refreshCameras, 10000);
}

async function initialize() {
    selectPage();

    try {
        if (page === "settings") {
            await initializeSettings();
        } else {
            await initializeViewer();
        }
    } catch (error) {
        console.error(error);

        if (page === "viewer") {
            setMessage("Could not load Shutterlink");
        } else {
            $("save-status").textContent =
                "Could not connect to Shutterlink";
        }
    }
}

initialize();
