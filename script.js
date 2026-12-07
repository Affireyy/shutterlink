
const API = `${location.protocol}//${location.hostname}:8001`;

const $ = id => document.getElementById(id);

let config = null;
let peer = null;
let reconnectTimer = null;
let statsTimer = null;
let reconnectAttempts = 0;
let lastFrames = 0;
let lastStatsTime = 0;

const page = location.port === "8001" ? "settings" : "viewer";

async function getConfig() {
    const response = await fetch(`${API}/api/config`, {
        cache: "no-store"
    });

    if (!response.ok) {
        throw new Error("Could not load configuration");
    }

    return response.json();
}

async function saveConfig(data) {
    const response = await fetch(`${API}/api/config`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json"
        },
        body: JSON.stringify(data)
    });

    if (!response.ok) {
        throw new Error("Could not save configuration");
    }

    return response.json();
}

function activeSource() {
    return config.sources.find(
        source => source.id === config.active_camera
    );
}

function setMessage(message, visible = true) {
    $("viewer-message-text").textContent = message;
    $("viewer-message").classList.toggle("hidden", !visible);
}

function updateOverlays() {
    const raw = config.raw_mode;
    const overlays = config.overlays;

    $("overlay-layer").classList.toggle("hidden", raw);

    $("camera-name").classList.toggle(
        "hidden",
        raw || !overlays.camera_name
    );

    $("connection-status").classList.toggle(
        "hidden",
        raw || !overlays.connection
    );

    $("fps-counter").classList.toggle(
        "hidden",
        raw || !overlays.fps
    );

    $("resolution-display").classList.toggle(
        "hidden",
        raw || !overlays.resolution
    );

    $("latency-display").classList.toggle(
        "hidden",
        raw || !overlays.latency
    );

    $("camera-video").controls = !raw && overlays.controls;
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

    if (peer) {
        peer.close();
        peer = null;
    }

    const source = activeSource();

    if (!source) {
        setMessage("No camera configured");
        return;
    }

    $("camera-name").textContent = source.name;
    setMessage("Connecting to camera...");

    try {
        const pc = new RTCPeerConnection({
            bundlePolicy: "max-bundle"
        });

        peer = pc;

        pc.addTransceiver("video", {
            direction: "recvonly"
        });

        pc.addTransceiver("audio", {
            direction: "recvonly"
        });

        pc.ontrack = event => {
            if (event.streams && event.streams[0]) {
                $("camera-video").srcObject = event.streams[0];
            } else {
                const stream = $("camera-video").srcObject ||
                    new MediaStream();

                stream.addTrack(event.track);
                $("camera-video").srcObject = stream;
            }

            $("camera-video").play().catch(() => {});
            setMessage("", false);
        };

        pc.onconnectionstatechange = () => {
            const state = pc.connectionState;

            updateConnection(state);

            if (state === "connected") {
                reconnectAttempts = 0;
                setMessage("", false);
                startStats();
            }

            if (
                state === "failed" ||
                state === "disconnected" ||
                state === "closed"
            ) {
                stopStats();

                if (state !== "closed") {
                    setMessage("Connection lost");

                    if (config.auto_reconnect) {
                        scheduleReconnect();
                    }
                }
            }
        };

        const offer = await pc.createOffer();

        await pc.setLocalDescription(offer);
        await waitForIceGathering(pc);

        const response = await fetch(source.whep_url, {
            method: "POST",
            headers: {
                "Content-Type": "application/sdp",
                "Accept": "application/sdp"
            },
            body: pc.localDescription.sdp
        });

        if (!response.ok) {
            throw new Error(`WHEP error: ${response.status}`);
        }

        const answer = await response.text();

        await pc.setRemoteDescription({
            type: "answer",
            sdp: answer
        });

    } catch (error) {
        console.error("Camera connection failed:", error);

        setMessage("Unable to connect to camera");
        updateConnection("Disconnected");

        if (config.auto_reconnect) {
            scheduleReconnect();
        }
    }
}

