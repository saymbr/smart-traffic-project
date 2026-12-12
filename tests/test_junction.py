"""
Tests fonctionnels et machine à états du microservice Junction Service (Étudiant 3).

Couvre :
  - Topologie réelle d'Agadir (15 intersections : 10 feux intelligents + 5 ronds-points, 56 arêtes)
  - Machine à états finis `NodeMachine` (NORMAL -> FLUSHING -> GREEN_WAVE -> NORMAL, SPaT)
  - Protection anti-régression (FLUSHING ne rétrograde pas GREEN_WAVE) et priorité P1 > P2
  - Expiration automatique TTL (standard 20s et durée personnalisée `hold_s`)
  - Règle stricte des ronds-points non signalisés (PASSIVE_RADAR + AGENT_ALERT, jamais vert)
  - Endpoints REST FastAPI (/health, /nodes, /nodes/{id}/command, /metrics) et sécurité X-API-Key
"""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any, Awaitable

import httpx
import pytest

JUNCTION_DIR = Path(__file__).resolve().parents[1] / "junction-service"
if str(JUNCTION_DIR) not in sys.path:
    sys.path.insert(0, str(JUNCTION_DIR))

import junction_manager as jm
import main as api_main
from models import NodeType, SpatPhase, TrafficLightState
from state_machine import COMMAND_EXPIRY_S, NodeMachine

API_HEADERS = {"X-API-Key": "AGADIR-SAMU-2026"}


def _run_async(coro: Awaitable[Any]) -> Any:
    """Exécute une coroutine de manière portable (compatible sandbox Windows)."""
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


def test_agadir_network_topology_counts() -> None:
    network_path = JUNCTION_DIR / "agadir_network.json"
    data = json.loads(network_path.read_text(encoding="utf-8"))

    nodes = data["nodes"]
    edges = data["edges"]
    assert len(nodes) == 15
    assert len(edges) == 56

    ids = [n["id"] for n in nodes]
    assert len(set(ids)) == 15

    signalized = [n for n in nodes if n["node_type"] == NodeType.SIGNALIZED_LIGHT.value]
    roundabouts = [n for n in nodes if n["node_type"] == NodeType.UNSIGNALIZED_ROUNDABOUT.value]
    assert len(signalized) == 10
    assert len(roundabouts) == 5

    # Coordonnées GPS valides dans le périmètre d'Agadir
    for n in nodes:
        assert 30.35 <= float(n["lat"]) <= 30.50
        assert -9.68 <= float(n["lng"]) <= -9.45

    # Chaque arête pointe vers des nœuds existants et a sa réciproque
    directed = {(e["from"], e["to"]) for e in edges}
    assert len(directed) == 56
    for u, v in directed:
        assert u in ids and v in ids
        assert (v, u) in directed


def test_signalized_fsm_transitions_and_spat_cycle() -> None:
    t0 = 1000.0
    m = NodeMachine("N07_AV_HASSAN_II", "Av. Hassan II", NodeType.SIGNALIZED_LIGHT, spat_cycle_s=24, spat_offset_s=0)
    assert m.state == TrafficLightState.NORMAL
    assert m.is_signalized is True

    # Cycle SPaT urbain réaliste (~62% Rouge = 15s, ~38% Vert = 9s sur cycle 24s)
    phases = [m.compute_spat(now=float(s))[0] for s in range(24)]
    assert phases.count(SpatPhase.RED) == 15
    assert phases.count(SpatPhase.GREEN) == 9

    # NORMAL -> FLUSHING (2 sauts avant l'ambulance)
    r1 = m.apply_command("FLUSHING", ambulance_id="SAMU-1", priority=1, now=t0)
    assert r1["accepted"] is True and r1["changed"] is True
    assert m.state == TrafficLightState.FLUSHING
    phase, rem, preempted = m.compute_spat(now=t0 + 2)
    assert phase == SpatPhase.AMBER_FLUSHING and rem > 0 and preempted is True

    # FLUSHING -> GREEN_WAVE (1 saut avant l'ambulance)
    r2 = m.apply_command("GREEN_WAVE", ambulance_id="SAMU-1", priority=1, now=t0 + 3)
    assert r2["accepted"] is True and r2["changed"] is True
    assert m.state == TrafficLightState.GREEN_WAVE
    phase, _, preempted = m.compute_spat(now=t0 + 4)
    assert phase == SpatPhase.PREEMPT_GREEN and preempted is True

    # GREEN_WAVE -> NORMAL (libération après passage)
    r3 = m.apply_command("NORMAL", ambulance_id="SAMU-1", priority=1, now=t0 + 8)
    assert r3["accepted"] is True and r3["changed"] is True
    assert m.state == TrafficLightState.NORMAL
    assert m.owner_ambulance is None

    # Historique des transitions enregistré dans l'ordre anti-chronologique
    triggers = [tr.trigger for tr in m.get_recent_transitions()]
    assert triggers[:3] == ["NORMAL", "GREEN_WAVE", "FLUSHING"]


