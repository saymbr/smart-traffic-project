"""
Tests d'intégration, adaptateurs équipe (Étudiants 1 & 2) et latence SLA (Étudiant 3).

Couvre :
  - Consommateur asynchrone `corridor.commands` -> mise à jour FSM, Redis Mutex et /events
  - Conversion topologique `agadir_topology.py` (15 intersections, 28 segments bidirectionnels)
  - Adaptateur `team_integration.py` : traduction IoT (`iot.gps`, `iot.traffic` SOUK001,
    `corridor.commands` BHNS001-004) et commandes coordinateur (`carrefour.command.*` GREEN_PRIORITY/RESET)
  - Construction d'URLs Redis/RabbitMQ depuis les variables `.env` de l'équipe
  - Mesure de latence REST et cycle de panne/récupération (SLA < 500 ms)
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Awaitable, List, Tuple

import httpx
import pytest

JUNCTION_DIR = Path(__file__).resolve().parents[1] / "junction-service"
if str(JUNCTION_DIR) not in sys.path:
    sys.path.insert(0, str(JUNCTION_DIR))

import agadir_topology
import junction_manager as jm
import main as api_main
from team_integration import TeamIntegration

API_HEADERS = {"X-API-Key": "AGADIR-SAMU-2026"}


def _run_async(coro: Awaitable[Any]) -> Any:
    if sys.platform == "win32" and hasattr(asyncio, "ProactorEventLoop"):

        class _DummyCsock:
            def fileno(self) -> int:
                return -1

        class _NoSelfPipeProactorLoop(asyncio.ProactorEventLoop):
            def _make_self_pipe(self) -> None:
                self._ssock = None
                self._csock = _DummyCsock()

            def _loop_self_reading(self, f: Any = None) -> None:
                return

            def _close_self_pipe(self) -> None:
                self._self_reading_future = None
                self._ssock = None
                self._csock = None

        loop = _NoSelfPipeProactorLoop()
    else:
        loop = asyncio.new_event_loop()

    try:
        asyncio.set_event_loop(loop)
        return loop.run_until_complete(coro)
    finally:
        try:
            pending = asyncio.all_tasks(loop)
            for task in pending:
                task.cancel()
            if pending:
                loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
        finally:
            asyncio.set_event_loop(None)
            loop.close()


def test_rabbitmq_corridor_commands_consumer_end_to_end(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEAM_INTEGRATION", raising=False)

    async def _exercise() -> None:
        mgr = jm.JunctionManager(backend_mode="standalone")
        api_main.manager = mgr
        try:
            async with api_main.lifespan(api_main.app):
                # Simule un corridor 2 sauts publié par le Routing Coordinator sur RabbitMQ
                await mgr.broker.publish(
                    jm.CORRIDOR_COMMANDS_QUEUE,
                    {"node_id": "N09_AV_DES_FAR", "command": "FLUSHING", "ambulance_id": "SAMU-1", "priority": 1},
                )
                await mgr.broker.publish(
                    jm.CORRIDOR_COMMANDS_QUEUE,
                    {"node_id": "N07_AV_HASSAN_II", "command": "GREEN_WAVE", "ambulance_id": "SAMU-1", "priority": 1},
                )
                await mgr.broker.publish(
                    jm.CORRIDOR_COMMANDS_QUEUE,
                    {"node_id": "N12_RP_ABDERRAHIM_BOUABID", "command": "GREEN_WAVE", "ambulance_id": "SAMU-1", "priority": 1},
                )
                await asyncio.sleep(0.1)

                transport = httpx.ASGITransport(app=api_main.app)
                async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                    n09 = (await client.get("/nodes/N09_AV_DES_FAR")).json()
                    n07 = (await client.get("/nodes/N07_AV_HASSAN_II")).json()
                    n12 = (await client.get("/nodes/N12_RP_ABDERRAHIM_BOUABID")).json()

                    assert n09["light_state"] == "FLUSHING" and n09["lock_owner"] == "SAMU-1"
                    assert n07["light_state"] == "GREEN_WAVE" and n07["spat_phase"] == "PREEMPT_GREEN"
                    assert n12["light_state"] == "PASSIVE_RADAR" and n12["agent_alert"] is True

                    # Vérifie que node_state:{id} est bien synchronisé dans le magasin d'état
                    raw_state = await mgr.state_store.get("node_state:N07_AV_HASSAN_II")
                    assert raw_state is not None
                    assert json.loads(raw_state)["light_state"] == "GREEN_WAVE"

                    # Vérifie que les événements correspondants remontent dans GET /events
                    events = (await client.get("/events?limit=20")).json()["events"]
                    ev_types = {e["type"] for e in events}
                    assert {"FLUSHING", "GREEN_WAVE", "AGENT_ALERT"}.issubset(ev_types)
        finally:
            api_main.manager = None

    _run_async(_exercise())


def test_agadir_topology_coordinator_graph_alignment() -> None:
    raw = json.loads((JUNCTION_DIR / "agadir_network.json").read_text(encoding="utf-8"))
    graph = agadir_topology.coordinator_graph(raw)

    assert len(graph["intersections"]) == 15
    assert len(graph["segments"]) == 28

    node_ids = {n["id"] for n in graph["intersections"]}
    assert node_ids == {n["id"] for n in raw["nodes"]}
    for n in graph["intersections"]:
        assert "lat" in n and "lon" in n

    for seg in graph["segments"]:
        assert seg["id"] == agadir_topology.segment_id(seg["from"], seg["to"])
        assert seg["length_km"] > 0
        assert isinstance(seg["bhns"], bool)

    # Des arêtes réciproques incohérentes doivent lever ValueError
    broken = {
        "nodes": raw["nodes"][:2],
        "edges": [
            {"from": "A", "to": "B", "distance_m": 500, "is_bhns_corridor": True},
            {"from": "B", "to": "A", "distance_m": 600, "is_bhns_corridor": True},
        ],
    }
    with pytest.raises(ValueError, match="Conflicting"):
        agadir_topology.coordinator_graph(broken)


def test_team_integration_iot_and_coordinator_messages(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEAM_INTEGRATION", raising=False)

    async def _exercise() -> None:
        mgr = jm.JunctionManager(backend_mode="standalone")
        integration = TeamIntegration(mgr, "amqp://guest:guest@localhost:5672/")
        published: List[Tuple[str, dict]] = []

        async def _fake_publish(topic: str, payload: dict) -> None:
            published.append((topic, payload))

        # 1. Traduction GPS (Étudiant 2 -> Étudiant 1)
        await integration.handle_message(
            "iot.gps",
            {"ambulance_id": "AMB001", "latitude": 30.418, "longitude": -9.576, "speed": 58, "priority": "urgence"},
            _fake_publish,
        )
        assert published[-1] == (
            "gps",
            {"ambulance_id": "AMB001", "lat": 30.418, "lon": -9.576, "speed_kmh": 58.0, "priority": "P1"},
        )

        # Coordonnée invalide rejetée proprement
        with pytest.raises(ValueError):
            await integration.handle_message(
                "iot.gps",
                {"ambulance_id": "AMB001", "latitude": 120.0, "longitude": -9.5, "speed": 50, "priority": "normale"},
                _fake_publish,
            )

        # 2. Traduction trafic SOUK001 (0-100% -> Redis + 0.0-1.0 coordinateur)
        await integration.handle_message(
            "iot.traffic",
            {"sensor_id": "SOUK001", "congestion_percentage": 78},
            _fake_publish,
        )
        assert await mgr.state_store.get("congestion:N03_SOUK_EL_HAD:N08_RP_SALAM") == "78.0"
        assert await mgr.state_store.get("congestion:N08_RP_SALAM:N03_SOUK_EL_HAD") == "78.0"
        assert published[-1][0] == "traffic"
        assert published[-1][1]["congestion"] == pytest.approx(0.78)

        # 3. Occupation bus BHNS001 (True -> TTL 12s, False -> supprimé)
        await integration.handle_message(
            "corridor.commands",
            {"segment_id": "BHNS001", "occupied": True, "bus_ids": ["BHNS-1"]},
            _fake_publish,
        )
        assert await mgr.state_store.get("bhns_busy:N05_MARINA_CORNICHE:N11_AMALWAY_CENTRE") == "1"
        await integration.handle_message(
            "corridor.commands",
            {"segment_id": "BHNS001", "occupied": False, "bus_ids": []},
            _fake_publish,
        )
        assert await mgr.state_store.get("bhns_busy:N05_MARINA_CORNICHE:N11_AMALWAY_CENTRE") is None

        # 4. Commande coordinateur GREEN_PRIORITY avec hold_s = ceil(eta_s + duration_s), puis RESET
        await integration.handle_message(
            "carrefour.command.N07_AV_HASSAN_II",
            {
                "carrefour_id": "N07_AV_HASSAN_II",
                "action": "GREEN_PRIORITY",
                "ambulance_id": "AMB001",
                "priority": "P1",
                "eta_s": 12.2,
                "duration_s": 15.0,
            },
            _fake_publish,
        )
        assert mgr.machines["N07_AV_HASSAN_II"].state.value == "GREEN_WAVE"
        ttl = await mgr.state_store.ttl("mutex:N07_AV_HASSAN_II")
        assert 25 <= ttl <= 28

        await integration.handle_message(
            "carrefour.command.N07_AV_HASSAN_II",
            {"carrefour_id": "N07_AV_HASSAN_II", "action": "RESET", "ambulance_id": "AMB001", "priority": "P1"},
            _fake_publish,
        )
        assert mgr.machines["N07_AV_HASSAN_II"].state.value == "NORMAL"

        # Routing key incohérente avec carrefour_id rejetée
        with pytest.raises(ValueError, match="does not match"):
            await integration.handle_message(
                "carrefour.command.N03_SOUK_EL_HAD",
                {"carrefour_id": "N07_AV_HASSAN_II", "action": "RESET", "ambulance_id": "AMB001", "priority": "P1"},
                _fake_publish,
            )

        # 5. Publication des statuts OK / DOWN des 15 carrefours
        published.clear()
        await mgr.failure_mgr.crash_node("N02_DAKHLA")
        await integration.publish_status(_fake_publish)
        assert len(published) == 15
        by_id = {p["carrefour_id"]: p["status"] for _, p in published}
        assert by_id["N02_DAKHLA"] == "DOWN"
        assert sum(1 for st in by_id.values() if st == "OK") == 14

    _run_async(_exercise())


def test_env_url_builders_for_team_compose(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in (
        "REDIS_URL", "REDIS_HOST", "REDIS_PORT", "REDIS_DB", "REDIS_PASSWORD",
        "RABBITMQ_URL", "RABBITMQ_USER", "RABBITMQ_PASSWORD", "RABBITMQ_HOST", "RABBITMQ_PORT",
    ):
        monkeypatch.delenv(key, raising=False)

    monkeypatch.setenv("REDIS_HOST", "redis-team")
    monkeypatch.setenv("REDIS_PORT", "6380")
    monkeypatch.setenv("RABBITMQ_USER", "integration")
    monkeypatch.setenv("RABBITMQ_PASSWORD", "p@ss/local")
    monkeypatch.setenv("RABBITMQ_HOST", "rabbitmq-team")
    monkeypatch.setenv("RABBITMQ_PORT", "5673")

    assert jm._build_redis_url() == "redis://redis-team:6380/0"
    assert jm._build_rabbitmq_url() == "amqp://integration:p%40ss%2Flocal@rabbitmq-team:5673/"

    # URL explicite prioritaire
    monkeypatch.setenv("REDIS_URL", "redis://custom:6379/2")
    assert jm._build_redis_url() == "redis://custom:6379/2"


def test_rest_and_fault_recovery_latency_sla(monkeypatch: pytest.MonkeyPatch) -> None:
    """Vérifie que la latence moyenne de lecture /nodes et du cycle panne/récupération respecte le SLA (< 500 ms)."""
    monkeypatch.delenv("TEAM_INTEGRATION", raising=False)

    async def _exercise() -> None:
        mgr = jm.JunctionManager(backend_mode="standalone")
        api_main.manager = mgr
        try:
            async with api_main.lifespan(api_main.app):
                transport = httpx.ASGITransport(app=api_main.app)
                async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                    poll_samples_ms: List[float] = []
                    for _ in range(20):
                        t0 = time.perf_counter()
                        r = await client.get("/nodes")
                        assert r.status_code == 200
                        poll_samples_ms.append((time.perf_counter() - t0) * 1000.0)

                    recovery_samples_ms: List[float] = []
                    for nid in ("N07_AV_HASSAN_II", "N09_AV_DES_FAR", "N03_SOUK_EL_HAD", "N06_RP_HAY_MOHAMMADI", "N02_DAKHLA"):
                        t0 = time.perf_counter()
                        assert (await client.post(f"/nodes/{nid}/crash", headers=API_HEADERS)).status_code == 200
                        assert (await client.post(f"/nodes/{nid}/recover", headers=API_HEADERS)).status_code == 200
                        recovery_samples_ms.append((time.perf_counter() - t0) * 1000.0)

                    avg_poll_ms = sum(poll_samples_ms) / len(poll_samples_ms)
                    avg_recovery_ms = sum(recovery_samples_ms) / len(recovery_samples_ms)
                    assert avg_poll_ms < 100.0, f"Latence /nodes trop élevée : {avg_poll_ms:.2f} ms"
                    assert avg_recovery_ms < 500.0, f"Cycle panne/reprise > SLA 500 ms : {avg_recovery_ms:.2f} ms"
        finally:
            api_main.manager = None

    _run_async(_exercise())
