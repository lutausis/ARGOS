"""ARGOS companion application for DroneAI_Deployment (YOLO26n NCNN / Picamera2).
Read-only MAVLink; no flight-control commands.
"""
import argparse
from datetime import datetime, timezone
import math
import os
import threading
import time
from pathlib import Path


class State:
    def __init__(self):
        self.lock = threading.Lock()
        self.last_message = None
        self.values = {}
        self.mission_id = None
        self.desired = False
        self.running_id = None
        self.last_command = 0.0
        self.error = None

    def command(self, data):
        with self.lock:
            self.desired = data['running'] is True
            self.mission_id = data['mission_id']
            self.last_command = time.monotonic()

    def requested(self):
        with self.lock:
            return self.mission_id if self.desired and time.monotonic() - self.last_command < 6 else None

    def reset_uart(self):
        with self.lock:
            self.last_message = None
            self.values.clear()

    def set_running(self, mission_id, error=None):
        with self.lock:
            self.running_id = mission_id
            self.error = error

    def snapshot(self, now=None):
        with self.lock:
            now = time.monotonic() if now is None else now
            connected = self.last_message is not None and 0 <= now - self.last_message < 5
            def fresh(key, limit=5):
                value, stamp = self.values.get(key, (None, float('-inf')))
                return value if 0 <= now - stamp < limit and connected else None
            gps = fresh('gps', 3)
            battery = fresh('battery_status')
            if battery is None:
                battery = fresh('sys_status')
            return {'connected': connected, 'altitude': fresh('altitude'),
                    'battery': battery, 'latitude': gps[0] if gps else None,
                    'longitude': gps[1] if gps else None}

    def report(self):
        with self.lock:
            mission_id = self.mission_id
            running = self.running_id is not None and self.running_id == mission_id
            error = self.error
        return {'mission_id': mission_id, 'running': running, 'error': error, **self.snapshot()}


def uart_worker(state, args):
    from pymavlink import mavutil
    accepted = {'ATTITUDE', 'ALTITUDE', 'HIGHRES_IMU', 'HEARTBEAT',
                'LOCAL_POSITION_NED', 'GPS_RAW_INT', 'BATTERY_STATUS', 'SYS_STATUS'}
    while True:
        drone = None
        try:
            drone = mavutil.mavlink_connection(args.port, baud=args.baud, dialect='common')
            state.reset_uart()
            print('Listening for MAVLink:', args.port, flush=True)
            while True:
                msg = drone.recv_match(blocking=True, timeout=1)
                if msg is None or msg.get_type() not in accepted:
                    continue
                if msg.get_srcComponent() != 1:  # PX4 autopilot component
                    continue
                kind = msg.get_type()
                now = time.monotonic()
                with state.lock:
                    state.last_message = now
                    if kind == 'ALTITUDE':
                        value = msg.altitude_local
                        state.values['altitude'] = (round(value, 2) if math.isfinite(value) else None, now)
                    elif kind == 'GPS_RAW_INT':
                        lat, lon = msg.lat / 1e7, msg.lon / 1e7
                        gps = (lat, lon) if msg.fix_type >= 3 and -90 <= lat <= 90 and -180 <= lon <= 180 else None
                        state.values['gps'] = (gps, now)
                    elif kind == 'BATTERY_STATUS' and msg.id == 0:
                        value = msg.battery_remaining
                        state.values['battery_status'] = (value if 0 <= value <= 100 else None, now)
                    elif kind == 'SYS_STATUS':
                        value = msg.battery_remaining
                        state.values['sys_status'] = (value if 0 <= value <= 100 else None, now)
        except Exception as exc:
            print('UART unavailable:', exc, flush=True)
            state.reset_uart()
        finally:
            if drone is not None:
                drone.close()
        time.sleep(2)


class Camera:
    def __init__(self, source, width, height):
        self.camera = None
        self.picamera = None
        try:
            if source == 'picamera2':
                from picamera2 import Picamera2
                self.picamera = Picamera2()
                config = self.picamera.create_video_configuration(
                    main={'size': (width, height), 'format': 'RGB888'},
                    buffer_count=2
                )
                self.picamera.configure(config)
                self.picamera.start()
                time.sleep(2)  # Match the tested camera warm-up.
            else:
                import cv2
                self.camera = cv2.VideoCapture(int(source) if source.isdecimal() else source)
                self.camera.set(cv2.CAP_PROP_FRAME_WIDTH, width)
                self.camera.set(cv2.CAP_PROP_FRAME_HEIGHT, height)
                if not self.camera.isOpened():
                    raise RuntimeError(f'Could not open camera: {source}')
        except Exception:
            self.close()
            raise

    def read(self):
        if self.picamera is not None:
            # Picamera2 RGB888 arrays use BGR byte order for OpenCV.
            return True, self.picamera.capture_array()
        return self.camera.read()

    def close(self):
        if self.picamera is not None:
            try:
                self.picamera.stop()
            finally:
                self.picamera.close()
        if self.camera is not None:
            self.camera.release()


