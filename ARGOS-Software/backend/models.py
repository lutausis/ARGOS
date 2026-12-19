from pydantic import BaseModel


class Detection(BaseModel):
    latitude: float
    longitude: float
    altitude: float | None = None
    confidence: float
    timestamp: str