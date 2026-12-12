"""
Gestionnaire d'injection de pannes et de récupération (Chaos Engineering — Étudiant 3).

Permet de simuler des défaillances réalistes sur le réseau routier d'Agadir :
  - Panne individuelle d'un contrôleur (`crash_node`) -> stoppe et purge son heartbeat Redis.
  - Restauration individuelle (`recover_node`) -> remet le contrôleur ONLINE et réémet son heartbeat.
  - Blackout sectoriel (`trigger_blackout`) -> coupe simultanément 3 contrôleurs d'un quartier
    (Centre, Est ou Sud) pour tester la résilience du routage multi-pannes.
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Awaitable, Callable, Dict, List, Optional

from heartbeat import HeartbeatManager
from state_machine import NodeMachine

logger = logging.getLogger("junction-service.failure")

BLACKOUT_ZONES: Dict[str, List[str]] = {
    "center": ["N07_AV_HASSAN_II", "N09_AV_DES_FAR", "N12_RP_ABDERRAHIM_BOUABID"],
    "east": ["N06_RP_HAY_MOHAMMADI", "N10_RP_JET_SAKAN", "N02_DAKHLA"],
    "south": ["N03_SOUK_EL_HAD", "N08_RP_SALAM", "N13_RP_AL_HOUDA"],
}


class FailureManager:
    """Gère les pannes simulées, les blackouts sectoriels et les restaurations."""

    def __init__(
        self,
        machines: Dict[str, NodeMachine],
        heartbeat_mgr: HeartbeatManager,
        state_lock: asyncio.Lock,
        event_publisher: Callable[[str, str, str, str], Awaitable[None]],
        on_status_change: Optional[Callable[[Optional[List[str]]], Awaitable[None]]] = None,
    ) -> None:
        self.machines = machines
        self.heartbeat_mgr = heartbeat_mgr
        self.state_lock = state_lock
        self._push_event = event_publisher
        self._on_status_change = on_status_change

        self.crash_events_total: int = 0
        self.recover_events_total: int = 0

    def get_crashed_ids(self) -> List[str]:
        return [nid for nid, m in self.machines.items() if m.is_crashed]

    def get_online_count(self) -> int:
        return sum(1 for m in self.machines.values() if not m.is_crashed)

    async def crash_node(self, node_id: str) -> NodeMachine:
        """Simule la panne d'un carrefour : état CRASHED + suppression immédiate du heartbeat."""
        if node_id not in self.machines:
            raise KeyError(f"Carrefour inconnu : {node_id}")

        async with self.state_lock:
            machine = self.machines[node_id]
            changed = machine.mark_crashed(time.time())
            if changed:
                self.crash_events_total += 1
            await self.heartbeat_mgr.revoke_node_heartbeat(node_id)

        if self._on_status_change is not None:
            await self._on_status_change([node_id])

        await self._push_event(
            "NODE_CRASH",
            "error",
            node_id,
            f"PANNE CONTRÔLEUR sur {machine.name} — heartbeat Redis expiré/supprimé",
        )
        logger.warning("Panne injectée sur %s (%s)", node_id, machine.name)
        return machine

    async def recover_node(self, node_id: str) -> NodeMachine:
        """Restaure un contrôleur défaillant : état sain + réémission immédiate du heartbeat."""
        if node_id not in self.machines:
            raise KeyError(f"Carrefour inconnu : {node_id}")

        async with self.state_lock:
            machine = self.machines[node_id]
            changed = machine.mark_recovered()
            if changed:
                self.recover_events_total += 1
            await self.heartbeat_mgr.restore_node_heartbeat(node_id)

        if self._on_status_change is not None:
            await self._on_status_change([node_id])

        await self._push_event(
            "NODE_RECOVER",
            "success",
            node_id,
            f"Contrôleur restauré sur {machine.name} — heartbeat Redis actif (TTL 3s)",
        )
        logger.info("Contrôleur restauré sur %s (%s)", node_id, machine.name)
        return machine

    async def trigger_blackout(self, zone: str) -> List[str]:
        """Coupe simultanément 3 contrôleurs d'un secteur d'Agadir (center | east | south)."""
        zone_key = zone.strip().lower()
        targets = BLACKOUT_ZONES.get(zone_key)
        if not targets:
            raise ValueError(
                f"Secteur inconnu '{zone}'. Valeurs acceptées : {', '.join(BLACKOUT_ZONES.keys())}"
            )

        crashed_list: List[str] = []
        async with self.state_lock:
            now = time.time()
            for nid in targets:
                if nid not in self.machines:
                    continue
                if self.machines[nid].mark_crashed(now):
                    self.crash_events_total += 1
                await self.heartbeat_mgr.revoke_node_heartbeat(nid)
                crashed_list.append(nid)

        if self._on_status_change is not None:
            await self._on_status_change(crashed_list)

        names = ", ".join(self.machines[nid].name for nid in crashed_list)
        await self._push_event(
            "SECTOR_BLACKOUT",
            "error",
            crashed_list[0] if crashed_list else "SYSTEM",
            f"BLACKOUT SECTEUR '{zone_key.upper()}' ({len(crashed_list)} nœuds coupés) : {names}",
        )
        logger.warning("Blackout secteur '%s' activé : %s", zone_key, crashed_list)
        return crashed_list

    async def recover_all(self) -> int:
        """Restaure tous les nœuds en panne d'un coup (utilisé par /reset et supervision)."""
        recovered = 0
        async with self.state_lock:
            for machine in self.machines.values():
                if machine.is_crashed:
                    recovered += 1
                machine.reset()
        await self.heartbeat_mgr.publish_once()
        if self._on_status_change is not None:
            await self._on_status_change(None)
        return recovered
