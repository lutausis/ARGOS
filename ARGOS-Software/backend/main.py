
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4
from time import monotonic
from threading import Lock
import os
from secrets import compare_digest

from fastapi import FastAPI, File, Form, HTTPException, UploadFile, Request
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, FiniteFloat

from database import get_connection, init_database


BASE_DIR = Path(__file__).resolve().parent
UPLOAD_DIR = BASE_DIR / "uploads"
UPLOAD_DIR.mkdir(exist_ok=True)

MIN_CONFIDENCE = 0.20
MAX_IMAGE_BYTES = 5 * 1024 * 1024

IMAGE_EXTENSIONS = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
}


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_database()
    yield


app = FastAPI(
    title="ARGOS Detection API",
    lifespan=lifespan
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://127.0.0.1:5500",
        "http://localhost:5500"
    ],
    allow_methods=["GET", "POST"],
    allow_headers=["*"]
)

# Operator UI stays on the laptop. The Pi may access only the three
# ingestion/control-poll routes with a shared key on a trusted LAN.
AGENT_TOKEN = os.environ.get("ARGOS_AGENT_TOKEN", "")
AGENT_ROUTES = {("GET", "/mission"), ("POST", "/telemetry"), ("POST", "/candidates")}


@app.middleware("http")
async def local_operator_or_agent(request: Request, call_next):
    host = request.client.host if request.client else ""
    if host in ("127.0.0.1", "::1"):
        return await call_next(request)
    if (request.method, request.url.path) not in AGENT_ROUTES:
        return JSONResponse({"detail": "Operator access is local only"}, status_code=403)
    supplied = request.headers.get("X-ARGOS-Token", "")
    if not AGENT_TOKEN or not compare_digest(supplied.encode(), AGENT_TOKEN.encode()):
        return JSONResponse({"detail": "Invalid or missing ARGOS agent token"}, status_code=401)
    return await call_next(request)


app.mount(
    "/uploads",
    StaticFiles(directory=str(UPLOAD_DIR)),
    name="uploads"
)


class ReviewDecision(BaseModel):
    approved: bool


# Live state is intentionally in memory; run one Uvicorn worker.
class MissionCommand(BaseModel):
    running: bool


class DroneTelemetry(BaseModel):
    mission_id: str | None = None
    running: bool = False
    connected: bool = False
    altitude: FiniteFloat | None = None
    battery: int | None = Field(default=None, ge=0, le=100)
    latitude: FiniteFloat | None = Field(default=None, ge=-90, le=90)
    longitude: FiniteFloat | None = Field(default=None, ge=-180, le=180)
    error: str | None = Field(default=None, max_length=250)


state_lock = Lock()
desired = False
run_id = None
latest = DroneTelemetry()
received_at = None
segments = []
last_position_at = None
MAX_POINTS = 20000


@app.get("/mission")
def get_mission():
    with state_lock:
        return {"running": desired, "mission_id": run_id}


@app.post("/mission")
def set_mission(command: MissionCommand):
    global desired, run_id, last_position_at, latest
    with state_lock:
        if command.running and not desired:
            run_id = uuid4().hex
            segments.clear()
            last_position_at = None
        if command.running != desired:
            desired = command.running
        return {"running": desired, "mission_id": run_id}


@app.post("/telemetry")
def receive_telemetry(data: DroneTelemetry):
    global latest, received_at, last_position_at
    now = monotonic()
    with state_lock:
        # A stale agent packet must not update a newly started mission.
        if data.mission_id != run_id:
            return {"received": False}
        latest = data
        received_at = now
        if (desired and data.running and data.connected
                and data.latitude is not None and data.longitude is not None):
            point = [data.latitude, data.longitude]
            if last_position_at is None or now - last_position_at > 5:
                segments.append([])
            if not segments[-1] or segments[-1][-1] != point:
                segments[-1].append(point)
            last_position_at = now
            while sum(map(len, segments)) > MAX_POINTS:
                segments[0].pop(0)
                if not segments[0]:
                    segments.pop(0)
        else:
            last_position_at = None
    return {"received": True}


