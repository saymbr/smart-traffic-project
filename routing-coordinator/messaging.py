"""RabbitMQ: consumes GPS / traffic / carrefour-status events and publishes carrefour commands.

Topology (all names configurable in config.py / .env):
  exchange  traffic.events          (topic, durable)
  queue     routing.inbox           bound to: ambulance.gps, traffic.update, carrefour.status
  commands  routing key carrefour.command.<carrefour_id>

The service starts even if RabbitMQ is down: the connection is retried in the background.
"""
import asyncio
import json
import logging
from typing import Awaitable, Callable, Optional

import aio_pika
from pydantic import ValidationError

import config
from models import CarrefourCommand, CarrefourStatus, GPSMessage, TrafficUpdate

logger = logging.getLogger("messaging")


class Messaging:
    def __init__(self) -> None:
        self.connection: Optional[aio_pika.abc.AbstractRobustConnection] = None
        self.channel = None
        self.exchange = None
        self._task: Optional[asyncio.Task] = None
        self._on_gps: Optional[Callable[[GPSMessage], Awaitable[None]]] = None
        self._on_traffic: Optional[Callable[[TrafficUpdate], Awaitable[None]]] = None
        self._on_status: Optional[Callable[[CarrefourStatus], Awaitable[None]]] = None

    def bind(self, on_gps, on_traffic, on_status) -> None:
        self._on_gps, self._on_traffic, self._on_status = on_gps, on_traffic, on_status

    @property
    def connected(self) -> bool:
        return self.connection is not None and not self.connection.is_closed

    async def start(self) -> None:
        self._task = asyncio.create_task(self._connect_with_retry())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
        if self.connection is not None:
            try:
                await self.connection.close()
            except Exception:  # noqa: BLE001
                pass

    async def _connect_with_retry(self) -> None:
        delay = 2.0
        while True:
            try:
                self.connection = await aio_pika.connect_robust(config.RABBITMQ_URL, timeout=5)
                self.channel = await self.connection.channel()
                await self.channel.set_qos(prefetch_count=50)
                self.exchange = await self.channel.declare_exchange(
                    config.EXCHANGE, aio_pika.ExchangeType.TOPIC, durable=True)
                queue = await self.channel.declare_queue(config.QUEUE, durable=True)
                for key in (config.RK_GPS, config.RK_TRAFFIC, config.RK_STATUS):
                    await queue.bind(self.exchange, routing_key=key)
                await queue.consume(self._on_message)
                logger.info("RabbitMQ connected, consuming %s", config.QUEUE)
                return
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.warning("RabbitMQ unavailable (%s), retrying in %.0fs", exc, delay)
                await asyncio.sleep(delay)
                delay = min(delay * 2, 15.0)

    async def _on_message(self, message: aio_pika.abc.AbstractIncomingMessage) -> None:
        # requeue=False: a malformed message must never loop forever (poison message).
        async with message.process(requeue=False):
            key = message.routing_key
            try:
                payload = json.loads(message.body)
                if key == config.RK_GPS and self._on_gps:
                    await self._on_gps(GPSMessage(**payload))
                elif key == config.RK_TRAFFIC and self._on_traffic:
                    await self._on_traffic(TrafficUpdate(**payload))
                elif key == config.RK_STATUS and self._on_status:
                    await self._on_status(CarrefourStatus(**payload))
                else:
                    logger.warning("message with unexpected routing key %r dropped", key)
            except (ValueError, ValidationError) as exc:
                logger.warning("invalid message on %r dropped: %s", key, exc)
            except Exception:  # noqa: BLE001
                logger.exception("error while handling message on %r", key)

    async def publish_command(self, cmd: CarrefourCommand) -> bool:
        """Send a command to one carrefour. Returns False if it could not be published."""
        if not self.connected or self.exchange is None:
            logger.warning("RabbitMQ not connected: command for %s not sent", cmd.carrefour_id)
            return False
        try:
            await self.exchange.publish(
                aio_pika.Message(
                    body=cmd.model_dump_json().encode(),
                    content_type="application/json",
                    delivery_mode=aio_pika.DeliveryMode.PERSISTENT,
                    expiration=max(config.COMMAND_DURATION_S, 1),  # a stale command is useless
                ),
                routing_key=f"{config.RK_COMMAND_PREFIX}.{cmd.carrefour_id}",
            )
            return True
        except Exception as exc:  # noqa: BLE001
            logger.warning("publishing command to %s failed: %s", cmd.carrefour_id, exc)
            return False
