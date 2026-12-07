
import asyncio
import json
import logging
import platform
import threading
import time
from fractions import Fraction
from pathlib import Path

import cv2
from aiortc import RTCPeerConnection, RTCSessionDescription, VideoStreamTrack
from av import VideoFrame
from flask import Flask, jsonify, request, send_from_directory
from werkzeug.serving import make_server

BASE_DIR = Path(__file__).resolve().parent
CONFIG_FILE = BASE_DIR / "config.json"

DEFAULT_CONFIG = {
    "active_camera": "",
    "raw_mode": False,
    "overlays": {
        "fps": True,
        "controls": False,
        "connection": True,
        "resolution": True,
        "camera_name": True,
        "latency": True,
        "video_delay": True
    },
    "resolution": "640x360",
    "target_fps": 20,
    "auto_reconnect": True
}

RESOLUTIONS = {
    "640x360": (640, 360),
    "854x480": (854, 480),
    "1280x720": (1280, 720),
    "1920x1080": (1920, 1080),
    "2560x1440": (2560, 1440)
}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s"
)

logger = logging.getLogger("shutterlink")

config_lock = threading.Lock()
peers = set()
event_loop = None

viewer_app = Flask("shutterlink_viewer", static_folder=None)
settings_app = Flask("shutterlink_settings", static_folder=None)


def load_config():
    with config_lock:
        if not CONFIG_FILE.exists():
            save_config_unlocked(DEFAULT_CONFIG)

        try:
            with CONFIG_FILE.open("r", encoding="utf-8") as file:
                data = json.load(file)

            config = DEFAULT_CONFIG.copy()
            config.update(data)
            config["overlays"] = {
                **DEFAULT_CONFIG["overlays"],
                **data.get("overlays", {})
            }

            return config

        except (OSError, json.JSONDecodeError):
            logger.exception("Configuration loading failed")
            return DEFAULT_CONFIG.copy()


def save_config_unlocked(config):
    temporary = CONFIG_FILE.with_suffix(".tmp")

    with temporary.open("w", encoding="utf-8") as file:
        json.dump(config, file, indent=4)

    temporary.replace(CONFIG_FILE)


def save_config(config):
    with config_lock:
        save_config_unlocked(config)


