"""
Orchestrateur central du microservice Junction Service (`JunctionManager` — Étudiant 3).

Relie proprement :
  - La topologie réelle d'Agadir (15 nœuds : 10 feux intelligents + 5 ronds-points, 56 arêtes)
  - La machine à états finis (`state_machine.py`)
  - Le gestionnaire de heartbeats Redis (`heartbeat.py`)
  - Le gestionnaire de pannes & blackouts (`failure_manager.py`)
  - Le stockage d'état distribué (Redis 7 en Docker, broker HTTP en local, ou repli mémoire
    autonome `standalone` pour développer/tester sans dépendance externe)
  - La file RabbitMQ asynchrone `corridor.commands` (verrous Mutex TTL=15s, priorité P1 > P2)
"""

from __future__ import annotations

import asyncio
import fnmatch
import json
import logging
import os
import random
import time
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable, Deque, Dict, List, Optional, Tuple
from urllib.parse import quote

import httpx

from failure_manager import FailureManager
from heartbeat import HeartbeatManager
from models import (
    EdgeView,
    NodeStatus,
    NodeType,
    NodeView,
    NodesResponse,
)
from state_machine import NodeMachine
from team_integration import TeamIntegration

logger = logging.getLogger("junction-service.manager")

CORRIDOR_COMMANDS_QUEUE = "corridor.commands"
MUTEX_TTL_S = 15
MAX_RECENT_EVENTS = 120


def _build_redis_url() -> str:
    """Construit l'URL Redis depuis `REDIS_URL` ou les variables d'équipe `REDIS_HOST`/`REDIS_PORT`."""
    explicit = os.getenv("REDIS_URL")
    if explicit:
        return explicit
    host = os.getenv("REDIS_HOST", "redis")
    port = os.getenv("REDIS_PORT", "6379")
    db = os.getenv("REDIS_DB", "0")
    password = os.getenv("REDIS_PASSWORD", "")
    if password:
        return f"redis://:{quote(password, safe='')}@{host}:{port}/{db}"
    return f"redis://{host}:{port}/{db}"


def _build_rabbitmq_url() -> str:
    """Construit l'URL AMQP depuis `RABBITMQ_URL` ou `RABBITMQ_USER`/`PASSWORD`/`HOST`/`PORT`."""
    explicit = os.getenv("RABBITMQ_URL")
    if explicit:
        return explicit
    user = quote(os.getenv("RABBITMQ_USER", "guest"), safe="")
    password = quote(os.getenv("RABBITMQ_PASSWORD", "guest"), safe="")
    host = os.getenv("RABBITMQ_HOST", "rabbitmq")
    port = os.getenv("RABBITMQ_PORT", "5672")
    return f"amqp://{user}:{password}@{host}:{port}/"


