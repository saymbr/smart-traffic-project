"""
Tests de tolérance aux pannes, heartbeats Redis et récupération (Étudiant 3).

Couvre :
  - Publication périodique des heartbeats Redis (`SETEX heartbeat:{id} 3 ALIVE`) et lecture MTTL
  - Panne individuelle (`POST /nodes/{id}/crash`) : purge immédiate heartbeat + mutex, refus de commandes
  - Idempotence des compteurs de panne et récupération (`POST /nodes/{id}/recover`)
  - Blackout sectoriel (`POST /chaos/blackout` : center, east, south) et réinitialisation (`POST /reset`)
  - Détection de dégradation d'infrastructure (`GET /health` -> HTTP 503 si Redis/RabbitMQ indisponible)
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
from pathlib import Path
from typing import Any, Awaitable

import httpx
import pytest

JUNCTION_DIR = Path(__file__).resolve().parents[1] / "junction-service"
if str(JUNCTION_DIR) not in sys.path:
    sys.path.insert(0, str(JUNCTION_DIR))

import junction_manager as jm
import main as api_main
from failure_manager import BLACKOUT_ZONES
from heartbeat import HEARTBEAT_TTL_S, HeartbeatManager
from models import NodeType, TrafficLightState
from state_machine import NodeMachine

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


def test_heartbeat_publish_ttl_and_batch_mttl() -> None:
    async def _exercise() -> None:
        net = json.loads((JUNCTION_DIR / "agadir_network.json").read_text(encoding="utf-8"))
        machines = {
            n["id"]: NodeMachine(node_id=n["id"], name=n["name"], node_type=NodeType(n["node_type"]))
            for n in net["nodes"]
        }
        store = jm.StandaloneStateStore()
        lock = asyncio.Lock()

        def build_json(nid: str, now: float) -> str:
            return json.dumps({"node_id": nid, "state": machines[nid].state.value, "ts": now})

        hb = HeartbeatManager(machines, store, lock, build_json)

        # Force une préemption expirée pour vérifier le nettoyage automatique dans publish_once
        machines["N07_AV_HASSAN_II"].apply_command(
            "GREEN_WAVE", ambulance_id="SAMU-1", priority=1, now=time.time() - 30.0
        )

        published = await hb.publish_once()
        assert published == 15
        assert machines["N07_AV_HASSAN_II"].state == TrafficLightState.NORMAL
        assert await store.get("service_heartbeat:junction-service") == "ALIVE"

        ttls = await hb.read_all_ttls()
        assert len(ttls) == 15
        assert all(1 <= v <= HEARTBEAT_TTL_S for v in ttls.values())

        # Repli sûr à 0 si mttl lève une exception réseau
        async def _broken_mttl(_keys):
            raise RuntimeError("redis timeout")

        store.mttl = _broken_mttl  # type: ignore[method-assign]
        fallback_ttls = await hb.read_all_ttls()
        assert all(v == 0 for v in fallback_ttls.values())

    _run_async(_exercise())


def test_crash_node_revokes_heartbeat_and_blocks_commands(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEAM_INTEGRATION", raising=False)
    monkeypatch.setenv("SAMU_AUTH_ENABLED", "true")

    async def _exercise() -> None:
        mgr = jm.JunctionManager(backend_mode="standalone")
        api_main.manager = mgr
        try:
            async with api_main.lifespan(api_main.app):
                transport = httpx.ASGITransport(app=api_main.app)
                async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                    # Pose un verrou GREEN_WAVE avant la panne
                    await client.post(
                        "/nodes/N07_AV_HASSAN_II/command",
                        json={"command": "GREEN_WAVE", "ambulance_id": "SAMU-1", "priority": 1},
                        headers=API_HEADERS,
                    )
                    assert await mgr.state_store.get("mutex:N07_AV_HASSAN_II") is not None

                    # Panne franche -> heartbeat + mutex purgés immédiatement
                    crash = await client.post("/nodes/N07_AV_HASSAN_II/crash", headers=API_HEADERS)
                    assert crash.status_code == 200
                    body = crash.json()
                    assert body["status"] == "crashed"
                    assert body["light_state"] == "CRASHED"
                    assert body["heartbeat_alive"] is False
                    assert await mgr.state_store.get("heartbeat:N07_AV_HASSAN_II") is None
                    assert await mgr.state_store.get("mutex:N07_AV_HASSAN_II") is None

                    # Le snapshot global signale 14/15 en ligne et 1 en panne
                    snap = (await client.get("/nodes")).json()
                    assert snap["online_count"] == 14 and snap["crashed_count"] == 1

                    # Toute nouvelle commande sur un contrôleur CRASHED est refusée
                    cmd = await client.post(
                        "/nodes/N07_AV_HASSAN_II/command",
                        json={"command": "GREEN_WAVE", "ambulance_id": "SAMU-1", "priority": 1},
                        headers=API_HEADERS,
                    )
                    assert cmd.status_code == 200
                    assert cmd.json()["result"]["accepted"] is False
                    assert cmd.json()["result"]["reason"] == "node_crashed"

                    # Événement NODE_CRASH présent dans /events
                    events = (await client.get("/events?limit=15")).json()["events"]
                    assert any(e["type"] == "NODE_CRASH" and e["node_id"] == "N07_AV_HASSAN_II" for e in events)
        finally:
            api_main.manager = None

    _run_async(_exercise())


def test_crash_idempotency_and_node_recovery(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEAM_INTEGRATION", raising=False)

    async def _exercise() -> None:
        mgr = jm.JunctionManager(backend_mode="standalone")
        api_main.manager = mgr
        try:
            async with api_main.lifespan(api_main.app):
                transport = httpx.ASGITransport(app=api_main.app)
                async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                    # Double crash sur un même feu -> compteur incrémenté une seule fois
                    await client.post("/nodes/N09_AV_DES_FAR/crash", headers=API_HEADERS)
                    await client.post("/nodes/N09_AV_DES_FAR/crash", headers=API_HEADERS)
                    assert mgr.failure_mgr.crash_events_total == 1

                    # Restauration d'un feu -> retour à NORMAL + heartbeat réémis
                    rec = await client.post("/nodes/N09_AV_DES_FAR/recover", headers=API_HEADERS)
                    assert rec.status_code == 200
                    assert rec.json()["light_state"] == "NORMAL"
                    assert rec.json()["heartbeat_alive"] is True
                    assert await mgr.state_store.get("heartbeat:N09_AV_DES_FAR") == "ALIVE"

                    # Panne + restauration d'un rond-point -> retour à PASSIVE_RADAR
                    await client.post("/nodes/N08_RP_SALAM/crash", headers=API_HEADERS)
                    rec_rb = await client.post("/nodes/N08_RP_SALAM/recover", headers=API_HEADERS)
                    assert rec_rb.status_code == 200
                    assert rec_rb.json()["light_state"] == "PASSIVE_RADAR"

                    # Nœuds inconnus -> 404
                    assert (await client.post("/nodes/N99_NONE/crash", headers=API_HEADERS)).status_code == 404
                    assert (await client.post("/nodes/N99_NONE/recover", headers=API_HEADERS)).status_code == 404
        finally:
            api_main.manager = None

    _run_async(_exercise())


def test_sector_blackout_all_zones_and_reset(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEAM_INTEGRATION", raising=False)

    async def _exercise() -> None:
        mgr = jm.JunctionManager(backend_mode="standalone")
        api_main.manager = mgr
        try:
            async with api_main.lifespan(api_main.app):
                transport = httpx.ASGITransport(app=api_main.app)
                async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                    protected = {"N01_STADE_ADRAR", "N14_HOPITAL_HASSAN_II", "N15_CHU_SOUSS_MASSA"}

                    for zone in ("center", "east", "south"):
                        r = await client.post("/chaos/blackout", json={"zone": zone}, headers=API_HEADERS)
                        assert r.status_code == 200
                        data = r.json()
                        assert data["crashed_nodes"] == BLACKOUT_ZONES[zone]
                        assert data["online_nodes"] == 12
                        assert protected.isdisjoint(data["crashed_nodes"])

                        # Chaque nœud du secteur a perdu son heartbeat
                        for nid in data["crashed_nodes"]:
                            assert await mgr.state_store.get(f"heartbeat:{nid}") is None

                        # Reset restaure les 15 contrôleurs d'un coup
                        rst = await client.post("/reset", headers=API_HEADERS)
                        assert rst.status_code == 200
                        assert rst.json()["online_nodes"] == 15

                    # Secteur inconnu -> HTTP 400
                    bad_zone = await client.post("/chaos/blackout", json={"zone": "unknown"}, headers=API_HEADERS)
                    assert bad_zone.status_code == 400
        finally:
            api_main.manager = None

    _run_async(_exercise())


def test_health_returns_503_when_redis_or_broker_down(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEAM_INTEGRATION", raising=False)

    async def _exercise() -> None:
        mgr = jm.JunctionManager(backend_mode="standalone")
        api_main.manager = mgr
        try:
            async with api_main.lifespan(api_main.app):
                transport = httpx.ASGITransport(app=api_main.app)
                async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                    orig_store_ping = mgr.state_store.ping
                    orig_broker_ping = mgr.broker.ping

                    async def _down() -> bool:
                        return False

                    # Panne Redis -> /health 503 degraded + Prometheus junction_redis_up 0
                    mgr.state_store.ping = _down  # type: ignore[method-assign]
                    h1 = await client.get("/health")
                    assert h1.status_code == 503
                    assert h1.json()["status"] == "degraded" and h1.json()["redis"] is False
                    m1 = await client.get("/metrics")
                    assert "junction_redis_up 0" in m1.text
                    mgr.state_store.ping = orig_store_ping  # type: ignore[method-assign]

                    # Panne RabbitMQ -> /health 503 degraded + Prometheus junction_rabbitmq_up 0
                    mgr.broker.ping = _down  # type: ignore[method-assign]
                    h2 = await client.get("/health")
                    assert h2.status_code == 503
                    assert h2.json()["status"] == "degraded" and h2.json()["rabbitmq"] is False
                    m2 = await client.get("/metrics")
                    assert "junction_rabbitmq_up 0" in m2.text
                    mgr.broker.ping = orig_broker_ping  # type: ignore[method-assign]

                    # Retour à la normale -> 200 ok
                    assert (await client.get("/health")).status_code == 200
        finally:
            api_main.manager = None

    _run_async(_exercise())