class CameraManager:
    def __init__(self):
        self.lock = threading.RLock()
        self.frame_lock = threading.Lock()

        self.cameras = []
        self.frame = None
        self.selected = ""
        self.settings = {}
        self.config = {}

        self.capture_thread = None
        self.stop_event = None
        self.capture_signature = None

        threading.Thread(
            target=self.scan_loop,
            daemon=True
        ).start()

    def detect_cameras(self):
        found = []
        system = platform.system()

        try:
            from picamera2 import Picamera2

            for index, info in enumerate(Picamera2.global_camera_info()):
                found.append({
                    "id": f"csi:{index}",
                    "name": info.get(
                        "Model",
                        f"Raspberry Pi Camera {index + 1}"
                    ),
                    "type": "Raspberry Pi CSI",
                    "device": str(index)
                })

        except (ImportError, RuntimeError, OSError):
            pass

        if system == "Linux":
            for device in sorted(Path("/dev").glob("video*")):
                name_file = Path(
                    f"/sys/class/video4linux/{device.name}/name"
                )

                try:
                    name = name_file.read_text().strip()
                except OSError:
                    name = device.name

                found.append({
                    "id": f"usb:{device}",
                    "name": name,
                    "type": "USB / V4L2",
                    "device": str(device)
                })

        else:
            backend = (
                cv2.CAP_DSHOW if system == "Windows"
                else cv2.CAP_AVFOUNDATION
            )

            for index in range(10):
                capture = cv2.VideoCapture(index, backend)

                if capture.isOpened():
                    success, _ = capture.read()

                    if success:
                        found.append({
                            "id": f"usb:{index}",
                            "name": f"Camera {index}",
                            "type": "USB camera",
                            "device": str(index)
                        })

                capture.release()

        return found

    def scan_loop(self):
        while True:
            try:
                cameras = self.detect_cameras()

                with self.lock:
                    self.cameras = cameras
                    selected = self.selected
                    current_config = self.config.copy()

                    running = (
                        self.capture_thread is not None
                        and self.capture_thread.is_alive()
                    )

                    available = any(
                        camera["id"] == selected
                        for camera in cameras
                    )

                    if selected and available and not running:
                        self.capture_signature = None

                if selected and available and not running:
                    self.configure(current_config)

            except Exception:
                logger.exception("Camera discovery failed")

            time.sleep(4)

    def get_cameras(self):
        with self.lock:
            return list(self.cameras)

    def configure(self, config):
        resolution = config.get("resolution", "640x360")

        if resolution not in RESOLUTIONS:
            resolution = "640x360"

        width, height = RESOLUTIONS[resolution]

        try:
            fps = max(1, min(60, int(config.get("target_fps", 20))))
        except (ValueError, TypeError):
            fps = 20

        selected = str(config.get("active_camera", ""))
        signature = (selected, width, height, fps)

        with self.lock:
            self.config = config.copy()
            self.selected = selected

            self.settings = {
                "width": width,
                "height": height,
                "fps": fps
            }

            if signature == self.capture_signature:
                return

            self.capture_signature = signature

            if self.stop_event:
                self.stop_event.set()

            if self.capture_thread and self.capture_thread.is_alive():
                self.capture_thread.join(timeout=3)

            with self.frame_lock:
                self.frame = None

            self.stop_event = threading.Event()

            if not selected:
                self.capture_thread = None
                return

            source = next(
                (
                    camera for camera in self.cameras
                    if camera["id"] == selected
                ),
                None
            )

            if source is None:
                self.capture_thread = None
                self.capture_signature = None
                return

            event = self.stop_event
            settings = self.settings.copy()

            self.capture_thread = threading.Thread(
                target=self.capture_loop,
                args=(source, settings, event),
                daemon=True
            )

            self.capture_thread.start()

    def capture_loop(self, source, settings, stop_event):
        width = settings["width"]
        height = settings["height"]
        fps = settings["fps"]

        while not stop_event.is_set():
            capture = None
            picamera = None

            try:
                if source["id"].startswith("csi:"):
                    from picamera2 import Picamera2

                    picamera = Picamera2(int(source["device"]))

                    camera_config = picamera.create_video_configuration(
                        main={
                            "size": (width, height),
                            "format": "RGB888"
                        },
                        controls={
                            "FrameRate": fps
                        }
                    )

                    picamera.configure(camera_config)
                    picamera.start()

                    logger.info("Started CSI camera: %s", source["name"])

                else:
                    device = source["device"]

                    if platform.system() == "Windows":
                        capture = cv2.VideoCapture(
                            int(device),
                            cv2.CAP_DSHOW
                        )
                    elif platform.system() == "Darwin":
                        capture = cv2.VideoCapture(
                            int(device),
                            cv2.CAP_AVFOUNDATION
                        )
                    else:
                        capture = cv2.VideoCapture(
                            device,
                            cv2.CAP_V4L2
                        )

                    capture.set(cv2.CAP_PROP_FRAME_WIDTH, width)
                    capture.set(cv2.CAP_PROP_FRAME_HEIGHT, height)
                    capture.set(cv2.CAP_PROP_FPS, fps)
                    capture.set(cv2.CAP_PROP_BUFFERSIZE, 1)

                    if not capture.isOpened():
                        raise RuntimeError("Could not open camera")

                    logger.info("Started camera: %s", source["name"])

                while not stop_event.is_set():
                    if picamera:
                        frame = picamera.capture_array()

                        if frame is not None:
                            frame = cv2.cvtColor(
                                frame,
                                cv2.COLOR_RGB2BGR
                            )
                    else:
                        success, frame = capture.read()

                        if not success:
                            raise RuntimeError("Camera read failed")

                    if frame is not None:
                        with self.frame_lock:
                            self.frame = frame

            except Exception:
                logger.exception("Camera capture error")

                if not stop_event.is_set():
                    stop_event.wait(2)

            finally:
                if capture:
                    capture.release()

                if picamera:
                    try:
                        picamera.stop()
                        picamera.close()
                    except Exception:
                        pass

    def get_frame(self):
        with self.frame_lock:
            if self.frame is None:
                return None

            return self.frame.copy()

    def get_fps(self):
        with self.lock:
            return self.settings.get("fps", 20)


camera_manager = CameraManager()


class CameraTrack(VideoStreamTrack):
    def __init__(self):
        super().__init__()
        self.timestamp = 0
        self.deadline = None

    async def recv(self):
        loop = asyncio.get_running_loop()
        fps = max(1, camera_manager.get_fps())
        interval = 1 / fps

        if self.deadline is None:
            self.deadline = loop.time()

        self.deadline += interval

        delay = self.deadline - loop.time()

        if delay > 0:
            await asyncio.sleep(delay)
        else:
            self.deadline = loop.time()

        frame = camera_manager.get_frame()

        while frame is None:
            await asyncio.sleep(0.005)
            frame = camera_manager.get_frame()

        self.timestamp += int(90000 / fps)

        video_frame = VideoFrame.from_ndarray(
            frame,
            format="bgr24"
        )

        video_frame.pts = self.timestamp
        video_frame.time_base = Fraction(1, 90000)

        return video_frame