# =============================================================================
# Adaptateur d'infrastructure autonome (Docker Redis/RabbitMQ | Local | Standalone)
# =============================================================================
class StandaloneStateStore:
    """Magasin clé-valeur mémoire avec TTL réel (repli autonome sans Redis)."""

    def __init__(self) -> None:
        self._kv: Dict[str, Tuple[str, Optional[float]]] = {}
        self._lists: Dict[str, Deque[str]] = {}

    def _alive(self, key: str, now: Optional[float] = None) -> bool:
        entry = self._kv.get(key)
        if entry is None:
            return False
        _, exp = entry
        if exp is not None and (time.monotonic() if now is None else now) >= exp:
            del self._kv[key]
            return False
        return True

    async def ping(self) -> bool:
        return True

    async def set(
        self, key: str, value: str, ex: Optional[int] = None, nx: bool = False
    ) -> bool:
        now = time.monotonic()
        if nx and (self._alive(key, now) or key in self._lists):
            return False
        self._lists.pop(key, None)
        if ex is not None:
            if ex <= 0:
                self._kv.pop(key, None)
                return True
            exp: Optional[float] = now + float(ex)
        else:
            exp = None
        self._kv[key] = (str(value), exp)
        return True

    async def get(self, key: str) -> Optional[str]:
        return self._kv[key][0] if self._alive(key) else None

    async def mget(self, keys: List[str]) -> List[Optional[str]]:
        now = time.monotonic()
        return [self._kv[k][0] if self._alive(k, now) else None for k in keys]

    async def mset(self, mapping: Dict[str, str]) -> None:
        for k, v in mapping.items():
            self._lists.pop(k, None)
            self._kv[k] = (str(v), None)

    async def delete(self, *keys: str) -> int:
        deleted = 0
        for k in keys:
            if k in self._kv:
                del self._kv[k]
                deleted += 1
            if k in self._lists:
                del self._lists[k]
                deleted += 1
        return deleted

    async def ttl(self, key: str) -> int:
        return (await self.mttl([key]))[0]

    async def mttl(self, keys: List[str]) -> List[int]:
        now = time.monotonic()
        out: List[int] = []
        for k in keys:
            if k in self._lists:
                out.append(-1)
            elif not self._alive(k, now):
                out.append(-2)
            else:
                _, exp = self._kv[k]
                out.append(-1 if exp is None else max(0, int(exp - now)))
        return out

    async def keys(self, pattern: str) -> List[str]:
        now = time.monotonic()
        for k in [k for k, (_, exp) in self._kv.items() if exp is not None and now >= exp]:
            del self._kv[k]
        all_k = set(self._kv.keys()) | set(self._lists.keys())
        return sorted(k for k in all_k if fnmatch.fnmatch(k, pattern))

    async def incr(self, key: str, amount: int = 1) -> int:
        cur = int(await self.get(key) or 0)
        new_val = cur + int(amount)
        await self.set(key, str(new_val))
        return new_val

    async def lpush_trim(self, key: str, value: str, max_len: int = 100) -> None:
        lst = self._lists.setdefault(key, deque())
        lst.appendleft(str(value))
        while max_len > 0 and len(lst) > max_len:
            lst.pop()

    async def lrange(self, key: str, start: int = 0, end: int = -1) -> List[str]:
        items = list(self._lists.get(key, ()))
        if not items:
            return []
        n = len(items)
        s = start if start >= 0 else max(0, n + start)
        e = end if end >= 0 else n + end
        return items[s : min(e, n - 1) + 1] if s <= e and s < n else []

    async def close(self) -> None:
        return


class StandaloneBroker:
    """Broker asynchrone en mémoire (repli autonome sans RabbitMQ)."""

    def __init__(self) -> None:
        self._queues: Dict[str, asyncio.Queue[Dict[str, Any]]] = {}

    async def connect(self, *_args: Any, **_kwargs: Any) -> None:
        return

    async def ping(self) -> bool:
        return True

    async def publish(self, queue_name: str, payload: Dict[str, Any]) -> None:
        q = self._queues.setdefault(queue_name, asyncio.Queue())
        await q.put(dict(payload))

    async def consume(
        self, queue_name: str, callback: Callable[[Dict[str, Any]], Awaitable[None]]
    ) -> None:
        q = self._queues.setdefault(queue_name, asyncio.Queue())
        while True:
            msg = await q.get()
            await callback(msg)

    async def close(self) -> None:
        return


class RedisStateStoreAdapter:
    """Client Redis 7 asynchrone (`redis.asyncio`) compatible Docker Compose."""

    def __init__(self, url: str) -> None:
        import redis.asyncio as aioredis

        self._client = aioredis.from_url(url, decode_responses=True)

    async def ping(self) -> bool:
        try:
            return bool(await self._client.ping())
        except Exception:
            return False

    async def set(
        self, key: str, value: str, ex: Optional[int] = None, nx: bool = False
    ) -> bool:
        return bool(await self._client.set(key, value, ex=ex, nx=nx))

    async def get(self, key: str) -> Optional[str]:
        return await self._client.get(key)

    async def mget(self, keys: List[str]) -> List[Optional[str]]:
        return list(await self._client.mget(keys)) if keys else []

    async def mset(self, mapping: Dict[str, str]) -> None:
        if mapping:
            await self._client.mset(mapping)

    async def delete(self, *keys: str) -> int:
        return int(await self._client.delete(*keys)) if keys else 0

    async def ttl(self, key: str) -> int:
        return int(await self._client.ttl(key))

    async def mttl(self, keys: List[str]) -> List[int]:
        if not keys:
            return []
        pipe = self._client.pipeline(transaction=False)
        for k in keys:
            pipe.ttl(k)
        return [int(v) for v in await pipe.execute()]

    async def keys(self, pattern: str) -> List[str]:
        return list(dict.fromkeys([k async for k in self._client.scan_iter(match=pattern, count=100)]))

    async def incr(self, key: str, amount: int = 1) -> int:
        return int(await self._client.incrby(key, amount))

    async def lpush_trim(self, key: str, value: str, max_len: int = 100) -> None:
        pipe = self._client.pipeline()
        pipe.lpush(key, value)
        pipe.ltrim(key, 0, max_len - 1)
        await pipe.execute()

    async def lrange(self, key: str, start: int = 0, end: int = -1) -> List[str]:
        return list(await self._client.lrange(key, start, end))

    async def close(self) -> None:
        await self._client.aclose()