def test_signalized_anti_downgrade_and_priority_protection() -> None:
    t0 = 2000.0
    m = NodeMachine("N03_SOUK_EL_HAD", "Souk El Had", NodeType.SIGNALIZED_LIGHT)

    # P2 active GREEN_WAVE
    res = m.apply_command("GREEN_WAVE", ambulance_id="PCIV-2", priority=2, now=t0)
    assert res["accepted"] is True

    # Anti-régression : FLUSHING à priorité égale ne rétrograde jamais GREEN_WAVE
    downgrade = m.apply_command("FLUSHING", ambulance_id="PCIV-2", priority=2, now=t0 + 1)
    assert downgrade["accepted"] is False
    assert downgrade["reason"] == "prevent_green_wave_downgrade"
    assert m.state == TrafficLightState.GREEN_WAVE

    # P1 (critique) peut préempter un verrou P2 et journalise PREEMPT_TAKEOVER
    takeover = m.apply_command("GREEN_WAVE", ambulance_id="SAMU-1", priority=1, now=t0 + 2)
    assert takeover["accepted"] is True and takeover["changed"] is True
    assert m.owner_ambulance == "SAMU-1" and m.owner_priority == 1
    assert m.get_recent_transitions(1)[0].trigger == "PREEMPT_TAKEOVER"

    # P2 ne peut ni reprendre la main ni remettre à NORMAL un feu détenu par P1
    blocked_gw = m.apply_command("GREEN_WAVE", ambulance_id="PCIV-2", priority=2, now=t0 + 3)
    assert blocked_gw["accepted"] is False
    assert "protected_by_higher_priority" in str(blocked_gw["reason"])

    blocked_norm = m.apply_command("NORMAL", ambulance_id="PCIV-2", priority=2, now=t0 + 4)
    assert blocked_norm["accepted"] is False
    assert blocked_norm["reason"] == "lock_owned_by_other"

    # Commande invalide rejetée proprement
    bad = m.apply_command("FLASHING_PURPLE", ambulance_id="SAMU-1", priority=1, now=t0 + 5)
    assert bad["accepted"] is False


def test_custom_hold_duration_and_ttl_expiry() -> None:
    t0 = 3000.0
    m = NodeMachine("N04_TALBORJT", "Talborjt", NodeType.SIGNALIZED_LIGHT)

    # Durée standard COMMAND_EXPIRY_S (20s)
    m.apply_command("GREEN_WAVE", ambulance_id="SAMU-1", priority=1, now=t0)
    assert m.expire_if_needed(now=t0 + COMMAND_EXPIRY_S - 0.5) is False
    assert m.expire_if_needed(now=t0 + COMMAND_EXPIRY_S) is True
    assert m.state == TrafficLightState.NORMAL
    assert m.get_recent_transitions(1)[0].trigger == "TTL_EXPIRED"

    # Durée personnalisée `hold_s` (utilisée par le coordinateur)
    m.apply_command("GREEN_WAVE", ambulance_id="SAMU-1", priority=1, now=t0 + 100, hold_s=45.0)
    assert m.expire_if_needed(now=t0 + 125.0) is False
    assert m.state == TrafficLightState.GREEN_WAVE
    assert m.expire_if_needed(now=t0 + 145.0) is True
    assert m.state == TrafficLightState.NORMAL


def test_roundabout_never_turns_green_and_emits_agent_alert() -> None:
    t0 = 4000.0
    rb = NodeMachine("N06_RP_HAY_MOHAMMADI", "RP Hay Mohammadi", NodeType.UNSIGNALIZED_ROUNDABOUT)
    assert rb.is_signalized is False
    assert rb.state == TrafficLightState.PASSIVE_RADAR

    # Même sur ordre GREEN_WAVE, un rond-point reste PASSIVE_RADAR et lève AGENT_ALERT
    r1 = rb.apply_command("GREEN_WAVE", ambulance_id="SAMU-1", priority=1, now=t0)
    assert r1["accepted"] is True and r1["changed"] is True
    assert r1["event_type"] == "AGENT_ALERT"
    assert rb.state == TrafficLightState.PASSIVE_RADAR
    assert rb.agent_alert is True
    assert rb.compute_spat(now=t0 + 1) == (SpatPhase.PASSIVE_RADAR, 0, False)

    # P2 ne peut pas voler l'alerte d'un P1 ni la lever
    r2 = rb.apply_command("FLUSHING", ambulance_id="PCIV-2", priority=2, now=t0 + 2)
    assert r2["accepted"] is False
    assert rb.owner_ambulance == "SAMU-1"

    r3 = rb.apply_command("NORMAL", ambulance_id="PCIV-2", priority=2, now=t0 + 3)
    assert r3["accepted"] is False and rb.agent_alert is True

    # Le propriétaire (ou SYSTEM) lève l'alerte
    r4 = rb.apply_command("NORMAL", ambulance_id="SAMU-1", priority=1, now=t0 + 4)
    assert r4["accepted"] is True and rb.agent_alert is False
    assert rb.state == TrafficLightState.PASSIVE_RADAR


