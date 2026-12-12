# Smart Ambulance Routing: Agadir

An intelligent system that computes the best route for an ambulance (Dijkstra's algorithm), avoids congested areas, reserves BHNS segments with Redis distributed locks, and prepares the traffic lights along its path.

## How it works

Ambulances lose precious time in traffic. This system receives the ambulance's GPS position and live traffic data, finds the lowest-cost route across the 15 intersections of Agadir, and sends commands to the intersections so the lights are ready before the ambulance arrives. When two ambulances compete for the same BHNS segment, a priority rule (P1 critical, P2 important) decides who gets exclusive access.

## Architecture

| Container | Owner | Role |
|---|---|---|
| routing-coordinator | Amabraa Said | Routing, P1/P2 priorities, commands to intersections |
| redis | Amabraa Said | Distributed locks on BHNS segments |
| rabbitmq | Ayoub Chafiki | Message bus |
| iot-simulator | Ayoub Chafiki | GPS, traffic and BHNS simulation |
| carrefours | Ayoub Bichou | Executes traffic light commands |
| dashboard | Ayoub Bichou | Real-time visualization |

Message formats, REST endpoints, failure handling and design decisions are documented in [ARCHITECTURE.md](ARCHITECTURE.md).

## Tech stack

Python, FastAPI, Dijkstra's algorithm, Redis, RabbitMQ, Docker Compose.

## Quick start

```bash
git clone https://github.com/YOUR-USERNAME/smart-traffic-project.git
cd smart-traffic-project
cp .env.example .env
docker compose up --build
```

- Routing API (Swagger): http://localhost:8000/docs
- RabbitMQ management UI: http://localhost:15672 (guest / guest)
- Dashboard: http://localhost:8501

To run only the routing part (while the other services are not merged yet):

```bash
docker compose up --build redis rabbitmq routing-coordinator
```

## Example

Request a route for a critical ambulance (P1) from Souk El Had (C7) to the CHU Souss-Massa (C15):

```bash
curl -X POST http://localhost:8000/route \
  -H "Content-Type: application/json" \
  -d '{"ambulance_id":"A1","priority":"P1","origin_id":"C7","destination_id":"C15"}'
```

The response contains the path, estimated time, locked BHNS segments and the number of commands sent to the intersections.

## Tests

```bash
cd routing-coordinator
pip install -r requirements-dev.txt
pytest
```

## Project structure

```
routing-coordinator/   brain of the system (FastAPI, Dijkstra, Redis locks)
iot-simulator/         GPS / traffic / BHNS simulators
carrefours/            smart intersections
dashboard/             real-time dashboard
docker-compose.yml     starts the 6 containers
ARCHITECTURE.md        contracts and technical decisions
```

## Team

- **Amabraa Said**: project lead, routing coordinator and Redis
- **Ayoub Chafiki**: IoT, GPS, traffic and RabbitMQ
- **Ayoub Bichou**: intersections, dashboard and tests

## Git workflow

- One branch per ticket, named with the Jira key (for example `SAR-12-dijkstra`).
- Open a pull request into `main` and get one review before merging.
- Only the project lead edits the root `docker-compose.yml` and `ARCHITECTURE.md`.