function scheduleReconnect() {
    clearTimeout(reconnectTimer);

    const delay = Math.min(
        1000 * Math.pow(2, reconnectAttempts),
        10000
    );

    reconnectAttempts++;

    reconnectTimer = setTimeout(() => {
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

async function initializeViewer() {
    $("viewer-page").classList.remove("hidden");
    $("settings-page").classList.add("hidden");

    config = await getConfig();

    updateOverlays();

    await connectCamera();
}

function parseSources(text) {
    return text.split("\n")
        .map(line => line.trim())
        .filter(Boolean)
        .map((line, index) => {
            const separator = line.indexOf("|");

            if (separator === -1) {
                return null;
            }

            const name = line.slice(0, separator).trim();
            const url = line.slice(separator + 1).trim();

            if (!name || !url) {
                return null;
            }

            return {
                id: `camera-${index + 1}`,
                name,
                whep_url: url
            };
        })
        .filter(Boolean);
}

function populateCameraSelect() {
    const select = $("active-camera");
    select.innerHTML = "";

    config.sources.forEach(source => {
        const option = document.createElement("option");

        option.value = source.id;
        option.textContent = source.name;

        select.appendChild(option);
    });

    if (config.active_camera) {
        select.value = config.active_camera;
    }
}

function fillSettings() {
    $("camera-sources").value = config.sources
        .map(source => `${source.name} | ${source.whep_url}`)
        .join("\n");

    populateCameraSelect();

    $("raw-mode").checked = config.raw_mode;

    $("overlay-fps").checked = config.overlays.fps;
    $("overlay-controls").checked = config.overlays.controls;
    $("overlay-connection").checked = config.overlays.connection;
    $("overlay-resolution").checked = config.overlays.resolution;
    $("overlay-camera-name").checked = config.overlays.camera_name;
    $("overlay-latency").checked = config.overlays.latency;

    $("resolution").value = config.resolution;
    $("target-fps").value = config.target_fps;

    $("auto-reconnect").checked = config.auto_reconnect;

    updateRawMode();
}

function updateRawMode() {
    $("overlay-settings").classList.toggle(
        "hidden",
        $("raw-mode").checked
    );
}

async function initializeSettings() {
    $("viewer-page").classList.add("hidden");
    $("settings-page").classList.remove("hidden");

    config = await getConfig();

    fillSettings();

    $("camera-sources").addEventListener("input", () => {
        const sources = parseSources($("camera-sources").value);

        const previous = $("active-camera").value;

        $("active-camera").innerHTML = "";

        sources.forEach(source => {
            const option = document.createElement("option");
            option.value = source.id;
            option.textContent = source.name;
            $("active-camera").appendChild(option);
        });

        if (sources.some(source => source.id === previous)) {
            $("active-camera").value = previous;
        }
    });

    $("raw-mode").addEventListener("change", updateRawMode);

    $("save-settings").addEventListener("click", async () => {
        const button = $("save-settings");
        const status = $("save-status");

        button.disabled = true;
        status.textContent = "Saving...";

        try {
            const sources = parseSources(
                $("camera-sources").value
            );

            config = {
                ...config,
                sources,
                active_camera: $("active-camera").value,
                raw_mode: $("raw-mode").checked,
                overlays: {
                    fps: $("overlay-fps").checked,
                    controls: $("overlay-controls").checked,
                    connection: $("overlay-connection").checked,
                    resolution: $("overlay-resolution").checked,
                    camera_name: $("overlay-camera-name").checked,
                    latency: $("overlay-latency").checked
                },
                resolution: $("resolution").value,
                target_fps: Number($("target-fps").value),
                auto_reconnect: $("auto-reconnect").checked
            };

            const result = await saveConfig(config);

            config = result.config;

            status.textContent = "Settings saved";

        } catch (error) {
            console.error(error);
            status.textContent = "Failed to save settings";
        } finally {
            button.disabled = false;
        }
    });
}

async function initialize() {
    try {
        if (page === "settings") {
            await initializeSettings();
        } else {
            await initializeViewer();
        }
    } catch (error) {
        console.error(error);

        if (page === "viewer") {
            setMessage("Could not load Shutterlink configuration");
        } else {
            $("save-status").textContent =
                "Could not connect to Shutterlink";
        }
    }
}

initialize();