class RabbitMQBrokerAdapter:
    """Client RabbitMQ asynchrone (`aio-pika`) compatible Docker Compose."""

    def __init__(self, url: str) -> None:
        self._url = url
        self._connection: Any = None
        self._channel: Any = None

    async def connect(self, retries: int = 5, delay: float = 1.0) -> None:
        import aio_pika

        last_err: Optional[Exception] = None
        for _ in range(max(1, retries)):
            try:
                self._connection = await aio_pika.connect_robust(self._url)
                self._channel = await self._connection.channel()
                await self._channel.set_qos(prefetch_count=32)
                return
            except Exception as exc:
                last_err = exc
                await asyncio.sleep(delay)
        if last_err:
            raise last_err

    async def ping(self) -> bool:
        return bool(self._connection and not self._connection.is_closed)

    async def publish(self, queue_name: str, payload: Dict[str, Any]) -> None:
        import aio_pika

        if not await self.ping():
            await self.connect(retries=2, delay=0.4)
        await self._channel.declare_queue(queue_name, durable=True)
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        msg = aio_pika.Message(body=body, delivery_mode=aio_pika.DeliveryMode.PERSISTENT)
        await self._channel.default_exchange.publish(msg, routing_key=queue_name)

    async def consume(
        self, queue_name: str, callback: Callable[[Dict[str, Any]], Awaitable[None]]
    ) -> None:
        while True:
            try:
                if not await self.ping():
                    await self.connect(retries=5, delay=1.0)
                queue = await self._channel.declare_queue(queue_name, durable=True)
                async with queue.iterator() as q_iter:
                    async for message in q_iter:
                        async with message.process():
                            payload = json.loads(message.body.decode("utf-8"))
                            await callback(payload)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Reconnexion consommateur RabbitMQ (%s) : %s", queue_name, exc)
                await asyncio.sleep(1.5)

    async def close(self) -> None:
        if self._connection and not self._connection.is_closed:
            await self._connection.close()


class LocalHTTPStateStoreAdapter:
    """Adaptateur HTTP léger pour broker local de développement."""

    def __init__(self, base_url: str) -> None:
        self._base = base_url.rstrip("/")
        self._client = httpx.AsyncClient(base_url=self._base, timeout=3.5)

    async def ping(self) -> bool:
        try:
            r = await self._client.get("/health")
            return r.status_code == 200
        except Exception:
            return False

    async def set(
        self, key: str, value: str, ex: Optional[int] = None, nx: bool = False
    ) -> bool:
        r = await self._client.post("/kv/set", json={"key": key, "value": value, "ex": ex, "nx": nx})
        return bool(r.json().get("ok", False))

    async def get(self, key: str) -> Optional[str]:
        r = await self._client.get("/kv/get", params={"key": key})
        return r.json().get("value")

    async def mget(self, keys: List[str]) -> List[Optional[str]]:
        if not keys:
            return []
        r = await self._client.post("/kv/mget", json={"keys": keys})
        return list(r.json().get("values", [None] * len(keys)))

    async def mset(self, mapping: Dict[str, str]) -> None:
        if mapping:
            await self._client.post("/kv/mset", json={"mapping": mapping})

    async def delete(self, *keys: str) -> int:
        if not keys:
            return 0
        r = await self._client.post("/kv/delete", json={"keys": list(keys)})
        return int(r.json().get("deleted", 0))

    async def ttl(self, key: str) -> int:
        r = await self._client.get("/kv/ttl", params={"key": key})
        return int(r.json().get("ttl", -2))

    async def mttl(self, keys: List[str]) -> List[int]:
        if not keys:
            return []
        r = await self._client.post("/kv/mttl", json={"keys": keys})
        return [int(v) for v in r.json().get("ttls", [-2] * len(keys))]

    async def keys(self, pattern: str) -> List[str]:
        r = await self._client.get("/kv/keys", params={"pattern": pattern})
        return list(r.json().get("keys", []))

    async def incr(self, key: str, amount: int = 1) -> int:
        r = await self._client.post("/kv/incr", json={"key": key, "amount": amount})
        return int(r.json().get("value", 0))

    async def lpush_trim(self, key: str, value: str, max_len: int = 100) -> None:
        await self._client.post("/kv/lpush_trim", json={"key": key, "value": value, "max_len": max_len})

    async def lrange(self, key: str, start: int = 0, end: int = -1) -> List[str]:
        r = await self._client.get("/kv/lrange", params={"key": key, "start": start, "end": end})
        return list(r.json().get("values", []))

    async def close(self) -> None:
        await self._client.aclose()


