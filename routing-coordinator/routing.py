"""Routing logic: the road graph with its cost model, and the RoutingService that
orchestrates Dijkstra + Redis locks + commands to the carrefours."""
from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import dataclass, field
from math import asin, cos, radians, sin, sqrt
from pathlib import Path
from typing import Awaitable, Callable, Dict, Iterable, List, Optional, Set, Tuple

import config
from dijkstra import NoPathError, dijkstra
from models import (CarrefourAction, CarrefourCommand, CarrefourStatus, GPSMessage,
                    Priority, RouteRequest, RouteResponse, TrafficUpdate)
from priority_manager import LockResult, PriorityManager

logger = logging.getLogger("routing")

EN_ROUTE, WAITING = "EN_ROUTE", "WAITING"


class UnknownNode(ValueError):
    """Origin or destination is not a known carrefour."""


class RouteBlocked(Exception):
    """Every route is currently blocked by locks held by higher/equal priority ambulances."""

    def __init__(self, segments: List[str], retry_after_s: int):
        super().__init__(f"route blocked by locked segments: {segments}")
        self.segments = segments
        self.retry_after_s = retry_after_s


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = radians(lat1), radians(lat2)
    dphi, dlmb = p2 - p1, radians(lon2 - lon1)
    a = sin(dphi / 2) ** 2 + cos(p1) * cos(p2) * sin(dlmb / 2) ** 2
    return 2 * 6371.0088 * asin(sqrt(a))


# ============================================================================ graph
@dataclass
class RouteResult:
    nodes: List[str]
    segments: List[str]
    cost: float
    eta_s: float
    distance_km: float
    node_etas: List[float]               # seconds from origin to each node of the path
    avoided_segments: List[str] = field(default_factory=list)
    warnings: List[str] = field(default_factory=list)


