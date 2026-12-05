"""FastAPI entry point of the routing-coordinator service.

Run locally:  uvicorn main:app --reload --port 8000
Docs (Swagger): http://localhost:8000/docs
"""
import asyncio
import logging
import os
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

import config
from messaging import Messaging
from models import RouteRequest, RouteResponse, TrafficUpdate
from priority_manager import PriorityManager
from redis_manager import RedisManager, RedisUnavailable
from dijkstra import NoPathError
from routing import RoadGraph, RouteBlocked, RoutingService, UnknownNode

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"),
                    format="%(asctime)s %(levelname)-7s %(name)s: %(message)s")
logger = logging.getLogger("main")


async def _housekeeping_loop(service: RoutingService) -> None:
    while True:
        await asyncio.sleep(config.HOUSEKEEPING_INTERVAL_S)
        try:
            await service.housekeeping()
        except Exception:  # noqa: BLE001 - the loop must survive any error
            logger.exception("housekeeping failed")


@asynccontextmanager
async def lifespan(app: FastAPI):
    graph = RoadGraph.from_file(config.GRAPH_FILE)
    redis_manager = RedisManager()
    messaging = Messaging()
    service = RoutingService(graph, PriorityManager(redis_manager), messaging.publish_command)
    messaging.bind(service.on_gps, service.on_traffic, service.on_carrefour_status)
    await messaging.start()
    task = asyncio.create_task(_housekeeping_loop(service))
    app.state.service, app.state.redis, app.state.messaging = service, redis_manager, messaging
    logger.info("routing-coordinator started: %d carrefours, %d segments",
                len(graph.nodes), len(graph.segments))
    yield
    task.cancel()
    await messaging.stop()
    await redis_manager.close()


app = FastAPI(title="Routing Coordinator", version="1.0.0", lifespan=lifespan)


def _service(request: Request) -> RoutingService:
    return request.app.state.service


@app.get("/health")
async def health(request: Request):
    service = _service(request)
    redis_ok = await request.app.state.redis.ping()
    rabbit_ok = request.app.state.messaging.connected
    return {
        "status": "ok" if redis_ok and rabbit_ok else "degraded",
        "redis": "up" if redis_ok else "down",
        "rabbitmq": "up" if rabbit_ok else "down",
        "down_carrefours": sorted(service.graph.down_nodes),
        "active_routes": len(service.routes),
    }


@app.post("/route", response_model=RouteResponse)
async def compute_route(req: RouteRequest, request: Request):
    """Compute the best route, reserve the BHNS segments, and command the carrefours."""
    try:
        return await _service(request).plan_route(req)
    except UnknownNode as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except NoPathError as exc:
        raise HTTPException(status_code=404, detail=f"no route available: {exc}")
    except RouteBlocked as exc:
        return JSONResponse(
            status_code=409, headers={"Retry-After": str(exc.retry_after_s)},
            content={"detail": "all routes are blocked by locks held by ambulances of equal or higher priority",
                     "blocked_segments": exc.segments, "retry_after_s": exc.retry_after_s})


@app.get("/ambulances")
async def list_ambulances(request: Request):
    return _service(request).list_ambulances()


@app.get("/ambulances/{ambulance_id}")
async def get_ambulance(ambulance_id: str, request: Request):
    data = _service(request).get_ambulance(ambulance_id)
    if data is None:
        raise HTTPException(status_code=404, detail="unknown ambulance")
    return data


@app.delete("/ambulances/{ambulance_id}/route")
async def cancel_route(ambulance_id: str, request: Request):
    if not await _service(request).cancel_route(ambulance_id):
        raise HTTPException(status_code=404, detail="no active route for this ambulance")
    return {"status": "cancelled", "ambulance_id": ambulance_id}


@app.get("/graph")
async def get_graph(request: Request):
    """Carrefours (with status) and segments (with congestion) for the dashboard."""
    return _service(request).graph.snapshot()


@app.get("/locks")
async def get_locks(request: Request):
    try:
        return await request.app.state.redis.list_locks()
    except RedisUnavailable as exc:
        raise HTTPException(status_code=503, detail=f"Redis unavailable: {exc}")


# ------------------------------------------------- test / demo helpers (no RabbitMQ needed)
@app.post("/traffic", status_code=202)
async def post_traffic(update: TrafficUpdate, request: Request):
    await _service(request).on_traffic(update)
    return {"status": "accepted"}


@app.post("/admin/carrefours/{carrefour_id}/down")
async def carrefour_down(carrefour_id: str, request: Request):
    try:
        await _service(request).set_carrefour_down(carrefour_id)
    except UnknownNode as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return {"carrefour_id": carrefour_id, "status": "DOWN"}


@app.post("/admin/carrefours/{carrefour_id}/up")
async def carrefour_up(carrefour_id: str, request: Request):
    try:
        await _service(request).set_carrefour_up(carrefour_id)
    except UnknownNode as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return {"carrefour_id": carrefour_id, "status": "OK"}
