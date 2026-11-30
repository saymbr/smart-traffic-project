from pydantic import BaseModel
from typing import Literal


class AmbulanceGPS(BaseModel):
    ambulance_id: str
    latitude: float
    longitude: float
    priority: Literal["normale", "urgence"]
    speed: float