class LocalHTTPBrokerAdapter:
    """Consommateur/producteur HTTP pour broker local de développement."""

    def __init__(self, base_url: str) -> None:
        self._base = base_url.rstrip("/")
        self._client = httpx.AsyncClient(base_url=self._base, timeout=12.0)

    async def connect(self, *_args: Any, **_kwargs: Any) -> None:
        return

    async def ping(self) -> bool:
        try:
            r = await self._client.get("/health", timeout=2.0)
            return r.status_code == 200
        except Exception:
            return False

    async def publish(self, queue_name: str, payload: Dict[str, Any]) -> None:
        await self._client.post("/mq/publish", json={"queue": queue_name, "payload": payload})

    async def consume(
        self, queue_name: str, callback: Callable[[Dict[str, Any]], Awaitable[None]]
    ) -> None:
        while True:
            try:
                r = await self._client.get(
                    "/mq/consume", params={"queue": queue_name, "timeout": 5.0}, timeout=8.0
                )
                if r.status_code == 200:
                    for item in r.json().get("messages", []):
                        await callback(item)
            except asyncio.CancelledError:
                raise
            except Exception:
                await asyncio.sleep(0.5)

    async def close(self) -> None:
        await self._client.aclose()


def build_infra_adapters(mode_hint: Optional[str] = None) -> Tuple[str, Any, Any]:
    """Construit `(backend_mode, state_store, broker)` selon `BACKEND_MODE` et les variables `.env`."""
    mode = (mode_hint or os.getenv("BACKEND_MODE", "auto")).strip().lower()
    if mode == "docker":
        return "docker", RedisStateStoreAdapter(_build_redis_url()), RabbitMQBrokerAdapter(_build_rabbitmq_url())
    if mode == "local":
        broker_url = os.getenv("LOCAL_BROKER_URL", "http://127.0.0.1:8003")
        return "local", LocalHTTPStateStoreAdapter(broker_url), LocalHTTPBrokerAdapter(broker_url)
    if mode == "standalone":
        return "standalone", StandaloneStateStore(), StandaloneBroker()

    # Mode `auto` : privilégie Redis/RabbitMQ si configurés dans `.env`, sinon broker local, sinon standalone
    if os.getenv("REDIS_URL") or os.getenv("REDIS_HOST"):
        return "auto-docker", RedisStateStoreAdapter(_build_redis_url()), RabbitMQBrokerAdapter(_build_rabbitmq_url())

    broker_url = os.getenv("LOCAL_BROKER_URL", "http://127.0.0.1:8003")
    return "auto", LocalHTTPStateStoreAdapter(broker_url), LocalHTTPBrokerAdapter(broker_url)