class RoadGraph:
    """The 15 carrefours (nodes) and their road segments (edges, bidirectional)."""

    def __init__(self, data: dict):
        self.nodes: Dict[str, dict] = {n["id"]: n for n in data["intersections"]}
        self.segments: Dict[str, dict] = {}
        for seg in data["segments"]:
            a, b = seg["from"], seg["to"]
            if a not in self.nodes or b not in self.nodes:
                raise ValueError(f"segment {seg['id']} references an unknown carrefour")
            length = seg.get("length_km") or haversine_km(
                self.nodes[a]["lat"], self.nodes[a]["lon"],
                self.nodes[b]["lat"], self.nodes[b]["lon"]) * config.ROAD_DETOUR_FACTOR
            self.segments[seg["id"]] = {**seg, "length_km": round(length, 3), "bhns": bool(seg.get("bhns"))}
        self.congestion: Dict[str, float] = {sid: 0.0 for sid in self.segments}
        self.down_nodes: Set[str] = set()

    @classmethod
    def from_file(cls, path: Path) -> "RoadGraph":
        with open(path, encoding="utf-8") as fh:
            return cls(json.load(fh))

    # ----------------------------------------------------------------- cost model
    def requires_lock(self, segment_id: str) -> bool:
        return self.segments[segment_id]["bhns"]

    def base_time_s(self, segment_id: str) -> float:
        seg = self.segments[segment_id]
        speed = config.BHNS_SPEED_KMH if seg["bhns"] else config.AVG_SPEED_KMH
        return seg["length_km"] / speed * 3600

    def cost(self, segment_id: str) -> float:
        """Travel time in seconds, inflated by congestion: base * (1 + W * congestion)."""
        return self.base_time_s(segment_id) * (1 + config.CONGESTION_WEIGHT * self.congestion[segment_id])

    def congested_segments(self) -> Set[str]:
        return {s for s, c in self.congestion.items() if c >= config.CONGESTION_BLOCK_THRESHOLD}

    # ------------------------------------------------------------------ mutations
    def set_congestion(self, segment_id: str, value: float) -> float:
        previous = self.congestion[segment_id]
        self.congestion[segment_id] = value
        return previous

    def mark_down(self, node_id: str) -> bool:
        changed = node_id not in self.down_nodes
        self.down_nodes.add(node_id)
        return changed

    def mark_up(self, node_id: str) -> bool:
        changed = node_id in self.down_nodes
        self.down_nodes.discard(node_id)
        return changed

    # --------------------------------------------------------------------- lookup
    def nearest_node(self, lat: float, lon: float) -> Tuple[str, float]:
        """Closest carrefour to a GPS point -> (node_id, distance_km)."""
        return min(
            ((nid, haversine_km(lat, lon, n["lat"], n["lon"])) for nid, n in self.nodes.items()),
            key=lambda item: item[1],
        )

    def _adjacency(self, blocked_edges: Set[str]) -> Dict[str, List[Tuple[str, str, float]]]:
        adjacency: Dict[str, List[Tuple[str, str, float]]] = {nid: [] for nid in self.nodes}
        for sid, seg in self.segments.items():
            if sid in blocked_edges:
                continue
            cost = self.cost(sid)
            adjacency[seg["from"]].append((seg["to"], sid, cost))
            adjacency[seg["to"]].append((seg["from"], sid, cost))
        return adjacency

    # -------------------------------------------------------------------- routing
    def find_route(self, origin: str, destination: str,
                   extra_blocked_edges: Iterable[str] = ()) -> RouteResult:
        """Cheapest route with Dijkstra. Strictest search first, then relax:
        1. avoid congested segments AND failed carrefours
        2. allow congested segments
        3. allow failed carrefours (an ambulance must never be left without a route)
        `extra_blocked_edges` (segments locked by other ambulances) are always respected."""
        extra = set(extra_blocked_edges)
        congested = self.congested_segments()
        attempts = [
            (congested | extra, set(self.down_nodes), sorted(congested)),
            (extra, set(self.down_nodes), []),
            (extra, set(), []),
        ]
        last_error: Optional[NoPathError] = None
        for blocked_edges, blocked_nodes, avoided in attempts:
            try:
                nodes, segs, cost = dijkstra(self._adjacency(blocked_edges), origin, destination, blocked_nodes)
            except NoPathError as exc:
                last_error = exc
                continue
            return self._build_result(nodes, segs, cost, avoided)
        raise last_error or NoPathError(f"no path from {origin} to {destination}")

    def _build_result(self, nodes: List[str], segs: List[str], cost: float,
                      avoided: List[str]) -> RouteResult:
        elapsed, node_etas = 0.0, [0.0]
        for sid in segs:
            elapsed += self.base_time_s(sid) * (1 + self.congestion[sid])
            node_etas.append(round(elapsed, 1))
        warnings = []
        crossed = sorted(set(segs) & self.congested_segments())
        if crossed:
            warnings.append(f"No congestion-free route: crossing congested segments {crossed}.")
        failed = [n for n in nodes[1:-1] if n in self.down_nodes]
        if failed:
            warnings.append(f"No alternative: route crosses failed carrefours {failed} (lights not controllable).")
        return RouteResult(
            nodes=nodes, segments=segs, cost=round(cost, 1), eta_s=round(elapsed, 1),
            distance_km=round(sum(self.segments[s]["length_km"] for s in segs), 2),
            node_etas=node_etas, avoided_segments=avoided if not crossed else [], warnings=warnings,
        )

    def snapshot(self) -> dict:
        return {
            "intersections": [{**n, "status": "DOWN" if nid in self.down_nodes else "OK"}
                              for nid, n in self.nodes.items()],
            "segments": [{**s, "congestion": self.congestion[sid]} for sid, s in self.segments.items()],
        }


# ========================================================================== service
@dataclass
class ActiveRoute:
    ambulance_id: str
    priority: Priority
    destination_id: str
    path: List[str]
    segments: List[str]
    node_etas: List[float]
    locked: Set[str] = field(default_factory=set)
    current_index: int = 0
    status: str = EN_ROUTE
    degraded: bool = False

    def summary(self) -> dict:
        return {
            "ambulance_id": self.ambulance_id, "priority": self.priority.value,
            "status": self.status, "destination_id": self.destination_id,
            "current_carrefour": self.path[self.current_index], "path": self.path,
            "remaining_path": self.path[self.current_index:],
            "locked_segments": sorted(self.locked), "degraded": self.degraded,
        }


