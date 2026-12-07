
# Shutterlink

Lightweight, standalone camera streaming using Python, OpenCV, Flask and WebRTC.

Shutterlink automatically discovers connected cameras and streams them directly to a browser without requiring MediaMTX or another external streaming server.

## Features

- Automatic USB camera discovery
- Raspberry Pi CSI camera support through Picamera2
- Camera hotplug detection
- WebRTC video streaming
- Separate viewer and settings interfaces
- Raw camera mode without overlays
- Individually configurable overlays
- FPS monitoring
- Resolution monitoring
- WebRTC network RTT monitoring
- Automatic reconnection
- Configurable capture resolution and FPS
- JSON configuration
- No database
- No Node.js
- No external streaming server

## Requirements

- Python 3.10+
- Flask
- OpenCV
- aiortc
- PyAV
- A compatible USB camera or Raspberry Pi camera

Raspberry Pi CSI cameras additionally require Picamera2 and a supported Raspberry Pi camera stack.

## Installation

Clone the repository:

```bash
git clone YOUR_REPOSITORY_URL shutterlink
cd shutterlink
```

Create a virtual environment:

```bash
python3 -m venv venv
```

Activate it:

```bash
source venv/bin/activate
```

Install dependencies:

```bash
pip install flask aiortc av opencv-python-headless
```

On Windows, macOS and Linux, OpenCV camera support depends on the installed camera backend and operating system.

## Raspberry Pi installation

Install the system camera packages:

```bash
sudo apt update

sudo apt install -y \
    python3-opencv \
    python3-picamera2 \
    python3-venv
```

Create a virtual environment with access to the system camera packages:

```bash
python3 -m venv --system-site-packages venv
source venv/bin/activate
```

Install the remaining dependencies:

```bash
pip install flask aiortc
```

If PyAV is not available through your system packages, install it using:

```bash
pip install av
```

Picamera2 is optional. USB cameras do not require it.

## Starting Shutterlink

Run:

```bash
python app.py
```

Open the viewer:

http://YOUR_DEVICE_IP:8000

Open settings:

http://YOUR_DEVICE_IP:8001

## Camera selection

Open the settings page.

Shutterlink automatically scans for available cameras.

Select a camera from the camera selector and save your settings.

Newly connected cameras are discovered automatically.

On Linux, camera devices are discovered through `/dev/video*`.

On Windows and macOS, camera discovery uses OpenCV's available camera backends.

Raspberry Pi CSI cameras are discovered through Picamera2.

## Viewer modes

### Raw mode

Displays only the camera image.

All overlays and browser video controls are disabled.

### Custom mode

Allows individual control over:

- FPS counter
- Browser video controls
- Connection status
- Resolution
- Camera name
- Network RTT

## Stream configuration

### Resolution

Available capture resolutions:

- 640 × 360
- 854 × 480
- 1280 × 720
- 1920 × 1080
- 2560 × 1440

The actual camera must support the requested resolution. OpenCV camera backends may ignore unsupported requests.

### FPS

Target capture frame rate can be configured from 1 to 60 FPS.

The actual camera and browser may deliver a different frame rate.

## Latency

Shutterlink uses WebRTC for real-time video delivery.

Latency depends on:

- Camera capture buffering
- Camera exposure and processing
- Video encoding
- Network conditions
- Browser decoding
- Display buffering

The network RTT overlay measures WebRTC round-trip time. It does not measure total camera-to-screen latency.

The initial implementation uses aiortc's available video codecs and software encoding. Hardware encoding is not guaranteed.

## Configuration

Shutterlink generates `config.json` automatically.

The file stores:

- Selected camera
- Raw mode
- Overlay preferences
- Capture resolution
- Target FPS
- Automatic reconnection

Do not commit `config.json` to Git.

## Running as a systemd service

Create the service:

```bash
sudo nano /etc/systemd/system/shutterlink.service
```

Use:

```ini
[Unit]
Description=Shutterlink Camera Streaming
After=network.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/shutterlink
ExecStart=/opt/shutterlink/venv/bin/python /opt/shutterlink/app.py
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now shutterlink
```

Check status:

```bash
sudo systemctl status shutterlink
```

View logs:

```bash
sudo journalctl -u shutterlink -f
```

## Security

Shutterlink currently has no authentication.

Do not expose its settings interface directly to the public internet.

Use it on a trusted local network.

## License

MIT
