"""Distributed locks on BHNS segments, stored in Redis.

Key   : lock:segment:<segment_id>
Value : "<ambulance_id>|<rank>"   (rank 1 = P1, rank 2 = P2)
TTL   : LOCK_TTL_S seconds, so a crashed service can never block a segment forever.

Every operation that must be atomic is a Lua script (executed atomically by Redis).
"""
import asyncio
import logging
from dataclasses import dataclass
from typing import Dict, List, Optional

import redis.asyncio as aioredis
from redis.exceptions import RedisError

import config

logger = logging.getLogger("redis_manager")

ACQUIRED, RENEWED, PREEMPTED, DENIED = "acquired", "renewed", "preempted", "denied"

# KEYS[1]=lock key | ARGV: 1=value 2=rank 3=ttl 4=ambulance_id
_ACQUIRE_LUA = """
local cur = redis.call('GET', KEYS[1])
if not cur then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])
  return {'acquired', ''}
end
local owner, rank = string.match(cur, '^(.*)|(%d+)$')
if owner == ARGV[4] then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])
  return {'renewed', owner}
end
if tonumber(ARGV[2]) < tonumber(rank) then
  redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[3])
  return {'preempted', owner}
end
return {'denied', owner}
"""

# ARGV: 1=ambulance_id  -> deletes the key only if this ambulance owns it
_RELEASE_LUA = """
local cur = redis.call('GET', KEYS[1])
if cur then
  local owner = string.match(cur, '^(.*)|%d+$')
  if owner == ARGV[1] then return redis.call('DEL', KEYS[1]) end
end
return 0
"""

# ARGV: 1=ambulance_id 2=ttl -> extends the TTL only if this ambulance owns the key
_REFRESH_LUA = """
local cur = redis.call('GET', KEYS[1])
if cur then
  local owner = string.match(cur, '^(.*)|%d+$')
  if owner == ARGV[1] then return redis.call('EXPIRE', KEYS[1], ARGV[2]) end
end
return 0
"""


class RedisUnavailable(Exception):
    """Redis cannot be reached (down, timeout...). Callers switch to degraded mode."""


@dataclass
class LockOwner:
    ambulance_id: str
    rank: int


@dataclass
class AcquireOutcome:
    status: str                  # acquired | renewed | preempted | denied
    holder: Optional[str] = None  # previous / current holder (when relevant)


def _parse(value: Optional[str]) -> Optional[LockOwner]:
    if not value or "|" not in value:
        return None
    ambulance_id, rank = value.rsplit("|", 1)
    return LockOwner(ambulance_id, int(rank))


class RedisManager:
    def __init__(self, client=None):
        self.client = client or aioredis.Redis(
            host=config.REDIS_HOST,
            port=config.REDIS_PORT,
            decode_responses=True,
            socket_connect_timeout=config.REDIS_TIMEOUT_S,
            socket_timeout=config.REDIS_TIMEOUT_S,
        )

    @staticmethod
    def key(segment_id: str) -> str:
        return f"{config.LOCK_KEY_PREFIX}{segment_id}"

    async def _call(self, fn, *args, **kwargs):
        try:
            return await fn(*args, **kwargs)
        except (RedisError, OSError, asyncio.TimeoutError) as exc:
            raise RedisUnavailable(str(exc)) from exc

    async def ping(self) -> bool:
        try:
            return bool(await self._call(self.client.ping))
        except RedisUnavailable:
            return False

    async def acquire(self, segment_id: str, ambulance_id: str, rank: int, ttl: int) -> AcquireOutcome:
        """Atomically take the lock. A higher priority (lower rank) preempts a lower one."""
        raw = await self._call(
            self.client.eval, _ACQUIRE_LUA, 1, self.key(segment_id),
            f"{ambulance_id}|{rank}", rank, ttl, ambulance_id,
        )
        return AcquireOutcome(status=raw[0], holder=raw[1] or None)

    async def release(self, segment_id: str, ambulance_id: str) -> bool:
        """Release the lock only if `ambulance_id` still owns it."""
        deleted = await self._call(self.client.eval, _RELEASE_LUA, 1, self.key(segment_id), ambulance_id)
        return bool(deleted)

    async def refresh(self, segment_id: str, ambulance_id: str, ttl: int) -> bool:
        """Extend the TTL. False if the lock expired or belongs to someone else."""
        ok = await self._call(self.client.eval, _REFRESH_LUA, 1, self.key(segment_id), ambulance_id, ttl)
        return bool(ok)

    async def get_owner(self, segment_id: str) -> Optional[LockOwner]:
        return _parse(await self._call(self.client.get, self.key(segment_id)))

    async def list_locks(self) -> List[Dict]:
        """All current locks with owner and remaining TTL (for the dashboard / demo)."""
        locks: List[Dict] = []
        try:
            async for key in self.client.scan_iter(match=f"{config.LOCK_KEY_PREFIX}*"):
                owner = _parse(await self.client.get(key))
                if owner is None:
                    continue
                locks.append({
                    "segment_id": key[len(config.LOCK_KEY_PREFIX):],
                    "ambulance_id": owner.ambulance_id,
                    "priority": f"P{owner.rank}",
                    "ttl_s": await self.client.ttl(key),
                })
        except (RedisError, OSError, asyncio.TimeoutError) as exc:
            raise RedisUnavailable(str(exc)) from exc
        return sorted(locks, key=lambda lock: lock["segment_id"])

    async def close(self) -> None:
        closer = getattr(self.client, "aclose", None) or self.client.close
        try:
            await closer()
        except Exception:  # noqa: BLE001 - shutting down, nothing useful to do
            pass
