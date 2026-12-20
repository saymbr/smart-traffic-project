# Smart Ambulance Routing — Agadir GreenWave & BHNS Amalway

Distributed microservices platform for real-time SAMU emergency preemption ("Onde Verte") and Amalway BHNS corridor management across 15 intersections in Agadir (10 smart traffic lights + 5 unsignalized roundabouts).

## Architecture

| Service | Owner | Branch | Port(s) | Role |
|---|---|---|---|---|
| `routing-coordinator` | Said Amabraa | `main` | `8000` | Weighted Dijkstra routing, P1/P2 Lua Redis locks, fault rerouting |
| `iot-simulator` (`iot-gps`, `iot-traffic`, `iot-bhns`) | Ayoub Chafiki | `Ayoub_tache` | AMQP workers | Ambulance GPS, Souk El Had traffic (`SOUK001`), BHNS occupancy |
| `junction-service` | Ayoub Bichou | `Bichoua_tache` | `8001` | 15-node Agadir SPaT FSM, Redis TTL=3s heartbeats, fault injection, `TeamIntegration` |
| `dashboard` (Nginx + Leaflet) | Ayoub Bichou | `Bichoua_tache` | `8501` | Live Agadir GreenWave map, supervision, analytics & API proxy |
| `rabbitmq` | Shared infra | — | `5672` / `15672` | Topic exchange `traffic.events` & durable IoT queues |
| `redis` | Shared infra | — | `6379` | Distributed Lua locks (`TTL 60s`), heartbeats (`TTL 3s`), shared state |

Message formats, REST endpoints, failure handling, and design decisions are documented in [ARCHITECTURE.md](ARCHITECTURE.md) and [integration/README.md](integration/README.md).

## Prerequisites

- Docker Desktop (with Docker Compose v2)
- Python 3.10+ (only if running `pytest` locally outside Docker)

## Quick Start (Full Integrated Stack)

```bash
git clone https://github.com/saymbr/smart-traffic-project.git
cd smart-traffic-project
docker compose up -d --build --wait
```

*(You can also run `docker compose -f compose.integration.yml up -d --build --wait`, or on Windows `.\integration\start.ps1 -SmokeTest`.)*

### Exposed Endpoints

- **GreenWave Dashboard:** http://localhost:8501
- **RabbitMQ Management UI:** http://localhost:15672 (`integration` / `integration-local`)
- **Routing Coordinator API (Swagger):** http://localhost:8000/docs
- **Junction Service API (Swagger):** http://localhost:8001/docs
- **Prometheus Metrics:** http://localhost:8001/metrics

### Example Route Request (P1 Emergency: Souk El Had → CHU Souss-Massa)

```bash
curl -X POST http://localhost:8000/route \
  -H "Content-Type: application/json" \
  -d '{"ambulance_id":"SAMU-1","priority":"P1","origin_id":"N03_SOUK_EL_HAD","destination_id":"N15_CHU_SOUSS_MASSA"}'
```

The response includes the computed path, ETA, locked BHNS segments, and commands dispatched to the intersections.

## Tests & Validation

```bash
# End-to-end Docker integration test (13 checks across all services)
docker compose run --rm smoke

# Junction service, fault-recovery & integration unit tests (16 tests)
pip install -r junction-service/requirements.txt pytest httpx
pytest tests -v

# Routing coordinator tests
cd routing-coordinator && pip install -r requirements-dev.txt && pytest

# IoT simulator tests (inside running container)
docker compose exec -T iot-gps python -m pytest -q
```

## Project Structure

```text
routing-coordinator/     Routing engine (FastAPI, Dijkstra, Redis Lua locks)
iot-simulator/           GPS, traffic (SOUK001) & BHNS simulators (RabbitMQ)
junction-service/        15 Agadir intersections, SPaT FSM, heartbeats & fault injection
dashboard/               GreenWave real-time Leaflet map, supervision & analytics UI
integration/             Nginx reverse proxy, smoke_test.py E2E suite & start.ps1
tests/                   Functional, fault-recovery & integration pytest suites
docs/                    Final report PDF, presentation PDF & experimental benchmarks
compose.integration.yml  Full 8-container integrated Docker Compose stack
docker-compose.yml       Default root Docker Compose stack
ARCHITECTURE.md          Contracts and distributed architecture decisions
```

## Deliverables & Experimental Results

- **Project Report (PDF):** [docs/Rapport_Projet_Agadir_GreenWave.pdf](docs/Rapport_Projet_Agadir_GreenWave.pdf)
- **Presentation (PDF):** [docs/Presentation_Agadir_GreenWave.pdf](docs/Presentation_Agadir_GreenWave.pdf)
- **Benchmark Data & Charts:** [docs/experimental_results.csv](docs/experimental_results.csv), [docs/charts/latency_vs_load.png](docs/charts/latency_vs_load.png), [docs/charts/throughput_and_recovery.png](docs/charts/throughput_and_recovery.png)

## Team

- **Said Amabraa** (`main`) — Project lead, Architecture, Routing Coordinator & Redis
- **Ayoub Chafiki** (`Ayoub_tache`) — IoT Simulators (GPS, Traffic, BHNS) & RabbitMQ
- **Ayoub Bichou** (`Bichoua_tache`) — Junction Service, GreenWave Dashboard, Integration & Tests
