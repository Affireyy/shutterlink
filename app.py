
import json
import logging
import threading
from pathlib import Path

from flask import Flask, jsonify, request, send_from_directory
from werkzeug.serving import make_server

BASE_DIR = Path(__file__).resolve().parent
CONFIG_FILE = BASE_DIR / "config.json"

DEFAULT_CONFIG = {
    "sources": [],
    "active_camera": "",
    "raw_mode": True,
    "overlays": {
        "fps": False,
        "controls": False,
        "connection": False,
        "resolution": False,
        "camera_name": False,
        "latency": False
    },
    "resolution": "1280x720",
    "target_fps": 30,
    "auto_reconnect": True
}

config_lock = threading.Lock()

viewer_app = Flask("shutterlink_viewer", static_folder=None)
settings_app = Flask("shutterlink_settings", static_folder=None)

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger("shutterlink")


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

        except (json.JSONDecodeError, OSError):
            logger.exception("Could not load configuration")
            return DEFAULT_CONFIG.copy()


def save_config_unlocked(config):
    temporary = CONFIG_FILE.with_suffix(".tmp")

    with temporary.open("w", encoding="utf-8") as file:
        json.dump(config, file, indent=4)

    temporary.replace(CONFIG_FILE)


def save_config(config):
    with config_lock:
        save_config_unlocked(config)


def serve_file(filename):
    return send_from_directory(BASE_DIR, filename)


@viewer_app.route("/")
def viewer():
    return serve_file("index.html")


@viewer_app.route("/style.css")
def viewer_css():
    return serve_file("style.css")


@viewer_app.route("/script.js")
def viewer_js():
    return serve_file("script.js")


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
def add_cors_headers(response):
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

    sources = config.get("sources", [])

    if not isinstance(sources, list):
        return jsonify({"error": "Invalid camera sources"}), 400

    clean_sources = []

    for index, source in enumerate(sources):
        if not isinstance(source, dict):
            continue

        name = str(source.get("name", "")).strip()[:80]
        url = str(source.get("whep_url", "")).strip()[:1000]
        source_id = str(source.get("id", f"camera-{index + 1}"))[:80]

        if not name or not url.startswith(("http://", "https://")):
            continue

        clean_sources.append({
            "id": source_id,
            "name": name,
            "whep_url": url
        })

    config["sources"] = clean_sources

    active_camera = str(config.get("active_camera", ""))

    if not any(s["id"] == active_camera for s in clean_sources):
        active_camera = clean_sources[0]["id"] if clean_sources else ""

    config["active_camera"] = active_camera

    overlays = config.get("overlays", {})

    if not isinstance(overlays, dict):
        overlays = {}

    config["overlays"] = {
        key: bool(overlays.get(key, False))
        for key in DEFAULT_CONFIG["overlays"]
    }

    config["raw_mode"] = bool(config.get("raw_mode", True))
    config["auto_reconnect"] = bool(config.get("auto_reconnect", True))

    allowed_resolutions = {
        "640x360",
        "854x480",
        "1280x720",
        "1920x1080",
        "2560x1440"
    }

    resolution = str(config.get("resolution", "1280x720"))

    config["resolution"] = (
        resolution if resolution in allowed_resolutions else "1280x720"
    )

    try:
        config["target_fps"] = max(
            1, min(120, int(config.get("target_fps", 30)))
        )
    except (ValueError, TypeError):
        config["target_fps"] = 30

    save_config(config)

    logger.info("Configuration updated")

    return jsonify({
        "success": True,
        "config": config
    })


def run_server(app, port):
    server = make_server(
        "0.0.0.0",
        port,
        app,
        threaded=True
    )

    logger.info("Starting server on port %s", port)
    server.serve_forever()


if __name__ == "__main__":
    viewer_thread = threading.Thread(
        target=run_server,
        args=(viewer_app, 8000),
        daemon=True
    )

    settings_thread = threading.Thread(
        target=run_server,
        args=(settings_app, 8001),
        daemon=True
    )

    viewer_thread.start()
    settings_thread.start()

    logger.info("Shutterlink is running")
    logger.info("Viewer:   http://0.0.0.0:8000")
    logger.info("Settings: http://0.0.0.0:8001")

    try:
        viewer_thread.join()
        settings_thread.join()
    except KeyboardInterrupt:
        logger.info("Shutting down Shutterlink")