def test_rest_api_nodes_commands_auth_and_metrics(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("TEAM_INTEGRATION", raising=False)
    monkeypatch.setenv("SAMU_AUTH_ENABLED", "true")
    monkeypatch.setenv("SAMU_API_KEY", "AGADIR-SAMU-2026")

    async def _exercise() -> None:
        mgr = jm.JunctionManager(backend_mode="standalone")
        api_main.manager = mgr
        try:
            async with api_main.lifespan(api_main.app):
                transport = httpx.ASGITransport(app=api_main.app)
                async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                    # Santé OK
                    health = await client.get("/health")
                    assert health.status_code == 200
                    hb = health.json()
                    assert hb["status"] == "ok" and hb["online_nodes"] == 15 and hb["total_nodes"] == 15

                    # Snapshot complet 15 nœuds + 56 arêtes
                    nodes_resp = await client.get("/nodes")
                    assert nodes_resp.status_code == 200
                    snap = nodes_resp.json()
                    assert snap["total_count"] == 15 and len(snap["edges"]) == 56

                    # Détail d'un nœud existant et 404 sur inconnu
                    assert (await client.get("/nodes/N07_AV_HASSAN_II")).status_code == 200
                    assert (await client.get("/nodes/N99_UNKNOWN")).status_code == 404

                    # Sécurité X-API-Key : 401 sans clé ou mauvaise clé
                    no_key = await client.post(
                        "/nodes/N07_AV_HASSAN_II/command",
                        json={"command": "GREEN_WAVE", "ambulance_id": "SAMU-1", "priority": 1},
                    )
                    assert no_key.status_code == 401
                    bad_key = await client.post(
                        "/nodes/N07_AV_HASSAN_II/command",
                        json={"command": "GREEN_WAVE", "ambulance_id": "SAMU-1", "priority": 1},
                        headers={"X-API-Key": "WRONG-KEY"},
                    )
                    assert bad_key.status_code == 401

                    # Préemption feu intelligent : FLUSHING -> GREEN_WAVE -> NORMAL
                    fl = await client.post(
                        "/nodes/N07_AV_HASSAN_II/command",
                        json={"command": "FLUSHING", "ambulance_id": "SAMU-1", "priority": 1},
                        headers=API_HEADERS,
                    )
                    assert fl.status_code == 200
                    assert fl.json()["node"]["light_state"] == "FLUSHING"
                    assert fl.json()["node"]["spat_phase"] == "AMBER_FLUSHING"

                    gw = await client.post(
                        "/nodes/N07_AV_HASSAN_II/command",
                        json={"command": "GREEN_WAVE", "ambulance_id": "SAMU-1", "priority": 1},
                        headers=API_HEADERS,
                    )
                    assert gw.status_code == 200
                    assert gw.json()["node"]["light_state"] == "GREEN_WAVE"
                    assert gw.json()["node"]["lock_owner"] == "SAMU-1"

                    norm = await client.post(
                        "/nodes/N07_AV_HASSAN_II/command",
                        json={"command": "NORMAL", "ambulance_id": "SAMU-1", "priority": 1},
                        headers=API_HEADERS,
                    )
                    assert norm.status_code == 200
                    assert norm.json()["node"]["light_state"] == "NORMAL"
                    assert norm.json()["node"]["lock_owner"] is None

                    # Rond-point non signalisé -> PASSIVE_RADAR + agent_alert=True
                    rb = await client.post(
                        "/nodes/N06_RP_HAY_MOHAMMADI/command",
                        json={"command": "GREEN_WAVE", "ambulance_id": "SAMU-1", "priority": 1},
                        headers=API_HEADERS,
                    )
                    assert rb.status_code == 200
                    assert rb.json()["node"]["light_state"] == "PASSIVE_RADAR"
                    assert rb.json()["node"]["agent_alert"] is True

                    # Métriques Prometheus 0.0.4
                    prom = await client.get("/metrics")
                    assert prom.status_code == 200
                    assert "text/plain" in prom.headers["content-type"]
                    assert "junction_online_nodes 15" in prom.text
                    assert 'agadir_junction_commands_total{service="junction-service"} 4' in prom.text
                    assert 'agadir_junction_agent_alerts_total{service="junction-service"} 1' in prom.text
        finally:
            api_main.manager = None

    _run_async(_exercise())
