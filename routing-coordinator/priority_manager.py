"""P1 / P2 priority rules on top of the Redis locks.

Rules
-----
* Only BHNS segments are locked (exclusive access).
* P1 preempts a P2 holder: the P2 lock is taken over and that ambulance is rerouted.
* P2 never preempts P1: it is denied and must take another route (or wait).
* Same priority: first come, first served (the second one is denied).
* If Redis is down, the system keeps working in DEGRADED mode (no locks, warning raised):
  an ambulance is never stopped because of a monitoring/locking failure.
"""
import logging
from dataclasses import dataclass, field
from typing import Dict, Iterable, List

import config
from models import Priority
from redis_manager import (ACQUIRED, DENIED, PREEMPTED, RedisManager, RedisUnavailable)

logger = logging.getLogger("priority_manager")


@dataclass
class LockResult:
    granted: List[str] = field(default_factory=list)          # segments now locked by us
    denied: Dict[str, str] = field(default_factory=dict)      # segment -> current holder
    preempted: Dict[str, str] = field(default_factory=dict)   # segment -> displaced ambulance
    degraded: bool = False                                    # Redis unavailable


class PriorityManager:
    def __init__(self, redis_manager: RedisManager):
        self.redis = redis_manager

    async def reserve(self, ambulance_id: str, priority: Priority, segments: Iterable[str]) -> LockResult:
        """Try to lock all `segments`. All-or-nothing: if any segment is denied,
        nothing stays locked for this call and the caller must pick another route."""
        segments = list(segments)
        result = LockResult()
        if not segments:
            return result
        rank = priority.rank
        try:
            # Phase 1 (read only): refuse early so we never preempt someone for nothing.
            for seg in segments:
                owner = await self.redis.get_owner(seg)
                if owner and owner.ambulance_id != ambulance_id and owner.rank <= rank:
                    result.denied[seg] = owner.ambulance_id
            if result.denied:
                return result

            # Phase 2: atomic acquisition (Lua). Handles races between phase 1 and now.
            newly_acquired: List[str] = []
            for seg in segments:
                outcome = await self.redis.acquire(seg, ambulance_id, rank, config.LOCK_TTL_S)
                if outcome.status == DENIED:
                    result.denied[seg] = outcome.holder or "?"
                    break
                result.granted.append(seg)
                if outcome.status == ACQUIRED:
                    newly_acquired.append(seg)
                elif outcome.status == PREEMPTED and outcome.holder:
                    result.preempted[seg] = outcome.holder
            if result.denied:
                for seg in newly_acquired:   # roll back what we just took
                    await self.redis.release(seg, ambulance_id)
                result.granted = []
        except RedisUnavailable as exc:
            logger.warning("Redis unavailable, degraded mode (no locks): %s", exc)
            return LockResult(degraded=True)
        return result

    async def refresh(self, ambulance_id: str, segments: Iterable[str]) -> List[str]:
        """Extend our locks. Returns the segments whose lock was lost (expired / taken)."""
        lost: List[str] = []
        try:
            for seg in segments:
                if not await self.redis.refresh(seg, ambulance_id, config.LOCK_TTL_S):
                    lost.append(seg)
        except RedisUnavailable as exc:
            logger.warning("Redis unavailable while refreshing locks: %s", exc)
            return []
        return lost

    async def release(self, ambulance_id: str, segments: Iterable[str]) -> None:
        for seg in segments:
            try:
                await self.redis.release(seg, ambulance_id)
            except RedisUnavailable as exc:
                logger.warning("Redis unavailable, lock %s will expire by TTL: %s", seg, exc)
                return
