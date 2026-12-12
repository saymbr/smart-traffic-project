"""
Point d'entrée FastAPI du microservice Junction Service (Port 8001 — Étudiant 3).

Expose les endpoints REST de supervision, de pilotage de la machine à états,
d'injection de pannes/blackouts, d'événements récents et de métriques Prometheus :
  - GET  /health                   (200 ok / 503 degraded)
  - GET  /nodes                    (état complet des 15 carrefours + 56 arêtes)
  - GET  /nodes/{node_id}          (détail + historique machine à états d'un carrefour)
  - GET  /events                   (flux des derniers événements RabbitMQ / système)
  - POST /nodes/{node_id}/command  (test direct NORMAL | FLUSHING | GREEN_WAVE)
  - POST /nodes/{node_id}/crash    (simule une panne + purge heartbeat Redis)
  - POST /nodes/{node_id}/recover  (restaure un carrefour + réémet heartbeat)
  - POST /chaos/blackout           (coupe un secteur de 3 contrôleurs simultanément)
  - POST /reset                    (restaure les 15 contrôleurs)
  - GET  /metrics                  (format texte Prometheus 0.0.4)
"""

from __future__ import annotations

import logging
import os
import time
from contextlib import asynccontextmanager
from typing import Any, Dict, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

from junction_manager import JunctionManager
from models import (
    BlackoutRequest,
    BlackoutResponse,
    CorridorCommandRequest,
    GpsTelemetryRequest,
    HealthResponse,
    NodeActionResponse,
    NodeView,
    NodesResponse,
    ResetResponse,
)

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s [junction-service] %(levelname)s %(message)s",
)
logger = logging.getLogger("junction-service")

DEFAULT_API_KEY = "AGADIR-SAMU-2026"


def is_auth_enabled() -> bool:
    return os.getenv("SAMU_AUTH_ENABLED", "true").lower() not in ("0", "false", "no")


async def require_operator_key(
    x_api_key: Optional[str] = Header(default=None, alias="X-API-Key"),
) -> str:
    if not is_auth_enabled():
        return "auth-disabled"
    expected = os.getenv("SAMU_API_KEY", DEFAULT_API_KEY)
    if not x_api_key or x_api_key != expected:
        raise HTTPException(
            status_code=401,
            detail="Accès refusé : en-tête X-API-Key opérateur SAMU invalide ou manquant.",
        )
    return x_api_key


manager: Optional[JunctionManager] = None


def get_manager() -> JunctionManager:
    global manager
    if manager is None:
        manager = JunctionManager()
    return manager


@asynccontextmanager
async def lifespan(_app: FastAPI):
    mgr = get_manager()
    await mgr.start()
    logger.info(
        "Junction Service démarré (mode=%s, nœuds=%d, arêtes=%d)",
        mgr.backend_mode,
        len(mgr.node_ids),
        len(mgr.raw_edges),
    )
    try:
        yield
    finally:
        await mgr.stop()


