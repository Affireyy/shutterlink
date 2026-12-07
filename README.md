# Shutterlink

Lightweight, low-latency camera streaming using Flask and MediaMTX WebRTC.

## Features

- Separate viewer and settings interfaces
- Viewer on port 8000
- Settings on port 8001
- WebRTC playback through MediaMTX
- Raw camera mode with no overlays
- Individually configurable overlays
- FPS monitoring
- Network round-trip time monitoring
- Automatic reconnection
- Multiple configurable camera sources
- Persistent JSON configuration
- No database
- No Node.js or frontend frameworks

## Requirements

- Python 3.9+
- Flask
- MediaMTX with WebRTC enabled
- A camera source configured in MediaMTX
- Network access to the MediaMTX WebRTC endpoint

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

Install Flask:

```bash
pip install flask
```

Start Shutterlink:

```bash
python app.py
```

## Access

Viewer:

http://YOUR_PI_IP:8000

Settings:

http://YOUR_PI_IP:8001

## Adding cameras

Open the settings page.

Under Camera Sources, add cameras using this format:

```text
Front Camera | http://YOUR_PI_IP:8889/front/whep
Back Camera | http://YOUR_PI_IP:8889/back/whep
```

Each camera must already exist as a MediaMTX path.

Select the camera you want to display and save.

## MediaMTX

Shutterlink uses MediaMTX for WebRTC transport.

Your MediaMTX configuration needs WebRTC enabled and an accessible HTTP listener.

For example:

```yaml
webrtc: yes
webrtcAddress: :8889
webrtcAllowOrigins:
  - '*'
```

Make sure your MediaMTX version supports these configuration options.

The WHEP URL for a path called `front` is:

```text
http://YOUR_PI_IP:8889/front/whep
```

For remote access, configure the appropriate WebRTC ICE hosts and network access. The WHEP HTTP endpoint being reachable does not guarantee that the WebRTC media connection can be established.

## Configuration

Shutterlink automatically generates `config.json` on first startup.

It stores:

- Camera sources
- Selected camera
- Overlay preferences
- Raw mode
- Target resolution
- Target FPS
- Automatic reconnection

You do not need to create this file manually.

## Important notes

### Resolution and FPS

The resolution and FPS settings represent desired output preferences.

They do not directly reconfigure the camera or MediaMTX source. Configure those settings at the camera or upstream encoder to change the actual stream.

### Latency

WebRTC is used to minimize latency.

Actual latency depends on:

- Camera capture delay
- Encoder buffering
- Network conditions
- Browser decoding
- MediaMTX configuration

The latency overlay measures WebRTC network round-trip time. It is not a measurement of total camera-to-screen latency.

### Security

The settings API currently has no authentication.

Use it only on a trusted network. Do not expose port 8001 directly to the public internet.

## Running as a service

Create a systemd service:

```bash
sudo nano /etc/systemd/system/shutterlink.service
```

Example:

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

Adjust the paths if your installation directory differs.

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

## License

MIT