@dataclass
class _Plan:
    result: RouteResult
    lock: LockResult


Publisher = Callable[[CarrefourCommand], Awaitable[bool]]


class RoutingService:
    def __init__(self, graph: RoadGraph, priorities: PriorityManager, publish: Publisher):
        self.graph = graph
        self.priorities = priorities
        self._publish = publish
        self.routes: Dict[str, ActiveRoute] = {}
        self.positions: Dict[str, dict] = {}
        self.last_seen: Dict[str, float] = {}      # carrefour heartbeat (monotonic clock)
        self._lock = asyncio.Lock()                # serialises state changes

    # =========================================================== public entry points
    async def plan_route(self, req: RouteRequest) -> RouteResponse:
        async with self._lock:
            if req.origin_id is not None:
                origin = req.origin_id
            else:
                origin, _ = self.graph.nearest_node(req.origin.lat, req.origin.lon)
            for node in (origin, req.destination_id):
                if node not in self.graph.nodes:
                    raise UnknownNode(f"unknown carrefour: {node}")
            previous = self.routes.get(req.ambulance_id)
            plan = await self._plan(req.ambulance_id, req.priority, origin, req.destination_id)
            route, sent, skipped = await self._activate(
                req.ambulance_id, req.priority, req.destination_id, plan, previous)
            warnings = list(plan.result.warnings)
            if plan.lock.degraded:
                warnings.append("Redis unavailable: route computed WITHOUT segment locks (degraded mode).")
            if skipped:
                warnings.append(f"{skipped} command(s) not delivered (carrefour DOWN or RabbitMQ unavailable).")
            return RouteResponse(
                ambulance_id=req.ambulance_id, priority=req.priority, path=route.path,
                segments=route.segments, distance_km=plan.result.distance_km, cost=plan.result.cost,
                eta_s=plan.result.eta_s, locked_segments=sorted(route.locked),
                preempted_ambulances=sorted(set(plan.lock.preempted.values())),
                avoided_segments=plan.result.avoided_segments, commands_sent=sent,
                degraded=plan.lock.degraded, warnings=warnings,
            )

    async def on_gps(self, msg: GPSMessage) -> None:
        async with self._lock:
            node, dist = self.graph.nearest_node(msg.lat, msg.lon)
            at_node = dist <= config.OFF_ROUTE_RADIUS_KM
            self.positions[msg.ambulance_id] = {
                "ambulance_id": msg.ambulance_id, "priority": msg.priority.value,
                "lat": msg.lat, "lon": msg.lon, "nearest_carrefour": node,
                "distance_km": round(dist, 3), "at_carrefour": at_node,
            }
            route = self.routes.get(msg.ambulance_id)
            if route is None:
                return
            if route.status == WAITING:
                await self._reroute(route, "retry after waiting", node if at_node else None)
                return
            if at_node:
                if node in route.path:
                    idx = route.path.index(node)
                    if idx > route.current_index:
                        await self._advance(route, idx)
                    if route.current_index == len(route.path) - 1:
                        await self._finish(route, "destination reached")
                        return
                else:
                    await self._reroute(route, f"off route at {node}", node)
                    return
            await self._refresh_locks(route)

    async def on_traffic(self, update: TrafficUpdate) -> None:
        async with self._lock:
            if update.segment_id not in self.graph.segments:
                logger.warning("traffic update for unknown segment %s ignored", update.segment_id)
                return
            previous = self.graph.set_congestion(update.segment_id, update.congestion)
            threshold = config.CONGESTION_BLOCK_THRESHOLD
            if previous < threshold <= update.congestion:
                for route in list(self.routes.values()):
                    if update.segment_id in route.segments[route.current_index:]:
                        await self._reroute(route, f"congestion on {update.segment_id}")

    async def on_carrefour_status(self, status: CarrefourStatus) -> None:
        async with self._lock:
            if status.carrefour_id not in self.graph.nodes:
                logger.warning("status from unknown carrefour %s ignored", status.carrefour_id)
                return
            self.last_seen[status.carrefour_id] = time.monotonic()
            if status.status == "DOWN":
                await self._mark_down(status.carrefour_id, "reported DOWN")
            elif self.graph.mark_up(status.carrefour_id):
                logger.info("carrefour %s is back UP", status.carrefour_id)

    async def set_carrefour_down(self, carrefour_id: str) -> None:
        """Manual failure injection (demo / tests)."""
        async with self._lock:
            if carrefour_id not in self.graph.nodes:
                raise UnknownNode(f"unknown carrefour: {carrefour_id}")
            await self._mark_down(carrefour_id, "manually set DOWN")

    async def set_carrefour_up(self, carrefour_id: str) -> None:
        async with self._lock:
            if carrefour_id not in self.graph.nodes:
                raise UnknownNode(f"unknown carrefour: {carrefour_id}")
            self.last_seen[carrefour_id] = time.monotonic()
            self.graph.mark_up(carrefour_id)

    async def cancel_route(self, ambulance_id: str) -> bool:
        async with self._lock:
            route = self.routes.get(ambulance_id)
            if route is None:
                return False
            await self._finish(route, "cancelled")
            return True

    async def housekeeping(self) -> None:
        """Called every few seconds: carrefour heartbeat watchdog + retry of waiting routes."""
        async with self._lock:
            now = time.monotonic()
            for cid, seen in list(self.last_seen.items()):
                if cid not in self.graph.down_nodes and now - seen > config.HEARTBEAT_TIMEOUT_S:
                    await self._mark_down(cid, "heartbeat timeout")
            for route in [r for r in self.routes.values() if r.status == WAITING]:
                await self._reroute(route, "retry after waiting")

    def list_ambulances(self) -> List[dict]:
        ids = sorted(set(self.routes) | set(self.positions))
        return [self.get_ambulance(i) for i in ids]

    def get_ambulance(self, ambulance_id: str) -> Optional[dict]:
        route, position = self.routes.get(ambulance_id), self.positions.get(ambulance_id)
        if route is None and position is None:
            return None
        return {"ambulance_id": ambulance_id, "position": position,
                "route": route.summary() if route else None}

    # ============================================================== internal helpers
    async def _plan(self, ambulance_id: str, priority: Priority, origin: str, destination: str) -> _Plan:
        """Dijkstra + lock reservation. If a BHNS segment is refused, block it and recompute."""
        blocked: Set[str] = set()
        for _ in range(config.MAX_PLAN_ATTEMPTS):
            try:
                result = self.graph.find_route(origin, destination, blocked)
            except NoPathError:
                if blocked:
                    raise RouteBlocked(sorted(blocked), config.LOCK_TTL_S)
                raise
            to_lock = [s for s in result.segments if self.graph.requires_lock(s)]
            lock = await self.priorities.reserve(ambulance_id, priority, to_lock)
            if not lock.denied:
                return _Plan(result, lock)
            blocked |= set(lock.denied)
        raise RouteBlocked(sorted(blocked), config.LOCK_TTL_S)

    async def _activate(self, ambulance_id: str, priority: Priority, destination: str,
                        plan: _Plan, previous: Optional[ActiveRoute]) -> Tuple[ActiveRoute, int, int]:
        result, lock = plan.result, plan.lock
        route = ActiveRoute(
            ambulance_id=ambulance_id, priority=priority, destination_id=destination,
            path=result.nodes, segments=result.segments, node_etas=result.node_etas,
            locked=set(lock.granted), degraded=lock.degraded,
        )
        self.routes[ambulance_id] = route
        if previous is not None:   # free the old locks we do not need anymore
            await self.priorities.release(ambulance_id, previous.locked - route.locked)
        sent, skipped = await self._send_commands(route, previous)
        for victim_id in sorted(set(lock.preempted.values())):
            lost = {seg for seg, holder in lock.preempted.items() if holder == victim_id}
            await self._handle_preempted(victim_id, lost, by=ambulance_id)
        return route, sent, skipped

    async def _handle_preempted(self, victim_id: str, lost: Set[str], by: str) -> None:
        victim = self.routes.get(victim_id)
        if victim is None:
            return
        victim.locked -= lost
        logger.warning("ambulance %s lost segments %s to higher priority %s: rerouting",
                       victim_id, sorted(lost), by)
        await self._reroute(victim, f"segments {sorted(lost)} preempted by {by}")

    async def _reroute(self, route: ActiveRoute, reason: str, origin: Optional[str] = None) -> bool:
        origin = origin or route.path[route.current_index]
        logger.info("rerouting %s from %s (%s)", route.ambulance_id, origin, reason)
        try:
            plan = await self._plan(route.ambulance_id, route.priority, origin, route.destination_id)
        except (NoPathError, RouteBlocked) as exc:
            route.status = WAITING
            logger.warning("ambulance %s waiting, no route available: %s", route.ambulance_id, exc)
            return False
        await self._activate(route.ambulance_id, route.priority, route.destination_id, plan, route)
        return True

    async def _send_commands(self, route: ActiveRoute, previous: Optional[ActiveRoute]) -> Tuple[int, int]:
        """GREEN_PRIORITY to every carrefour still ahead (with its ETA), RESET to the ones
        the ambulance no longer crosses after a reroute."""
        ahead = route.path[route.current_index:]
        etas = route.node_etas[route.current_index:]
        base = etas[0] if etas else 0.0
        sent = skipped = 0
        for node, eta in zip(ahead, etas):
            if node in self.graph.down_nodes:
                skipped += 1
                continue
            cmd = CarrefourCommand(
                carrefour_id=node, action=CarrefourAction.GREEN_PRIORITY,
                ambulance_id=route.ambulance_id, priority=route.priority,
                eta_s=round(eta - base, 1), duration_s=config.COMMAND_DURATION_S)
            if await self._publish(cmd):
                sent += 1
            else:
                skipped += 1
        if previous is not None:
            for node in sorted(set(previous.path[previous.current_index:]) - set(ahead)):
                if node not in self.graph.down_nodes:
                    await self._publish(CarrefourCommand(
                        carrefour_id=node, action=CarrefourAction.RESET,
                        ambulance_id=route.ambulance_id, priority=route.priority, duration_s=0))
        return sent, skipped

    async def _advance(self, route: ActiveRoute, new_index: int) -> None:
        """Ambulance reached a further carrefour: release the BHNS locks it has left behind."""
        passed = {s for s in route.segments[route.current_index:new_index] if s in route.locked}
        await self.priorities.release(route.ambulance_id, passed)
        route.locked -= passed
        route.current_index = new_index

    async def _refresh_locks(self, route: ActiveRoute) -> None:
        """Keep locks alive while the ambulance progresses; recover from expired locks."""
        if not route.locked:
            return
        lost = await self.priorities.refresh(route.ambulance_id, route.locked)
        if not lost:
            return
        logger.warning("locks lost for %s on %s (expired or taken): re-acquiring", route.ambulance_id, lost)
        route.locked -= set(lost)
        lock = await self.priorities.reserve(route.ambulance_id, route.priority, lost)
        if lock.denied:
            await self._reroute(route, f"lock lost on {sorted(lost)}")
            return
        route.locked |= set(lock.granted)
        for victim_id in sorted(set(lock.preempted.values())):
            gone = {seg for seg, holder in lock.preempted.items() if holder == victim_id}
            await self._handle_preempted(victim_id, gone, by=route.ambulance_id)

    async def _finish(self, route: ActiveRoute, reason: str) -> None:
        await self.priorities.release(route.ambulance_id, route.locked)
        self.routes.pop(route.ambulance_id, None)
        logger.info("route of %s closed (%s)", route.ambulance_id, reason)

    async def _mark_down(self, carrefour_id: str, reason: str) -> None:
        if not self.graph.mark_down(carrefour_id):
            return
        logger.error("carrefour %s DOWN (%s): rerouting affected ambulances", carrefour_id, reason)
        for route in list(self.routes.values()):
            if carrefour_id in route.path[route.current_index + 1:]:
                await self._reroute(route, f"carrefour {carrefour_id} down")
