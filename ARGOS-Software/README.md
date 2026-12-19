<p align="center">
  <img src="frontend/assets/ARGOS_logo_blue.svg" width="300" alt="ARGOS">
</p>

# Aerial Rescue Geo-Located Observation System

We built ARGOS to help an operator review drone photos during a search. A Raspberry Pi 5 runs YOLO26n on camera frames and reads MAVLink telemetry from the flight controller. When the model detects a possible person, the operator can zoom in, check the photo and confirm or reject it.

**[Raspberry Pi code](raspberry_pi/argos_drone.py) · [Server](backend/main.py) · [Dashboard](frontend/script.js) · [Training notebook](ai_training/YOLO_HERIDAL_Training.ipynb) · [Setup](docs/setup.md)**

![The camera and flight controller feed a Raspberry Pi. Wi-Fi connects the Pi to the server and dashboard on the operator laptop.](docs/ARGOS-Architecture.png)

## Follow one detection through the code

| Step | Where to look |
| --- | --- |
| 1. Read the camera and telemetry | [Python on the Pi](raspberry_pi/argos_drone.py) records the most recent GPS reading and capture time before running inference. |
| 2. Queue a photo for review | [FastAPI](backend/main.py) validates the upload. [SQLite](backend/database.py) holds the metadata and a path to the photo. |
| 3. Check the image | [HTML](frontend/index.html), [CSS](frontend/style.css) and [JavaScript](frontend/script.js) handle alerts, zoom, the map and the operator’s decision. |
| 4. Review the history | The operator can reopen a confirmed photo, copy its details, download the image or undo a removal. |

The marker shows the **drone’s position at capture**. A confirmed photo without a GPS reading stays in the history without a marker. Start and Stop control the search software. The flight controller remains responsible for the aircraft.

## Model selection

We tested all three models on the same 800 HERIDAL image tiles. We chose V1 because it found more of the annotated people than V2. The operator can reject a false alert, but a missed photo never reaches the review screen.

| Model | Precision | Recall | mAP@50 | mAP@50–95 |
| --- | ---: | ---: | ---: | ---: |
| Original YOLO26n | 47.91% | 42.43% | 43.63% | 24.95% |
| **YOLO26n V1** | 79.78% | **81.27%** | **84.98%** | **52.41%** |
| YOLO26n V2 | **80.14%** | 77.09% | 82.78% | 50.10% |

[Comparison CSV](ai_training/results/final_comparison.csv) · [Training and validation results](ai_training/README.md) · [Deployed NCNN model](raspberry_pi/models/best_ncnn_model/metadata.yaml)

## Run the project

The [setup guide](docs/setup.md) covers the Windows laptop and the Raspberry Pi. You can open the dashboard locally without the drone. The offline indicator and empty history are expected on a fresh installation.

The [editable architecture diagram](docs/ARGOS-Architecture.drawio) is included. Each laptop keeps its own database and photos. The source package excludes field photos, live databases, credentials and the HERIDAL dataset.