@app.get("/telemetry")
def get_telemetry():
    with state_lock:
        online = received_at is not None and monotonic() - received_at < 5
        running = bool(online and latest.running and latest.mission_id == run_id)
        connected = bool(desired and running and latest.connected)
        return {
            "agent_online": online, "desired_running": desired,
            "running": running, "connected": connected, "mission_id": run_id,
            "altitude": latest.altitude if connected else None,
            "battery": latest.battery if connected else None,
            "latitude": latest.latitude if connected else None,
            "longitude": latest.longitude if connected else None,
            "error": latest.error if online else None,
            "path": [list(segment) for segment in segments]
        }


@app.get("/")
def root():
    return {
        "message": "ARGOS Detection API is running"
    }


# =====================================
# CONFIRMED DETECTIONS
# =====================================

@app.get("/detections")
def get_detections():
    connection = get_connection()

    try:
        rows = connection.execute(
            "SELECT * FROM detections WHERE removed_at IS NULL ORDER BY id DESC"
        ).fetchall()

        return [dict(row) for row in rows]

    finally:
        connection.close()


@app.get("/detections/removed/latest")
def get_latest_removed_detection():
    """Return the most recently removed confirmation, including across restarts."""
    connection = get_connection()
    try:
        row = connection.execute(
            "SELECT id, removed_at FROM detections WHERE removed_at IS NOT NULL "
            "ORDER BY removed_at DESC, id DESC LIMIT 1"
        ).fetchone()
        return {"id": row["id"], "removed_at": row["removed_at"]} if row else {"id": None}
    finally:
        connection.close()


@app.post("/detections/{detection_id}/remove")
def remove_detection(detection_id: int):
    connection = get_connection()
    try:
        with connection:
            cursor = connection.execute(
                "UPDATE detections SET removed_at = ? WHERE id = ? AND removed_at IS NULL",
                (datetime.now(timezone.utc).isoformat(), detection_id)
            )
            if cursor.rowcount != 1:
                raise HTTPException(404, "Active detection not found")
        return {"removed": True, "id": detection_id}
    finally:
        connection.close()


@app.post("/detections/{detection_id}/restore")
def restore_detection(detection_id: int):
    connection = get_connection()
    try:
        with connection:
            cursor = connection.execute(
                "UPDATE detections SET removed_at = NULL WHERE id = ? AND removed_at IS NOT NULL",
                (detection_id,)
            )
            if cursor.rowcount != 1:
                raise HTTPException(404, "Removed detection not found")
        return {"restored": True, "id": detection_id}
    finally:
        connection.close()


# =====================================
# PENDING DETECTIONS
# =====================================

@app.get("/candidates")
def get_candidates():
    connection = get_connection()

    try:
        rows = connection.execute(
            "SELECT * FROM candidates ORDER BY id ASC"
        ).fetchall()

        return [dict(row) for row in rows]

    finally:
        connection.close()


