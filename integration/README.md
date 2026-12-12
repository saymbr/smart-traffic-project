# Run the three task branches together

This Compose stack runs the routing coordinator from `main`, the three IoT simulators from `Ayoub_tache`, and the junction service and dashboard from the current checkout. Docker Desktop must be running in Linux container mode.

From the root of the `Bichoua_tache` checkout, start the entire 3-branch stack in one command with PowerShell:

```powershell
.\integration\start.ps1
# Or run the automated smoke test right after startup:
.\integration\start.ps1 -SmokeTest
```

This refreshes `.team-sources/` from `origin/main` (`routing-coordinator`) and `origin/Ayoub_tache` (`iot-simulator`), builds all containers, and exposes:

- **GreenWave Dashboard:** http://localhost:8501
- **RabbitMQ Management UI:** http://localhost:15672 (`integration` / `integration-local`)
- **Junction Service API:** http://localhost:8001/docs
- **Routing Coordinator API:** http://localhost:8000/docs
- **Redis:** `localhost:6379`

You can also export teammate services manually to a custom `TEAM_SOURCES` directory:

```powershell
git fetch origin
$env:TEAM_SOURCES = Join-Path ([System.IO.Path]::GetTempPath()) ("smart-traffic-team-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $env:TEAM_SOURCES | Out-Null
$teamArchive = Join-Path $env:TEAM_SOURCES 'main.zip'
git archive --format=zip --output=$teamArchive origin/main routing-coordinator
Expand-Archive -LiteralPath $teamArchive -DestinationPath $env:TEAM_SOURCES
$teamArchive = Join-Path $env:TEAM_SOURCES 'ayoub.zip'
git archive --format=zip --output=$teamArchive origin/Ayoub_tache iot-simulator
Expand-Archive -LiteralPath $teamArchive -DestinationPath $env:TEAM_SOURCES

docker compose -f compose.integration.yml up -d --build --wait
docker compose -f compose.integration.yml run --rm smoke
```

Open the [dashboard](http://localhost:8501). Give the GPS simulator a few seconds to report, then click **Départ P1** to dispatch the reported ambulance to the hospital. The dashboard uses the coordinator's graph and route, and polls the live junction state. The same-origin routes are `/api/routing/` and `/api/junction/`. Set `DASHBOARD_PORT` before starting if another project already uses port 8501.

The smoke test checks GPS, road congestion, bus occupancy, route calculation, junction preemption, rerouting after a junction crash, recovery, and a `RESET` on the command exchange. Cancelling a route on the current `main` releases its Redis reservations. The junction then expires its priority on the configured timer unless it receives a `RESET` command. The original simulator tests can also run in its container:

```powershell
docker compose -f compose.integration.yml exec -T iot-gps python -m pytest -q
docker compose -f compose.integration.yml down
```

The integration adapter maps Ayoub's `SOUK001` sensor to the road between Souk El Had and Salam. It maps `BHNS001` through `BHNS004` to the first four links on the Marina–Dakhla BHNS route. Bus occupancy appears on the junction edges. The coordinator's Redis reservations continue to represent ambulance priority on the BHNS segments.

Both dashboard modes use the original Agadir road geometry. In the integrated stack, `agadir_topology.py` converts the junction service's detailed network into the graph format expected by `main` at startup. The coordinator routes over the same junction IDs, road lengths, and connections that the dashboard displays.
