"""
Gestionnaire de Heartbeats distribués Redis (Étudiant 3).

Principe (Systèmes Répartis) :
  - Chaque contrôleur de carrefour sain émet un battement de cœur (heartbeat) toutes
    les 1,0 s vers Redis via `SETEX heartbeat:{node_id} 3 ALIVE` (TTL = 3 secondes).
  - Si un carrefour tombe en panne (crash logiciel ou coupure réseau), son heartbeat
    n'est plus renouvelé (et est immédiatement purgé lors d'une panne franche).
  - Le Routing Coordinator (Étudiant 1) surveille ces clés Redis : dès qu'une clé
    expire ou disparaît, le nœud reçoit un poids W = +∞ et l'ambulance est reroutée.
"""

from __future__ import annotations

import asyncio
import logging
import time
from typing import Any, Callable, Dict, List, Optional

from state_machine import NodeMachine

logger = logging.getLogger("junction-service.heartbeat")

HEARTBEAT_INTERVAL_S = 1.0
HEARTBEAT_TTL_S = 3
SERVICE_HEARTBEAT_TTL_S = 5


class HeartbeatManager:
    """Publie périodiquement les heartbeats Redis et les instantanés d'état des 15 nœuds."""

    def __init__(
        self,
        machines: Dict[str, NodeMachine],
        state_store: Any,
        state_lock: asyncio.Lock,
        node_state_builder: Callable[[str, float], str],
    ) -> None:
        self.machines = machines
        self.node_ids: List[str] = list(machines.keys())
        self.state_store = state_store
        self.state_lock = state_lock
        self._build_node_state_json = node_state_builder
        self._task: Optional[asyncio.Task[Any]] = None
        self.beats_published_total: int = 0

    def set_store(self, state_store: Any) -> None:
        self.state_store = state_store

    async def publish_once(self) -> int:
        """
        Rafraîchit immédiatement les heartbeats de tous les nœuds sains (`ONLINE`),
        expire les préemptions obsolètes et synchronise `node_state:{id}` dans Redis.
        Retourne le nombre de nœuds en ligne publiés.
        """
        if self.state_store is None:
            return 0

        now = time.time()
        online_ids: List[str] = []
        state_mapping: Dict[str, str] = {}

        async with self.state_lock:
            for nid in self.node_ids:
                machine = self.machines[nid]
                machine.expire_if_needed(now)
                if not machine.is_crashed:
                    online_ids.append(nid)

        tasks = [
            self.state_store.set(f"heartbeat:{nid}", "ALIVE", ex=HEARTBEAT_TTL_S)
            for nid in online_ids
        ]
        tasks.append(
            self.state_store.set(
                "service_heartbeat:junction-service",
                "ALIVE",
                ex=SERVICE_HEARTBEAT_TTL_S,
            )
        )
        if tasks:
            await asyncio.gather(*tasks)

        # Synchronise `node_state:*` sous state_lock pour éviter d'écraser une transition concurrente
        async with self.state_lock:
            snap_now = time.time()
            state_mapping = {
                f"node_state:{nid}": self._build_node_state_json(nid, snap_now)
                for nid in self.node_ids
            }
            if state_mapping:
                await self.state_store.mset(state_mapping)

        self.beats_published_total += len(online_ids)
        return len(online_ids)

    async def revoke_node_heartbeat(self, node_id: str) -> None:
        """Supprime immédiatement le heartbeat (et verrou mutex) d'un nœud en panne."""
        if self.state_store is None:
            return
        await self.state_store.delete(f"heartbeat:{node_id}", f"mutex:{node_id}")
        await self.state_store.set(
            f"node_state:{node_id}",
            self._build_node_state_json(node_id, time.time()),
        )

    async def restore_node_heartbeat(self, node_id: str) -> None:
        """Réémet immédiatement le heartbeat d'un contrôleur restauré."""
        if self.state_store is None:
            return
        await self.state_store.set(f"heartbeat:{node_id}", "ALIVE", ex=HEARTBEAT_TTL_S)
        await self.state_store.set(
            f"node_state:{node_id}",
            self._build_node_state_json(node_id, time.time()),
        )

    async def read_all_ttls(self) -> Dict[str, int]:
        """Lit en une seule requête groupée (`MTTL`) le TTL restant de chaque carrefour."""
        if self.state_store is None:
            return {nid: 0 for nid in self.node_ids}
        keys = [f"heartbeat:{nid}" for nid in self.node_ids]
        try:
            raw_ttls = await self.state_store.mttl(keys)
        except Exception:
            raw_ttls = [-2] * len(self.node_ids)
        return {
            nid: max(0, int(raw_ttls[idx])) if idx < len(raw_ttls) else 0
            for idx, nid in enumerate(self.node_ids)
        }

    async def _loop(self) -> None:
        logger.info(
            "Démarrage boucle Heartbeat Redis (intervalle=%.1fs, TTL=%ds, nœuds=%d)",
            HEARTBEAT_INTERVAL_S,
            HEARTBEAT_TTL_S,
            len(self.node_ids),
        )
        while True:
            try:
                await self.publish_once()
            except asyncio.CancelledError:
                logger.info("Boucle Heartbeat arrêtée proprement")
                raise
            except Exception as exc:
                logger.warning("Erreur cycle heartbeat : %s", exc)
            await asyncio.sleep(HEARTBEAT_INTERVAL_S)

    def start(self) -> asyncio.Task[Any]:
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._loop(), name="junction_heartbeat_loop")
        return self._task

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None