def vision_worker(state, args):
    import requests
    model = None
    session = requests.Session()
    session.headers["X-ARGOS-Token"] = args.token
    while True:
        mission = state.requested()
        if not mission:
            state.set_running(None)
            time.sleep(.2)
            continue
        camera = None
        try:
            if args.telemetry_only:
                state.set_running(mission)
                while state.requested() == mission:
                    time.sleep(.2)
                continue
            import cv2
            from ultralytics import YOLO
            if model is None:
                if not Path(args.model).exists():
                    raise FileNotFoundError(f'Model not found: {args.model}')
                model_path = Path(args.model)
                if model_path.is_dir():
                    for name in ('model.ncnn.param', 'model.ncnn.bin', 'metadata.yaml'):
                        if not (model_path / name).is_file():
                            raise FileNotFoundError(f'Missing NCNN model file: {model_path / name}')
                model = YOLO(str(model_path), task='detect')
            if state.requested() != mission:
                continue
            camera = Camera(args.camera, args.width, args.height)
            if state.requested() != mission:
                continue
            state.set_running(mission)
            print('Mission active:', mission, flush=True)
            last_attempt = float('-inf')
            while state.requested() == mission:
                ok, frame = camera.read()
                if not ok or frame is None:
                    raise RuntimeError('Camera frame unavailable')
                # Freeze telemetry immediately after frame read, BEFORE inference.
                timestamp = datetime.now(timezone.utc).isoformat()
                snapshot = state.snapshot()
                result = model.predict(source=frame, conf=args.confidence, imgsz=args.imgsz,
                                       device='cpu', verbose=False)[0]
                if state.requested() != mission or time.monotonic() - last_attempt < args.cooldown:
                    continue
                boxes = result.boxes
                if boxes is None or len(boxes) == 0:
                    continue
                persons = []
                for box in boxes:
                    cls = int(box.cls.item())
                    if str(result.names[cls]).lower() == 'person':
                        persons.append(box)
                if not persons:
                    continue
                best = max(persons, key=lambda box: float(box.conf.item()))
                x1, y1, x2, y2 = best.xyxy[0].tolist()
                h, w = frame.shape[:2]
                x1, x2 = max(0, min(w, x1)), max(0, min(w, x2))
                y1, y2 = max(0, min(h, y1)), max(0, min(h, y2))
                if x2 <= x1 or y2 <= y1:
                    continue
                ok, jpg = cv2.imencode('.jpg', frame, [cv2.IMWRITE_JPEG_QUALITY, 85])
                if not ok or state.requested() != mission:
                    continue
                form = {'confidence': str(float(best.conf.item())), 'timestamp': timestamp,
                        'box_x': str(100*x1/w), 'box_y': str(100*y1/h),
                        'box_width': str(min(100-100*x1/w, 100*(x2-x1)/w)),
                        'box_height': str(min(100-100*y1/h, 100*(y2-y1)/h)),
                        'mission_id': mission}
                for key in ('altitude', 'latitude', 'longitude'):
                    if snapshot[key] is not None:
                        form[key] = str(snapshot[key])
                last_attempt = time.monotonic()
                try:
                    response = session.post(args.server + '/candidates', data=form,
                        files={'image': ('capture.jpg', jpg.tobytes(), 'image/jpeg')}, timeout=(2, 4))
                    response.raise_for_status()
                    print('Candidate:', response.json(), 'GPS:', snapshot['latitude'], snapshot['longitude'], flush=True)
                except requests.RequestException as exc:
                    print('Photo upload failed:', exc, flush=True)
                    # No blind retry: an ambiguous timeout could duplicate a candidate.
        except Exception as exc:
            state.set_running(None, str(exc)[:240])
            print('Vision error:', exc, flush=True)
            time.sleep(3)
        finally:
            if camera is not None:
                try:
                    camera.close()
                except Exception as exc:
                    print('Camera close error:', exc, flush=True)
            with state.lock:
                state.running_id = None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--server', required=True, help='http://LAPTOP_IP:8000')
    parser.add_argument('--token', default=os.environ.get('ARGOS_AGENT_TOKEN', ''), help='Shared agent token (prefer environment variable)')
    parser.add_argument('--model', default=str(Path(__file__).resolve().parent / 'models' / 'best_ncnn_model'),
                        help='Path to the trained NCNN model directory')
    parser.add_argument('--camera', default='picamera2', help='OpenCV index/path, or picamera2')
    parser.add_argument('--port', default='/dev/ttyAMA0')
    parser.add_argument('--baud', type=int, default=115200)
    parser.add_argument('--width', type=int, default=1280)
    parser.add_argument('--height', type=int, default=720)
    parser.add_argument('--imgsz', type=int, default=640)
    parser.add_argument('--confidence', type=float, default=.20)
    parser.add_argument('--cooldown', type=float, default=3.0)
    parser.add_argument('--telemetry-only', action='store_true', help='Diagnostic mode: do not open camera/model')
    args = parser.parse_args()
    args.server = args.server.rstrip('/')
    if not .2 <= args.confidence <= 1 or args.cooldown < 1:
        parser.error('confidence must be 0.2–1 and cooldown must be at least one second')
    import requests
    from pymavlink import mavutil  # fail early if environment missing
    state = State()
    threading.Thread(target=uart_worker, args=(state, args), daemon=True).start()
    threading.Thread(target=vision_worker, args=(state, args), daemon=True).start()
    session = requests.Session()
    session.headers["X-ARGOS-Token"] = args.token
    print('ARGOS ready; use START MISSION on the website.', flush=True)
    try:
        while True:
            try:
                response = session.get(args.server + '/mission', timeout=(2, 2))
                response.raise_for_status()
                state.command(response.json())
                report = state.report()
                response = session.post(args.server + '/telemetry', json=report, timeout=(2, 2))
                response.raise_for_status()
            except (requests.RequestException, ValueError, KeyError) as exc:
                print('Server unavailable:', exc, flush=True)
            time.sleep(1)
    except KeyboardInterrupt:
        print('ARGOS stopping.', flush=True)
        with state.lock:
            state.desired = False
            state.last_command = 0
        # Allow vision loop to close its camera before exiting.
        time.sleep(.5)


if __name__ == '__main__':
    main()