app = FastAPI(
    title="Agadir Smart SAMU — Junction Service (Étudiant 3)",
    version="3.0.0",
    description=(
        "Microservice distribué pilotant les 15 intersections d'Agadir "
        "(10 feux intelligents SPaT + 5 ronds-points non signalisés), "
        "les heartbeats Redis TTL=3s et l'injection de pannes."
    ),
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health", response_model=HealthResponse)
async def health():
    mgr = get_manager()
    redis_ok = await mgr.state_store.ping()
    rabbitmq_ok = await mgr.broker_ready()
    online = mgr.failure_mgr.get_online_count()
    total = len(mgr.node_ids)
    raw_alerts = await mgr.state_store.get("metrics:agent_alerts_count") if redis_ok else "0"
    try:
        alerts_cnt = int(raw_alerts or 0)
    except ValueError:
        alerts_cnt = mgr.agent_alerts_local

    healthy = bool(redis_ok and rabbitmq_ok)
    payload = HealthResponse(
        status="ok" if healthy else "degraded",
        service="junction-service",
        backend_mode=mgr.backend_mode,
        redis=redis_ok,
        rabbitmq=rabbitmq_ok,
        online_nodes=online,
        total_nodes=total,
        crashed_nodes=total - online,
        agent_alerts_count=alerts_cnt,
        auth_enabled=is_auth_enabled(),
        uptime_s=round(time.time() - mgr.started_at, 1),
        state_summary=mgr.get_state_counts(),
    )
    if not healthy:
        return JSONResponse(status_code=503, content=payload.model_dump())
    return payload


@app.get("/nodes", response_model=NodesResponse)
async def list_nodes() -> NodesResponse:
    return await get_manager().get_nodes_snapshot()


@app.get("/nodes/{node_id}", response_model=NodeView)
async def get_node_detail(node_id: str) -> NodeView:
    try:
        return await get_manager().get_single_node(node_id)
    except KeyError:
        raise HTTPException(status_code=404, detail=f"Carrefour inconnu : {node_id}")


@app.get("/events")
async def list_events(limit: int = Query(default=40, ge=1, le=120)) -> Dict[str, Any]:
    events = await get_manager().get_recent_events(limit=limit)
    return {"events": events, "count": len(events)}


@app.post("/nodes/{node_id}/command")
async def send_node_command(
    node_id: str,
    req: CorridorCommandRequest,
    _key: str = Depends(require_operator_key),
) -> Dict[str, Any]:
    mgr = get_manager()
    if node_id not in mgr.machines:
        raise HTTPException(status_code=404, detail=f"Carrefour inconnu : {node_id}")
    result = await mgr.handle_corridor_command(
        {
            "node_id": node_id,
            "command": req.command,
            "ambulance_id": req.ambulance_id,
            "priority": req.priority,
        }
    )
    node_view = await mgr.get_single_node(node_id)
    return {"result": result, "node": node_view.model_dump()}


@app.post("/nodes/{node_id}/crash", response_model=NodeActionResponse)
async def crash_node(
    node_id: str,
    _key: str = Depends(require_operator_key),
) -> NodeActionResponse:
    mgr = get_manager()
    try:
        machine = await mgr.failure_mgr.crash_node(node_id)
    except KeyError:
        raise HTTPException(status_code=404, detail=f"Carrefour inconnu : {node_id}")
    spat_phase, _, _ = machine.compute_spat()
    return NodeActionResponse(
        node_id=node_id,
        node_name=machine.name,
        status="crashed",
        light_state=machine.state.value,
        spat_phase=spat_phase.value,
        heartbeat_alive=False,
        message=f"Panne simulée sur {machine.name} — heartbeat Redis supprimé.",
    )


@app.post("/nodes/{node_id}/recover", response_model=NodeActionResponse)
async def recover_node(
    node_id: str,
    _key: str = Depends(require_operator_key),
) -> NodeActionResponse:
    mgr = get_manager()
    try:
        machine = await mgr.failure_mgr.recover_node(node_id)
    except KeyError:
        raise HTTPException(status_code=404, detail=f"Carrefour inconnu : {node_id}")
    spat_phase, _, _ = machine.compute_spat()
    return NodeActionResponse(
        node_id=node_id,
        node_name=machine.name,
        status="recovered",
        light_state=machine.state.value,
        spat_phase=spat_phase.value,
        heartbeat_alive=True,
        message=f"Contrôleur restauré sur {machine.name} — heartbeat Redis réactivé.",
    )


@app.post("/chaos/blackout", response_model=BlackoutResponse)
async def sector_blackout(
    req: BlackoutRequest,
    _key: str = Depends(require_operator_key),
) -> BlackoutResponse:
    mgr = get_manager()
    try:
        crashed_list = await mgr.failure_mgr.trigger_blackout(req.zone)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    online = mgr.failure_mgr.get_online_count()
    return BlackoutResponse(
        zone=req.zone.strip().lower(),
        crashed_nodes=crashed_list,
        online_nodes=online,
        message=f"Blackout secteur '{req.zone}' appliqué ({len(crashed_list)} contrôleurs coupés).",
    )


@app.post("/telemetry/gps")
async def publish_ambulance_gps(req: GpsTelemetryRequest) -> Dict[str, Any]:
    mgr = get_manager()
    try:
        published = await mgr.forward_gps_telemetry(req.model_dump())
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    return {"published": published, "ambulance_id": req.ambulance_id}


@app.post("/reset", response_model=ResetResponse)
async def reset_junctions(
    _key: str = Depends(require_operator_key),
) -> ResetResponse:
    mgr = get_manager()
    total = await mgr.reset_all()
    return ResetResponse(
        status="reset",
        online_nodes=total,
        total_nodes=total,
        message=f"Tous les {total} contrôleurs d'Agadir ont été restaurés.",
    )


@app.get("/metrics")
async def prometheus_metrics() -> Response:
    mgr = get_manager()
    redis_ok = await mgr.state_store.ping()
    rabbitmq_ok = await mgr.broker_ready()
    online = mgr.failure_mgr.get_online_count()
    total = len(mgr.node_ids)
    crashed = total - online
    counts = mgr.get_state_counts()
    green_wave = counts.get("GREEN_WAVE", 0)
    flushing = counts.get("FLUSHING", 0)

    lines = [
        "# HELP junction_online_nodes Number of online Agadir junctions",
        "# TYPE junction_online_nodes gauge",
        f"junction_online_nodes {online}",
        "# HELP junction_total_nodes Total configured Agadir junctions",
        "# TYPE junction_total_nodes gauge",
        f"junction_total_nodes {total}",
        "# HELP junction_crashed_nodes Number of crashed Agadir junctions",
        "# TYPE junction_crashed_nodes gauge",
        f"junction_crashed_nodes {crashed}",
        "# HELP junction_green_wave_nodes Active GREEN_WAVE junctions",
        "# TYPE junction_green_wave_nodes gauge",
        f"junction_green_wave_nodes {green_wave}",
        "# HELP junction_flushing_nodes Active FLUSHING junctions",
        "# TYPE junction_flushing_nodes gauge",
        f"junction_flushing_nodes {flushing}",
        "# HELP junction_redis_up Redis connectivity (1=up, 0=down)",
        "# TYPE junction_redis_up gauge",
        f"junction_redis_up {1 if redis_ok else 0}",
        "# HELP junction_rabbitmq_up RabbitMQ connectivity (1=up, 0=down)",
        "# TYPE junction_rabbitmq_up gauge",
        f"junction_rabbitmq_up {1 if rabbitmq_ok else 0}",
        "# HELP agadir_junction_commands_total Total corridor commands processed",
        "# TYPE agadir_junction_commands_total counter",
        f'agadir_junction_commands_total{{service="junction-service"}} {mgr.commands_processed_total}',
        "# HELP agadir_junction_crash_events_total Total fault injection events",
        "# TYPE agadir_junction_crash_events_total counter",
        f'agadir_junction_crash_events_total{{service="junction-service"}} {mgr.failure_mgr.crash_events_total}',
        "# HELP agadir_junction_agent_alerts_total Total roundabout agent alerts emitted",
        "# TYPE agadir_junction_agent_alerts_total counter",
        f'agadir_junction_agent_alerts_total{{service="junction-service"}} {mgr.agent_alerts_local}',
        "",
    ]
    return Response(content="\n".join(lines), media_type="text/plain; version=0.0.4; charset=utf-8")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="0.0.0.0", port=int(os.getenv("PORT", "8001")), reload=False)
