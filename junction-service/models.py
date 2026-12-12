"""
Modèles de données Pydantic v2 pour le microservice Junction Service (Étudiant 3).

Définit les types d'intersections d'Agadir (feux tricolores intelligents vs
ronds-points marocains non signalisés), les états de la machine à états,
les phases SPaT (Signal Phase & Timing), ainsi que les schémas REST.
"""

from __future__ import annotations

from enum import Enum
from typing import Dict, List, Optional

from pydantic import BaseModel, Field


class NodeType(str, Enum):
    SIGNALIZED_LIGHT = "SIGNALIZED_LIGHT"
    UNSIGNALIZED_ROUNDABOUT = "UNSIGNALIZED_ROUNDABOUT"


class NodeStatus(str, Enum):
    ONLINE = "ONLINE"
    CRASHED = "CRASHED"


class TrafficLightState(str, Enum):
    NORMAL = "NORMAL"
    FLUSHING = "FLUSHING"
    GREEN_WAVE = "GREEN_WAVE"
    PASSIVE_RADAR = "PASSIVE_RADAR"
    CRASHED = "CRASHED"


class SpatPhase(str, Enum):
    RED = "RED"
    GREEN = "GREEN"
    AMBER_FLUSHING = "AMBER_FLUSHING"
    PREEMPT_GREEN = "PREEMPT_GREEN"
    PASSIVE_RADAR = "PASSIVE_RADAR"
    CRASHED = "CRASHED"


class CorridorCommandRequest(BaseModel):
    """Commande envoyée par le Routing Coordinator (via RabbitMQ ou REST direct)."""

    command: str = Field(..., description="NORMAL | FLUSHING | GREEN_WAVE")
    ambulance_id: Optional[str] = Field(default="SAMU-1", max_length=32)
    priority: int = Field(default=1, ge=1, le=2)


class GpsTelemetryRequest(BaseModel):
    """Position GPS temps réel transmise au Routing Coordinator sur passage de carrefour."""

    ambulance_id: str = Field(..., min_length=1, max_length=64)
    priority: str = Field(default="P1", description="P1 | P2")
    lat: float = Field(..., ge=-90.0, le=90.0)
    lon: float = Field(..., ge=-180.0, le=180.0)
    speed_kmh: float = Field(default=60.0, ge=0.0, le=200.0)


class StateTransitionRecord(BaseModel):
    """Trace d'une transition de la machine à états (pour l'inspecteur live)."""

    timestamp: str
    from_state: str
    to_state: str
    trigger: str
    ambulance_id: Optional[str] = None
    priority: Optional[int] = None


class NodeView(BaseModel):
    id: str
    name: str
    district: str
    lat: float
    lng: float
    node_type: str
    role: str
    surge_zone: bool = False
    status: str
    light_state: str
    spat_phase: str = "RED"
    phase_remaining_s: int = 0
    spat_cycle_s: int = 24
    preempted: bool = False
    queue_vehicles: int = 0
    heartbeat_alive: bool
    heartbeat_ttl: int
    lock_owner: Optional[str] = None
    lock_priority: Optional[int] = None
    agent_alert: bool = False
    incoming_congestion: float = 0.0
    crashed_at: Optional[float] = None
    recent_transitions: List[StateTransitionRecord] = Field(default_factory=list)


class EdgeView(BaseModel):
    from_: str = Field(..., alias="from")
    to: str
    street_name: str
    distance_m: int
    base_time_s: int
    is_bhns_corridor: bool
    congestion: float = 0.0
    bhns_busy: bool = False

    model_config = {"populate_by_name": True}


class NodesResponse(BaseModel):
    nodes: List[NodeView]
    edges: List[EdgeView]
    online_count: int
    total_count: int
    crashed_count: int
    preempted_count: int
    agent_alerts_count: int
    backend_mode: str


class NodeActionResponse(BaseModel):
    node_id: str
    node_name: str
    status: str
    light_state: str
    spat_phase: str
    heartbeat_alive: bool
    message: str


class BlackoutRequest(BaseModel):
    zone: str = Field(default="center", description="center | east | south")


class BlackoutResponse(BaseModel):
    zone: str
    crashed_nodes: List[str]
    online_nodes: int
    message: str


class ResetResponse(BaseModel):
    status: str
    online_nodes: int
    total_nodes: int
    message: str


class HealthResponse(BaseModel):
    status: str
    service: str
    backend_mode: str
    redis: bool
    rabbitmq: bool
    online_nodes: int
    total_nodes: int
    crashed_nodes: int
    agent_alerts_count: int
    auth_enabled: bool = True
    uptime_s: float = 0.0
    state_summary: Dict[str, int] = Field(default_factory=dict)
