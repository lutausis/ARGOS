# Running ARGOS

The dashboard and FastAPI server run on the operator’s laptop. A Raspberry Pi 5 on the drone reads MAVLink and runs YOLO26n. Start with the laptop to inspect the interface. Add the Pi when the hardware is connected.

## 1. Run the server on Windows

Open PowerShell in the folder containing `backend`, `frontend` and `raspberry_pi`. Use Python 3.10 or later. Run the first two commands once to install the server dependencies.

```powershell
py -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r .\backend\requirements.txt
```

For a local preview, start the API on the laptop only.

```powershell
.\.venv\Scripts\python.exe -m uvicorn main:app --app-dir .\backend --host 127.0.0.1 --port 8000
```

Leave this window open. The API documentation is at [127.0.0.1:8000/docs](http://127.0.0.1:8000/docs). The server creates its local database and image directory on first launch.

## 2. Open the dashboard

Open a second PowerShell window in the same project folder. Serve only the frontend directory.

```powershell
.\.venv\Scripts\python.exe -m http.server 5500 --bind 127.0.0.1 --directory .\frontend
```

Open [127.0.0.1:5500](http://127.0.0.1:5500/) in a browser. The current page loads Leaflet from a CDN and map tiles from OpenStreetMap. These resources need an internet connection when they are not cached. Without a Pi, the server can be online while the drone remains offline.

## 3. Connect the Raspberry Pi

Use a trusted local network. The prototype communicates over unencrypted HTTP. Keep the operator interface on the laptop and avoid exposing port 8000 to the public internet.

To connect the Pi, stop the local preview API with **Ctrl+C** in the first window. Generate a shared token once, keep it private, and reuse it at both ends.

```powershell
.\.venv\Scripts\python.exe -c "import secrets; print(secrets.token_hex(32))"
```

In that PowerShell window, enter the token when prompted. Use `ipconfig` to find the laptop’s Wi-Fi IPv4 address, then start the server.

```powershell
$env:ARGOS_AGENT_TOKEN = Read-Host "ARGOS token"
ipconfig
.\.venv\Scripts\python.exe -m uvicorn main:app --app-dir .\backend --host 0.0.0.0 --port 8000
```

The token is required for remote Pi requests. The operator endpoints remain local to the laptop. Run a single Uvicorn worker because the live mission state and track are held in memory.

Copy the entire [raspberry_pi](../raspberry_pi/) folder to the Pi. Keep the `models` directory next to `argos_drone.py`. If you already have the working camera environment, activate it and check the imports below. For a fresh 64-bit Raspberry Pi OS installation with camera and UART support, use a terminal in the copied directory.

```bash
sudo apt update
sudo apt install python3-venv python3-picamera2
python3 -m venv --system-site-packages .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python -c "import cv2, picamera2, pymavlink, serial, requests, ncnn, ultralytics"
```

The application defaults to `/dev/ttyAMA0` at 115200 baud. Check that the selected UART is enabled and receives MAVLink from the flight controller. The camera defaults to Picamera2 at 1280 × 720, with 640-pixel inference, a 0.20 confidence threshold and a three-second interval between upload attempts.

Use Bash to enter the shared token and the IPv4 address of the **laptop**. The address should contain only the four numbers separated by dots.

```bash
read -rsp 'ARGOS token: ' ARGOS_AGENT_TOKEN
echo
export ARGOS_AGENT_TOKEN
read -rp 'Laptop IPv4: ' LAPTOP_IP
python argos_drone.py --server "http://${LAPTOP_IP}:8000"
```

For a telemetry-only check, append `--telemetry-only` to the last command. Run one copy of the Pi program at a time. Use **Start Mission** in the dashboard to begin the search and **Stop Mission** to return to standby. Press **Ctrl+C** in the terminals to stop the programs.

## What is saved

The laptop stores records in `backend/drone.db` and photos in `backend/uploads/`. Keep both together when moving a session to another computer. A server restart clears the in-memory track. Declining a pending candidate removes its photo. Removing a previously confirmed detection hides it from the active history and permits undo.

The Pi pauses detection if it has no recent mission response for roughly six seconds. This version has no persistent queue for failed uploads. A live map marker records the drone location at capture, which can differ from a person’s position on the ground.
