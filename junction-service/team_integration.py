"""RabbitMQ and topology adapter for the coordinator and IoT branches."""

import asyncio
import json
import logging
import math
import os

import aio_pika

from agadir_topology import segment_id

logger = logging.getLogger("junction-service.integration")
SENSOR_SEGMENTS = {"SOUK001": segment_id("N03_SOUK_EL_HAD", "N08_RP_SALAM")}
BHNS_SEGMENTS = {
    "BHNS001": segment_id("N05_MARINA_CORNICHE", "N11_AMALWAY_CENTRE"),
    "BHNS002": segment_id("N11_AMALWAY_CENTRE", "N03_SOUK_EL_HAD"),
    "BHNS003": segment_id("N03_SOUK_EL_HAD", "N08_RP_SALAM"),
    "BHNS004": segment_id("N08_RP_SALAM", "N02_DAKHLA"),
}
IOT_QUEUES = ("iot.gps", "iot.traffic", "corridor.commands")


def bounded_number(value, minimum: float, maximum: float) -> float:
    number = float(value)
    if not math.isfinite(number) or not minimum <= number <= maximum:
        raise ValueError("number outside expected range")
    return number


class TeamIntegration:
    def __init__(self, manager, amqp_url: str):
        self.manager = manager
        self.amqp_url = amqp_url
        self.exchange_name = os.getenv("RABBITMQ_EXCHANGE", "traffic.events")
        self.command_prefix = os.getenv("RK_COMMAND_PREFIX", "carrefour.command")
        self.routing_keys = {
            "gps": os.getenv("RK_GPS", "ambulance.gps"),
            "traffic": os.getenv("RK_TRAFFIC", "traffic.update"),
            "status": os.getenv("RK_STATUS", "carrefour.status"),
        }
        self.segment_edges = {}
        for edge in manager.raw_edges:
            start, end = edge["from"], edge["to"]
            self.segment_edges.setdefault(segment_id(start, end), []).append(f"{start}:{end}")
        self.connection = None
        self._exchange = None
        self.status_published = False
        self._status_event = asyncio.Event()
        self._ewma_congestion = {}

    @property
    def ready(self) -> bool:
        return self.status_published and self.connection is not None and self.connection.connected.is_set()

    def notify_status_change(self) -> None:
        self._status_event.set()

    async def publish_status_now(self, node_ids=None) -> bool:
        """Pousse immédiatement l'état DOWN/OK sur RabbitMQ sans attendre la boucle périodique."""
        self._status_event.set()
        exchange = self._exchange
        if exchange is None or self.connection is None or not self.connection.connected.is_set():
            return False
        async with self.manager.state_lock:
            targets = node_ids if node_ids is not None else list(self.manager.machines.keys())
            statuses = [
                {"carrefour_id": nid, "status": "DOWN" if self.manager.machines[nid].is_crashed else "OK"}
                for nid in targets
                if nid in self.manager.machines
            ]
        try:
            for status in statuses:
                await asyncio.wait_for(
                    exchange.publish(
                        aio_pika.Message(
                            json.dumps(status, allow_nan=False).encode(),
                            content_type="application/json",
                        ),
                        routing_key=self.routing_keys["status"],
                    ),
                    timeout=1.5,
                )
            return True
        except Exception as exc:
            logger.warning("Immediate carrefour status publish failed: %s", exc)
            return False

    async def publish_gps(self, payload: dict) -> bool:
        """Transmet la position GPS d'une ambulance active au Routing Coordinator."""
        exchange = self._exchange
        if exchange is None or self.connection is None or not self.connection.connected.is_set():
            return False
        ambulance = payload.get("ambulance_id")
        if not isinstance(ambulance, str) or not ambulance:
            raise ValueError("invalid ambulance ID")
        raw_priority = str(payload.get("priority", "P1")).upper()
        priority = {"P1": "P1", "P2": "P2", "URGENCE": "P1", "NORMALE": "P2"}.get(raw_priority)
        if not priority:
            raise ValueError("invalid priority")
        message = {
            "ambulance_id": ambulance,
            "lat": bounded_number(payload["lat"], -90, 90),
            "lon": bounded_number(payload["lon"], -180, 180),
            "speed_kmh": bounded_number(payload.get("speed_kmh", 60.0), 0, math.inf),
            "priority": priority,
        }
        try:
            await asyncio.wait_for(
                exchange.publish(
                    aio_pika.Message(
                        json.dumps(message, allow_nan=False).encode(),
                        content_type="application/json",
                    ),
                    routing_key=self.routing_keys["gps"],
                ),
                timeout=1.5,
            )
            return True
        except Exception as exc:
            logger.warning("GPS publish failed for %s: %s", ambulance, exc)
            return False

    async def run(self) -> None:
        while True:
            try:
                self.connection = await aio_pika.connect_robust(
                    self.amqp_url, timeout=5, fail_fast=True, reconnect_interval=2
                )
                connection = self.connection
                async with connection:
                    channel = await connection.channel()
                    await channel.set_qos(prefetch_count=1)
                    exchange = await channel.declare_exchange(
                        self.exchange_name, aio_pika.ExchangeType.TOPIC, durable=True
                    )
                    self._exchange = exchange
                    commands = await channel.declare_queue(
                        "junction.coordinator.commands", durable=True
                    )
                    await commands.bind(exchange, routing_key=f"{self.command_prefix}.*")

                    async def publish(topic, payload):
                        await exchange.publish(
                            aio_pika.Message(
                                json.dumps(payload, allow_nan=False).encode(),
                                content_type="application/json",
                            ),
                            routing_key=self.routing_keys[topic],
                        )

                    async def receive(message):
                        try:
                            payload = json.loads(message.body)
                            if not isinstance(payload, dict):
                                raise ValueError("expected a JSON object")
                            await self.handle_message(message.routing_key, payload, publish)
                        except (KeyError, TypeError, ValueError) as exc:
                            logger.warning("Invalid message on %s: %s", message.routing_key, exc)
                            await message.reject(requeue=False)
                        except Exception:
                            logger.exception("Could not process %s", message.routing_key)
                            await asyncio.sleep(1)
                            await message.reject(requeue=True)
                        else:
                            await message.ack()

                    await commands.consume(receive)
                    for name in IOT_QUEUES:
                        queue = await channel.declare_queue(name, durable=True)
                        await queue.consume(receive)

                    while True:
                        await connection.ready()
                        self._status_event.clear()
                        await self.publish_status(publish)
                        self.status_published = True
                        try:
                            await asyncio.wait_for(self._status_event.wait(), timeout=2.0)
                        except asyncio.TimeoutError:
                            pass
            except Exception as exc:
                logger.warning("Team broker unavailable: %s", exc)
            finally:
                self.status_published = False
                self._exchange = None
                self.connection = None
            await asyncio.sleep(2)

    async def publish_status(self, publish) -> None:
        async with self.manager.state_lock:
            statuses = [
                {"carrefour_id": node.node_id, "status": "DOWN" if node.is_crashed else "OK"}
                for node in self.manager.machines.values()
            ]
        for status in statuses:
            await publish("status", status)

    async def handle_message(self, key: str, payload: dict, publish) -> None:
        if key == "iot.gps":
            ambulance = payload["ambulance_id"]
            if not isinstance(ambulance, str) or not ambulance:
                raise ValueError("invalid ambulance ID")
            await publish("gps", {
                "ambulance_id": ambulance,
                "lat": bounded_number(payload["latitude"], -90, 90),
                "lon": bounded_number(payload["longitude"], -180, 180),
                "speed_kmh": bounded_number(payload["speed"], 0, math.inf),
                "priority": {"urgence": "P1", "normale": "P2"}[payload["priority"]],
            })
        elif key == "iot.traffic":
            segment = SENSOR_SEGMENTS[payload["sensor_id"]]
            raw_cong = bounded_number(payload["congestion_percentage"], 0, 100)
            prev = self._ewma_congestion.get(segment)
            congestion = round(raw_cong if prev is None else (0.80 * prev + 0.20 * raw_cong), 1)
            self._ewma_congestion[segment] = congestion
            await self.manager.state_store.mset({
                f"congestion:{edge}": str(congestion) for edge in self.segment_edges[segment]
            })
            await publish("traffic", {"segment_id": segment, "congestion": congestion / 100})
        elif key == "corridor.commands":
            segment = BHNS_SEGMENTS[payload["segment_id"]]
            occupied = payload["occupied"]
            if not isinstance(occupied, bool) or not isinstance(payload["bus_ids"], list):
                raise ValueError("invalid bus occupancy")
            for edge in self.segment_edges[segment]:
                state_key = f"bhns_busy:{edge}"
                if occupied:
                    await self.manager.state_store.set(state_key, "1", ex=12)
                else:
                    await self.manager.state_store.delete(state_key)
        elif key.startswith(f"{self.command_prefix}."):
            node_id = payload["carrefour_id"]
            if key != f"{self.command_prefix}.{node_id}" or node_id not in self.manager.machines:
                raise ValueError("command target does not match the graph and routing key")
            command = {"GREEN_PRIORITY": "GREEN_WAVE", "RESET": "NORMAL"}[payload["action"]]
            priority = {"P1": 1, "P2": 2}[payload["priority"]]
            ambulance_id = payload["ambulance_id"]
            if not isinstance(ambulance_id, str) or not ambulance_id:
                raise ValueError("invalid ambulance ID")
            hold_s = None
            if command == "GREEN_WAVE":
                eta_s = bounded_number(payload["eta_s"], 0, math.inf)
                duration_s = bounded_number(payload["duration_s"], 1, math.inf)
                hold_s = math.ceil(eta_s + duration_s)
            await self.manager.handle_corridor_command({
                "node_id": node_id, "command": command, "priority": priority,
                "ambulance_id": ambulance_id,
            }, hold_s=hold_s)