# =============================================================================
# Orchestrateur JunctionManager
# =============================================================================
class JunctionManager:
    """Gère les 15 nœuds d'Agadir, leurs machines à états, heartbeats, verrous et pannes."""

    def __init__(
        self,
        network_path: Optional[Path] = None,
        state_store: Any = None,
        broker: Any = None,
        backend_mode: Optional[str] = None,
    ) -> None:
        team_mode = os.getenv("TEAM_INTEGRATION") == "1"
        self.network_path = self._resolve_network_path(network_path)
        with self.network_path.open("r", encoding="utf-8") as fh:
            self.network = json.load(fh)

        self.raw_nodes: List[Dict[str, Any]] = list(self.network["nodes"])
        self.raw_edges: List[Dict[str, Any]] = list(self.network["edges"])
        self.nodes_by_id: Dict[str, Dict[str, Any]] = {n["id"]: n for n in self.raw_nodes}
        self.node_ids: List[str] = [n["id"] for n in self.raw_nodes]

        self.machines: Dict[str, NodeMachine] = {}
        for n in self.raw_nodes:
            ntype = NodeType(n["node_type"])
            self.machines[n["id"]] = NodeMachine(
                node_id=n["id"],
                name=n["name"],
                node_type=ntype,
                spat_cycle_s=int(n.get("spat_cycle_s", 24)),
                spat_offset_s=int(n.get("spat_offset_s", 0)),
            )

        self.state_lock = asyncio.Lock()
        self._injected_infra = (state_store is not None) or (broker is not None)
        if state_store is not None and broker is not None:
            self.backend_mode = backend_mode or "injected"
            self.state_store = state_store
            self.broker = broker
        else:
            self.backend_mode, self.state_store, self.broker = build_infra_adapters(
                backend_mode or ("docker" if team_mode else None)
            )
        self.team_integration = TeamIntegration(self, _build_rabbitmq_url()) if team_mode else None
        if self.team_integration:
            self.backend_mode = "integrated"

        self.heartbeat_mgr = HeartbeatManager(
            machines=self.machines,
            state_store=self.state_store,
            state_lock=self.state_lock,
            node_state_builder=self._build_node_state_json,
        )
        self.failure_mgr = FailureManager(
            machines=self.machines,
            heartbeat_mgr=self.heartbeat_mgr,
            state_lock=self.state_lock,
            event_publisher=self._push_event,
            on_status_change=self._notify_team_status,
        )

        self.commands_processed_total: int = 0
        self.agent_alerts_local: int = 0
        self.started_at: float = time.time()
        self._cmd_task: Optional[asyncio.Task[Any]] = None
        self._standalone_sim_task: Optional[asyncio.Task[Any]] = None

    @staticmethod
    def _resolve_network_path(explicit: Optional[Path]) -> Path:
        if explicit and explicit.is_file():
            return explicit
        env_p = os.getenv("NETWORK_PATH")
        if env_p and Path(env_p).is_file():
            return Path(env_p)
        here = Path(__file__).resolve().parent
        candidates = [
            here / "agadir_network.json",
            here / "agadir_nodes.json",
            Path("/app/shared/agadir_network.json"),
            here.parent / "shared" / "agadir_network.json",
        ]
        for c in candidates:
            if c.is_file():
                return c
        raise FileNotFoundError(f"Fichier topologie Agadir introuvable (vérifié: {candidates})")

    def _build_node_state_json(self, node_id: str, now: Optional[float] = None) -> str:
        machine = self.machines[node_id]
        spat_phase, rem_s, preempted = machine.compute_spat(now)
        return json.dumps(
            {
                "node_id": node_id,
                "status": NodeStatus.CRASHED.value if machine.is_crashed else NodeStatus.ONLINE.value,
                "light_state": machine.state.value,
                "spat_phase": spat_phase.value,
                "phase_remaining_s": rem_s,
                "preempted": preempted,
                "ambulance_id": machine.owner_ambulance,
                "agent_alert": machine.agent_alert,
                "updated_at": round(time.time() if now is None else now, 3),
            },
            ensure_ascii=False,
        )

    async def _push_event(
        self,
        event_type: str,
        severity: str,
        node_id: str,
        message: str,
        ambulance_id: Optional[str] = None,
    ) -> None:
        now = time.time()
        event = {
            "ts": datetime.fromtimestamp(now, tz=timezone.utc).strftime("%H:%M:%S"),
            "epoch": round(now, 3),
            "service": "junction-service",
            "queue": CORRIDOR_COMMANDS_QUEUE if event_type in ("GREEN_WAVE", "FLUSHING", "AGENT_ALERT") else "system.events",
            "type": event_type,
            "severity": severity,
            "node_id": node_id,
            "ambulance_id": ambulance_id,
            "message": message,
        }
        try:
            await self.state_store.lpush_trim(
                "events:recent", json.dumps(event, ensure_ascii=False), max_len=MAX_RECENT_EVENTS
            )
        except Exception as exc:
            logger.debug("Impossible de publier l'événement %s : %s", event_type, exc)

    async def get_recent_events(self, limit: int = 50) -> List[Dict[str, Any]]:
        """Retourne les derniers événements RabbitMQ/système stockés dans Redis (`events:recent`)."""
        capped = max(1, min(int(limit), MAX_RECENT_EVENTS))
        try:
            raw_items = await self.state_store.lrange("events:recent", 0, capped - 1)
        except Exception:
            return []
        parsed: List[Dict[str, Any]] = []
        for item in raw_items:
            try:
                obj = json.loads(item)
                if isinstance(obj, dict):
                    parsed.append(obj)
            except (json.JSONDecodeError, TypeError):
                continue
        return parsed

    async def start(self) -> None:
        """Démarre la connexion infra, les heartbeats 1s et le consommateur RabbitMQ."""
        self.started_at = time.time()

        # En mode `auto` / `auto-docker`, si l'infra externe n'est pas joignable -> repli `standalone`
        if self.backend_mode in ("auto", "auto-docker"):
            ok = await self.state_store.ping()
            if not ok:
                logger.info(
                    "Aucun serveur Redis/broker détecté -> démarrage en mode STANDALONE autonome."
                )
                await self.state_store.close()
                await self.broker.close()
                self.backend_mode = "standalone"
                self.state_store = StandaloneStateStore()
                self.broker = StandaloneBroker()
                self.heartbeat_mgr.set_store(self.state_store)
            else:
                self.backend_mode = "docker" if self.backend_mode == "auto-docker" else "local"

        if await self.state_store.ping():
            await self.state_store.set("metrics:agent_alerts_count", "0", nx=True)
            await self.heartbeat_mgr.publish_once()

        self.heartbeat_mgr.start()
        if self.team_integration:
            self._cmd_task = asyncio.create_task(self.team_integration.run(), name="team_integration")
        else:
            try:
                await self.broker.connect(retries=3 if not self._injected_infra else 1, delay=0.5)
            except Exception as exc:
                logger.warning("Connexion broker différée à la boucle consommateur : %s", exc)
            self._cmd_task = asyncio.create_task(
                self.broker.consume(CORRIDOR_COMMANDS_QUEUE, self.handle_corridor_command),
                name="junction_corridor_consumer",
            )

        # En mode standalone (sans iot-simulator), génère une congestion urbaine réaliste
        if self.backend_mode == "standalone":
            await self._seed_standalone_traffic()
            self._standalone_sim_task = asyncio.create_task(
                self._standalone_traffic_loop(), name="standalone_traffic_loop"
            )

    async def stop(self) -> None:
        await self.heartbeat_mgr.stop()
        for task in (self._cmd_task, self._standalone_sim_task):
            if task is not None:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        self._cmd_task = None
        self._standalone_sim_task = None
        if not self._injected_infra:
            for res in (self.broker, self.state_store):
                try:
                    await res.close()
                except Exception:
                    pass

    async def _seed_standalone_traffic(self) -> None:
        mapping: Dict[str, str] = {}
        for e in self.raw_edges:
            mapping[f"congestion:{e['from']}:{e['to']}"] = f"{random.uniform(18.0, 42.0):.1f}"
        for nid in self.node_ids:
            mapping[f"queue:{nid}"] = str(random.randint(3, 10))
        await self.state_store.mset(mapping)

    async def _standalone_traffic_loop(self) -> None:
        while True:
            try:
                await asyncio.sleep(2.0)
                mapping: Dict[str, str] = {}
                now = time.time()
                for nid, m in self.machines.items():
                    phase, _, _ = m.compute_spat(now)
                    cur_q = int(await self.state_store.get(f"queue:{nid}") or 5)
                    if phase.value in ("AMBER_FLUSHING", "PREEMPT_GREEN"):
                        cur_q = max(0, cur_q - 4)
                    elif phase.value == "RED":
                        cur_q = min(24, cur_q + random.randint(1, 2))
                    else:
                        cur_q = max(1, cur_q - 1)
                    mapping[f"queue:{nid}"] = str(cur_q)
                await self.state_store.mset(mapping)
            except asyncio.CancelledError:
                raise
            except Exception:
                pass

    async def broker_ready(self) -> bool:
        if self.team_integration:
            return self.team_integration.ready
        return await self.broker.ping()

    async def _notify_team_status(self, node_ids: Optional[List[str]] = None) -> None:
        if self.team_integration:
            await self.team_integration.publish_status_now(node_ids)

    async def forward_gps_telemetry(self, payload: Dict[str, Any]) -> bool:
        if not self.team_integration:
            return False
        return await self.team_integration.publish_gps(payload)

    async def handle_corridor_command(
        self, payload: Dict[str, Any], *, hold_s: Optional[int] = None,
    ) -> Dict[str, Any]:
        """
        Traite une commande issue de la file RabbitMQ `corridor.commands` (ou du REST `/command`).
        Applique la machine à états et maintient le verrou distribué Redis `mutex:{node_id}`.
        """
        raw_cmd = payload.get("command") or payload.get("state")
        node_id = payload.get("node_id")
        ambulance_id = payload.get("ambulance_id")
        try:
            priority = int(payload.get("priority", 2))
        except (TypeError, ValueError):
            priority = 2

        if not raw_cmd or not node_id or node_id not in self.machines:
            return {"accepted": False, "reason": "unknown_node_or_command"}

        command = str(raw_cmd).strip().upper()
        self.commands_processed_total += 1
        machine = self.machines[node_id]

        async with self.state_lock:
            if machine.is_crashed:
                return {"accepted": False, "reason": "node_crashed"}

            # Vérifie un éventuel verrou Redis externe posé par le Routing Coordinator (P1 > P2)
            if machine.is_signalized and command in ("GREEN_WAVE", "FLUSHING"):
                raw_lock = await self.state_store.get(f"mutex:{node_id}")
                if raw_lock:
                    try:
                        lk = json.loads(raw_lock)
                        if (
                            isinstance(lk, dict)
                            and lk.get("ambulance_id")
                            and lk.get("ambulance_id") != ambulance_id
                            and int(lk.get("priority", 2)) < priority
                        ):
                            return {"accepted": False, "reason": "redis_mutex_p1_protected"}
                    except (json.JSONDecodeError, ValueError, TypeError):
                        pass

            result = machine.apply_command(
                command, ambulance_id=ambulance_id, priority=priority, hold_s=hold_s,
            )
            if not result["accepted"]:
                return result

            # Synchronise le verrou Mutex et l'état du nœud dans Redis
            if machine.is_signalized:
                if command in ("GREEN_WAVE", "FLUSHING"):
                    lock_payload = json.dumps(
                        {
                            "ambulance_id": ambulance_id,
                            "priority": priority,
                            "acquired_at": round(time.time(), 3),
                        },
                        ensure_ascii=False,
                    )
                    await self.state_store.set(f"mutex:{node_id}", lock_payload, ex=hold_s or MUTEX_TTL_S)
                elif command == "NORMAL":
                    await self.state_store.delete(f"mutex:{node_id}")

            await self.state_store.set(
                f"node_state:{node_id}", self._build_node_state_json(node_id)
            )

        ev_type = result.get("event_type")
        if ev_type == "AGENT_ALERT":
            self.agent_alerts_local += 1
            await self.state_store.incr("metrics:agent_alerts_count", 1)
            await self._push_event(
                "AGENT_ALERT",
                "warning",
                node_id,
                f"Alerte Agent de Circulation envoyée au {machine.name} ({ambulance_id or 'SAMU'})",
                ambulance_id=ambulance_id,
            )
        elif ev_type in ("GREEN_WAVE", "FLUSHING"):
            label = (
                "Onde Verte (Feu Vert verrouillé)"
                if ev_type == "GREEN_WAVE"
                else "Pré-vidage (Feu Orange 2 sauts avant)"
            )
            await self._push_event(
                str(ev_type),
                "success" if ev_type == "GREEN_WAVE" else "info",
                node_id,
                f"{label} au {machine.name} pour {ambulance_id or 'urgence'} (P{priority})",
                ambulance_id=ambulance_id,
            )

        return result

    async def get_nodes_snapshot(self) -> NodesResponse:
        """Retourne l'état complet des 15 nœuds et 56 arêtes en 1 MGET + 1 MTTL groupé."""
        now = time.time()
        n_nodes = len(self.node_ids)
        n_edges = len(self.raw_edges)

        hb_keys = [f"heartbeat:{nid}" for nid in self.node_ids]
        mutex_keys = [f"mutex:{nid}" for nid in self.node_ids]
        queue_keys = [f"queue:{nid}" for nid in self.node_ids]
        cong_keys = [f"congestion:{e['from']}:{e['to']}" for e in self.raw_edges]
        bhns_keys = [f"bhns_busy:{e['from']}:{e['to']}" for e in self.raw_edges]

        all_vals = await self.state_store.mget(
            hb_keys + mutex_keys + queue_keys + cong_keys + bhns_keys + ["metrics:agent_alerts_count"]
        )
        ttls_map = await self.heartbeat_mgr.read_all_ttls()

        hb_vals = all_vals[0:n_nodes]
        mutex_vals = all_vals[n_nodes : 2 * n_nodes]
        queue_vals = all_vals[2 * n_nodes : 3 * n_nodes]
        cong_vals = all_vals[3 * n_nodes : 3 * n_nodes + n_edges]
        bhns_vals = all_vals[3 * n_nodes + n_edges : 3 * n_nodes + 2 * n_edges]
        raw_alerts = all_vals[-1]

        edges_out: List[EdgeView] = []
        incoming_by_node: Dict[str, List[float]] = {nid: [] for nid in self.node_ids}

        for idx, edge in enumerate(self.raw_edges):
            try:
                cong = round(float(cong_vals[idx]), 1) if cong_vals[idx] is not None else 0.0
            except (TypeError, ValueError):
                cong = 0.0
            incoming_by_node[edge["to"]].append(cong)
            edges_out.append(
                EdgeView(
                    **{
                        "from": edge["from"],
                        "to": edge["to"],
                        "street_name": edge["street_name"],
                        "distance_m": int(edge["distance_m"]),
                        "base_time_s": int(edge["base_time_s"]),
                        "is_bhns_corridor": bool(edge.get("is_bhns_corridor", False)),
                        "congestion": cong,
                        "bhns_busy": bhns_vals[idx] is not None,
                    }
                )
            )

        nodes_out: List[NodeView] = []
        online_count = 0
        preempted_count = 0

        async with self.state_lock:
            for idx, nid in enumerate(self.node_ids):
                raw_n = self.nodes_by_id[nid]
                machine = self.machines[nid]
                spat_phase, rem_s, preempted = machine.compute_spat(now)
                alive = (not machine.is_crashed) and (hb_vals[idx] is not None)
                if alive:
                    online_count += 1
                if preempted and not machine.is_crashed:
                    preempted_count += 1

                lock_owner: Optional[str] = None
                lock_priority: Optional[int] = None
                if mutex_vals[idx]:
                    try:
                        parsed_lk = json.loads(mutex_vals[idx])
                        if isinstance(parsed_lk, dict):
                            lock_owner = parsed_lk.get("ambulance_id")
                            if parsed_lk.get("priority") is not None:
                                lock_priority = int(parsed_lk["priority"])
                    except (json.JSONDecodeError, ValueError, TypeError):
                        pass

                try:
                    q_veh = int(float(queue_vals[idx])) if queue_vals[idx] is not None else 0
                except (TypeError, ValueError):
                    q_veh = 0

                inc_list = incoming_by_node.get(nid) or [0.0]
                avg_inc = round(sum(inc_list) / len(inc_list), 1)

                nodes_out.append(
                    NodeView(
                        id=nid,
                        name=raw_n["name"],
                        district=raw_n.get("district", "Agadir"),
                        lat=float(raw_n["lat"]),
                        lng=float(raw_n["lng"]),
                        node_type=raw_n["node_type"],
                        role=raw_n.get("role", "JUNCTION"),
                        surge_zone=bool(raw_n.get("surge_zone", False)),
                        status=NodeStatus.CRASHED.value if machine.is_crashed else NodeStatus.ONLINE.value,
                        light_state=machine.state.value,
                        spat_phase=spat_phase.value,
                        phase_remaining_s=rem_s,
                        spat_cycle_s=machine.spat_cycle_s,
                        preempted=preempted,
                        queue_vehicles=0 if machine.is_crashed else q_veh,
                        heartbeat_alive=alive,
                        heartbeat_ttl=ttls_map.get(nid, 0) if alive else 0,
                        lock_owner=lock_owner,
                        lock_priority=lock_priority,
                        agent_alert=machine.agent_alert and (not machine.is_crashed),
                        incoming_congestion=avg_inc,
                        crashed_at=machine.crashed_at,
                        recent_transitions=machine.get_recent_transitions(limit=8),
                    )
                )

        try:
            alerts_cnt = int(raw_alerts) if raw_alerts is not None else self.agent_alerts_local
        except (TypeError, ValueError):
            alerts_cnt = self.agent_alerts_local

        return NodesResponse(
            nodes=nodes_out,
            edges=edges_out,
            online_count=online_count,
            total_count=n_nodes,
            crashed_count=n_nodes - online_count,
            preempted_count=preempted_count,
            agent_alerts_count=alerts_cnt,
            backend_mode=self.backend_mode,
        )

    async def get_single_node(self, node_id: str) -> NodeView:
        if node_id not in self.machines:
            raise KeyError(f"Carrefour inconnu : {node_id}")
        snap = await self.get_nodes_snapshot()
        for n in snap.nodes:
            if n.id == node_id:
                return n
        raise KeyError(node_id)

    async def reset_all(self) -> int:
        """Réinitialise les 15 nœuds, efface tous les verrous Mutex et remet les alertes à zéro."""
        self.agent_alerts_local = 0
        mutex_keys = [f"mutex:{nid}" for nid in self.node_ids]
        await self.state_store.delete(*mutex_keys)
        await self.state_store.set("metrics:agent_alerts_count", "0")
        await self.failure_mgr.recover_all()
        await self._push_event(
            "JUNCTION_RESET",
            "info",
            "SYSTEM",
            f"Réinitialisation des {len(self.node_ids)} contrôleurs d'Agadir (tous ONLINE).",
        )
        return len(self.node_ids)

    def get_state_counts(self) -> Dict[str, int]:
        counts: Dict[str, int] = {}
        for m in self.machines.values():
            key = m.state.value
            counts[key] = counts.get(key, 0) + 1
        return counts
