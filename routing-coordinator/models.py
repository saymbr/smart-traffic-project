"""Pydantic models shared by the REST API and the RabbitMQ messages.
These are the contracts described in ARCHITECTURE.md."""
from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum
from typing import List, Literal, Optional

from pydantic import BaseModel, Field, model_validator


def _now() -> datetime:
    return datetime.now(timezone.utc)


class Priority(str, Enum):
    P1 = "P1"  # critical emergency
    P2 = "P2"  # important emergency

    @property
    def rank(self) -> int:
        """Lower number = higher priority."""
        return 1 if self is Priority.P1 else 2


class Position(BaseModel):
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)


# --------------------------------------------------------------------------- inputs
class GPSMessage(BaseModel):
    """Published by iot-simulator on routing key `ambulance.gps`."""
    ambulance_id: str
    priority: Priority = Priority.P2
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)
    speed_kmh: Optional[float] = None
    timestamp: datetime = Field(default_factory=_now)


class TrafficUpdate(BaseModel):
    """Published by iot-simulator on routing key `traffic.update`."""
    segment_id: str
    congestion: float = Field(ge=0.0, le=1.0)  # 0 = free flow, 1 = standstill
    timestamp: datetime = Field(default_factory=_now)


class CarrefourStatus(BaseModel):
    """Published by each carrefour on `carrefour.status` (also used as heartbeat)."""
    carrefour_id: str
    status: Literal["OK", "DOWN"] = "OK"
    timestamp: datetime = Field(default_factory=_now)


# -------------------------------------------------------------------------- outputs
class CarrefourAction(str, Enum):
    GREEN_PRIORITY = "GREEN_PRIORITY"  # prepare a green light for the ambulance
    RESET = "RESET"                    # go back to the normal cycle


class CarrefourCommand(BaseModel):
    """Sent by routing-coordinator on `carrefour.command.<carrefour_id>`."""
    carrefour_id: str
    action: CarrefourAction
    ambulance_id: str
    priority: Priority
    eta_s: float = 0.0       # seconds until the ambulance reaches the carrefour
    duration_s: int = 30     # how long the green phase must be held
    timestamp: datetime = Field(default_factory=_now)


# ------------------------------------------------------------------------ REST API
class RouteRequest(BaseModel):
    ambulance_id: str
    priority: Priority = Priority.P2
    origin_id: Optional[str] = None      # e.g. "C7"
    origin: Optional[Position] = None    # or a GPS position (snapped to nearest carrefour)
    destination_id: str                  # e.g. "C15"

    @model_validator(mode="after")
    def _need_origin(self) -> "RouteRequest":
        if self.origin_id is None and self.origin is None:
            raise ValueError("provide either origin_id or origin (lat/lon)")
        return self


class RouteResponse(BaseModel):
    ambulance_id: str
    priority: Priority
    path: List[str]                       # carrefour ids, in order
    segments: List[str]                   # segment ids, in order
    distance_km: float
    cost: float                           # Dijkstra cost (seconds, congestion-weighted)
    eta_s: float
    locked_segments: List[str]            # BHNS segments reserved in Redis
    preempted_ambulances: List[str]       # P2 ambulances displaced by this P1
    avoided_segments: List[str]           # congested segments excluded from the search
    commands_sent: int
    degraded: bool = False                # True if Redis was unavailable (no locks)
    warnings: List[str] = []