@app.post("/candidates")
async def create_candidate(
    latitude: float | None = Form(None, ge=-90, le=90),
    longitude: float | None = Form(None, ge=-180, le=180),
    confidence: float = Form(..., ge=0, le=1),
    image: UploadFile = File(...),
    altitude: FiniteFloat | None = Form(None),
    timestamp: str | None = Form(None),
    box_x: float | None = Form(None),
    box_y: float | None = Form(None),
    box_width: float | None = Form(None),
    box_height: float | None = Form(None),
    mission_id: str | None = Form(None),
):
    if mission_id is not None:
        with state_lock:
            if not desired or mission_id != run_id:
                raise HTTPException(409, "Mission no longer active")

    if (latitude is None) != (longitude is None):
        raise HTTPException(422, "Provide both GPS coordinates or neither")

    # Ignore detections below the minimum confidence
    if confidence < MIN_CONFIDENCE:
        return {
            "queued": False,
            "reason": "Below confidence threshold"
        }

    # Validate image type
    extension = IMAGE_EXTENSIONS.get(image.content_type)

    if extension is None:
        raise HTTPException(
            415,
            "Please upload JPG, PNG or WebP"
        )

    # Optional bounding box, coordinates in percentages
    values = (box_x, box_y, box_width, box_height)

    if any(value is not None for value in values):

        if not all(value is not None for value in values):
            raise HTTPException(
                422,
                "Provide all four bounding-box values"
            )

        if (
            box_x < 0 or box_y < 0
            or box_width <= 0 or box_height <= 0
            or box_x + box_width > 100
            or box_y + box_height > 100
        ):
            raise HTTPException(
                422,
                "Bounding-box percentages must fit within image"
            )

    # Save the uploaded photo
    contents = await image.read(MAX_IMAGE_BYTES + 1)

    if len(contents) > MAX_IMAGE_BYTES:
        raise HTTPException(413, "Image exceeds 5 MB")

    if not contents:
        raise HTTPException(422, "Image is empty")

    filename = f"{uuid4().hex}{extension}"
    image_path = UPLOAD_DIR / filename
    image_path.write_bytes(contents)

    image_url = f"/uploads/{filename}"

    connection = get_connection()

    try:
        cursor = connection.execute("""
            INSERT INTO candidates (
                latitude,
                longitude,
                altitude,
                confidence,
                timestamp,
                image_url,
                box_x,
                box_y,
                box_width,
                box_height
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            latitude,
            longitude,
            altitude,
            confidence,
            timestamp or datetime.now(
                timezone.utc
            ).isoformat(),
            image_url,
            box_x,
            box_y,
            box_width,
            box_height
        ))

        if mission_id is not None:
            with state_lock:
                if not desired or mission_id != run_id:
                    raise HTTPException(409, "Mission no longer active")
                connection.commit()
        else:
            connection.commit()

        return {
            "queued": True,
            "id": cursor.lastrowid
        }

    except Exception:
        image_path.unlink(missing_ok=True)
        raise

    finally:
        connection.close()


# =====================================
# OPERATOR CONFIRMATION
# =====================================

@app.post("/candidates/{candidate_id}/decision")
def review_candidate(
    candidate_id: int,
    decision: ReviewDecision
):
    connection = get_connection()

    try:
        connection.execute("BEGIN IMMEDIATE")

        candidate = connection.execute(
            "SELECT * FROM candidates WHERE id = ?",
            (candidate_id,)
        ).fetchone()

        if candidate is None:
            raise HTTPException(
                404,
                "Candidate not found"
            )

        detection_id = None

        if decision.approved:

            # YES: save to confirmed history
            cursor = connection.execute("""
                INSERT INTO detections (
                    latitude,
                    longitude,
                    altitude,
                    confidence,
                    timestamp,
                    image_url
                )
                VALUES (?, ?, ?, ?, ?, ?)
            """, (
                candidate["latitude"],
                candidate["longitude"],
                candidate["altitude"],
                candidate["confidence"],
                candidate["timestamp"],
                candidate["image_url"]
            ))

            detection_id = cursor.lastrowid

        # Remove from pending queue after decision
        connection.execute(
            "DELETE FROM candidates WHERE id = ?",
            (candidate_id,)
        )

        connection.commit()

        result = {
            "approved": decision.approved,
            "detection_id": detection_id,
            "latitude": candidate["latitude"],
            "longitude": candidate["longitude"]
        }

        image_url = candidate["image_url"]

    finally:
        connection.close()

    # NO: delete the rejected photo
    if not decision.approved:
        (
            UPLOAD_DIR / Path(image_url).name
        ).unlink(missing_ok=True)

    return result
