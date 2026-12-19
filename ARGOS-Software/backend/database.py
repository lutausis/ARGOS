
import sqlite3
from pathlib import Path

DATABASE = Path(__file__).resolve().parent / "drone.db"


def get_connection():
    connection = sqlite3.connect(DATABASE)
    connection.row_factory = sqlite3.Row
    return connection


def init_database():
    connection = get_connection()

    # Confirmed detections
    connection.execute("""
        CREATE TABLE IF NOT EXISTS detections (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            latitude REAL,
            longitude REAL,
            altitude REAL,
            confidence REAL NOT NULL,
            timestamp TEXT NOT NULL
        )
    """)

    # Add photo reference to existing database
    columns = {
        row["name"]
        for row in connection.execute(
            "PRAGMA table_info(detections)"
        )
    }

    if "image_url" not in columns:
        connection.execute(
            "ALTER TABLE detections ADD COLUMN image_url TEXT"
        )

    # Keep removed confirmations as recoverable records, not active detections.
    if "removed_at" not in columns:
        connection.execute(
            "ALTER TABLE detections ADD COLUMN removed_at TEXT"
        )

    # Detections waiting for operator confirmation
    connection.execute("""
        CREATE TABLE IF NOT EXISTS candidates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            latitude REAL,
            longitude REAL,
            altitude REAL,
            confidence REAL NOT NULL,
            timestamp TEXT NOT NULL,
            image_url TEXT NOT NULL,
            box_x REAL,
            box_y REAL,
            box_width REAL,
            box_height REAL
        )
    """)

    connection.commit()
    connection.close()