async def negotiate(data):
    config = load_config()
    camera_manager.configure(config)

    if not config.get("active_camera"):
        raise ValueError("No camera selected")

    pc = RTCPeerConnection()
    peers.add(pc)

    pc.addTrack(CameraTrack())

    @pc.on("connectionstatechange")
    async def on_connectionstatechange():
        if pc.connectionState in ("failed", "closed", "disconnected"):
            await pc.close()
            peers.discard(pc)

    try:
        await pc.setRemoteDescription(
            RTCSessionDescription(
                sdp=data["sdp"],
                type=data["type"]
            )
        )

        answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)

        return {
            "sdp": pc.localDescription.sdp,
            "type": pc.localDescription.type
        }

    except Exception:
        await pc.close()
        peers.discard(pc)
        raise


def serve_file(filename):
    response = send_from_directory(BASE_DIR, filename)
    response.headers["Cache-Control"] = "no-store"
    return response


@viewer_app.route("/")
def viewer():
    return serve_file("index.html")


@viewer_app.route("/style.css")
def viewer_css():
    return serve_file("style.css")


@viewer_app.route("/script.js")
def viewer_js():
    return serve_file("script.js")


@viewer_app.route("/api/cameras")
def viewer_cameras():
    return jsonify(camera_manager.get_cameras())


@viewer_app.route("/offer", methods=["POST"])
def offer():
    data = request.get_json(silent=True)

    if not isinstance(data, dict):
        return jsonify({"error": "Invalid offer"}), 400

    if not event_loop or not event_loop.is_running():
        return jsonify({"error": "WebRTC is not ready"}), 503

    try:
        future = asyncio.run_coroutine_threadsafe(
            negotiate(data),
            event_loop
        )

        result = future.result(timeout=30)
        return jsonify(result)

    except Exception:
        logger.exception("WebRTC negotiation failed")
        return jsonify({"error": "WebRTC negotiation failed"}), 500


@settings_app.route("/")
def settings():
    return serve_file("index.html")


@settings_app.route("/style.css")
def settings_css():
    return serve_file("style.css")


@settings_app.route("/script.js")
def settings_js():
    return serve_file("script.js")


@settings_app.after_request
def add_cors(response):
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type"
    return response


@settings_app.route("/api/config", methods=["GET", "POST", "OPTIONS"])
def api_config():
    if request.method == "OPTIONS":
        return "", 204

    if request.method == "GET":
        return jsonify(load_config())

    data = request.get_json(silent=True)

    if not isinstance(data, dict):
        return jsonify({"error": "Invalid configuration"}), 400

    config = DEFAULT_CONFIG.copy()
    config.update(data)

    overlays = config.get("overlays", {})

    if not isinstance(overlays, dict):
        overlays = {}

    config["overlays"] = {
        key: bool(overlays.get(key, False))
        for key in DEFAULT_CONFIG["overlays"]
    }

    config["raw_mode"] = bool(config.get("raw_mode", False))
    config["auto_reconnect"] = bool(
        config.get("auto_reconnect", True)
    )

    resolution = str(config.get("resolution", "640x360"))

    config["resolution"] = (
        resolution if resolution in RESOLUTIONS else "640x360"
    )

    try:
        config["target_fps"] = max(
            1, min(60, int(config.get("target_fps", 20)))
        )
    except (ValueError, TypeError):
        config["target_fps"] = 20

    camera_id = str(config.get("active_camera", ""))
    available = camera_manager.get_cameras()

    if not any(camera["id"] == camera_id for camera in available):
        camera_id = ""

    config["active_camera"] = camera_id

    save_config(config)
    camera_manager.configure(config)

    logger.info("Settings updated")

    return jsonify({
        "success": True,
        "config": config
    })


@settings_app.route("/api/cameras")
def settings_cameras():
    return jsonify(camera_manager.get_cameras())


def run_server(app, port):
    server = make_server(
        "0.0.0.0",
        port,
        app,
        threaded=True
    )

    logger.info("Listening on port %s", port)
    server.serve_forever()


def start_event_loop():
    global event_loop

    event_loop = asyncio.new_event_loop()
    asyncio.set_event_loop(event_loop)
    event_loop.run_forever()


async def shutdown_peers():
    for pc in list(peers):
        await pc.close()

    peers.clear()


if __name__ == "__main__":
    loop_thread = threading.Thread(
        target=start_event_loop,
        daemon=True
    )
    loop_thread.start()

    while event_loop is None or not event_loop.is_running():
        time.sleep(0.01)

    threading.Thread(
        target=run_server,
        args=(viewer_app, 8000),
        daemon=True
    ).start()

    threading.Thread(
        target=run_server,
        args=(settings_app, 8001),
        daemon=True
    ).start()

    logger.info("Shutterlink started")
    logger.info("Viewer: http://localhost:8000")
    logger.info("Settings: http://localhost:8001")

    try:
        while True:
            time.sleep(1)

    except KeyboardInterrupt:
        logger.info("Shutting down")

        future = asyncio.run_coroutine_threadsafe(
            shutdown_peers(),
            event_loop
        )

        future.result(timeout=10)
        event_loop.call_soon_threadsafe(event_loop.stop)
