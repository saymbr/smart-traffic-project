"""Central configuration. Every value can be overridden by an environment variable
(see .env.example at the repository root). Other modules read `config.X` at run time,
so tests can monkeypatch these values."""
import os
from pathlib import Path

BASE_DIR = Path(__file__).parent
GRAPH_FILE = Path(os.getenv("GRAPH_FILE", BASE_DIR / "graph_data.json"))

# --- Redis -------------------------------------------------------------------
REDIS_HOST = os.getenv("REDIS_HOST", "localhost")
REDIS_PORT = int(os.getenv("REDIS_PORT", "6379"))
REDIS_TIMEOUT_S = float(os.getenv("REDIS_TIMEOUT_S", "2"))
LOCK_TTL_S = int(os.getenv("LOCK_TTL_S", "60"))          # lifetime of a segment lock
LOCK_KEY_PREFIX = "lock:segment:"

# --- RabbitMQ ----------------------------------------------------------------
RABBITMQ_HOST = os.getenv("RABBITMQ_HOST", "localhost")
RABBITMQ_PORT = os.getenv("RABBITMQ_PORT", "5672")
RABBITMQ_USER = os.getenv("RABBITMQ_USER", "guest")
RABBITMQ_PASSWORD = os.getenv("RABBITMQ_PASSWORD", "guest")
RABBITMQ_URL = os.getenv(
    "RABBITMQ_URL",
    f"amqp://{RABBITMQ_USER}:{RABBITMQ_PASSWORD}@{RABBITMQ_HOST}:{RABBITMQ_PORT}/",
)
EXCHANGE = os.getenv("RABBITMQ_EXCHANGE", "traffic.events")   # topic exchange
QUEUE = os.getenv("ROUTING_QUEUE", "routing.inbox")
RK_GPS = os.getenv("RK_GPS", "ambulance.gps")
RK_TRAFFIC = os.getenv("RK_TRAFFIC", "traffic.update")
RK_STATUS = os.getenv("RK_STATUS", "carrefour.status")
RK_COMMAND_PREFIX = os.getenv("RK_COMMAND_PREFIX", "carrefour.command")  # + ".<carrefour_id>"

# --- Routing -----------------------------------------------------------------
AVG_SPEED_KMH = float(os.getenv("AVG_SPEED_KMH", "30"))        # normal urban road
BHNS_SPEED_KMH = float(os.getenv("BHNS_SPEED_KMH", "50"))      # dedicated BHNS lane
ROAD_DETOUR_FACTOR = float(os.getenv("ROAD_DETOUR_FACTOR", "1.25"))
CONGESTION_WEIGHT = float(os.getenv("CONGESTION_WEIGHT", "3.0"))
CONGESTION_BLOCK_THRESHOLD = float(os.getenv("CONGESTION_BLOCK_THRESHOLD", "0.8"))
OFF_ROUTE_RADIUS_KM = float(os.getenv("OFF_ROUTE_RADIUS_KM", "0.35"))
MAX_PLAN_ATTEMPTS = int(os.getenv("MAX_PLAN_ATTEMPTS", "4"))

# --- Carrefours --------------------------------------------------------------
HEARTBEAT_TIMEOUT_S = float(os.getenv("HEARTBEAT_TIMEOUT_S", "15"))
COMMAND_DURATION_S = int(os.getenv("COMMAND_DURATION_S", "30"))
HOUSEKEEPING_INTERVAL_S = float(os.getenv("HOUSEKEEPING_INTERVAL_S", "5"))
