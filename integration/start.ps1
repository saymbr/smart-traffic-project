<#
.SYNOPSIS
  Syncs teammate services from origin/main and origin/Ayoub_tache into .team-sources
  and starts the full smart-traffic-integration Docker Compose stack at once.
#>
param(
    [switch]$SkipFetch,
    [switch]$SmokeTest
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$RepoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $RepoRoot

try {
    $HasLocalRouting = Test-Path (Join-Path $RepoRoot "routing-coordinator")
    $HasLocalIot = Test-Path (Join-Path $RepoRoot "iot-simulator")

    if ($HasLocalRouting -and $HasLocalIot) {
        Write-Host "[1/2] Merged repository detected — using local routing-coordinator/ and iot-simulator/." -ForegroundColor Cyan
        $env:TEAM_SOURCES = "."
    } else {
        if (-not $SkipFetch) {
            Write-Host "[1/3] Fetching latest origin/main and origin/Ayoub_tache..." -ForegroundColor Cyan
            git fetch origin
            if ($LASTEXITCODE -ne 0) { throw "git fetch origin failed" }
        }

        Write-Host "[2/3] Refreshing local .team-sources from teammate branches..." -ForegroundColor Cyan
        $TeamDir = Join-Path $RepoRoot ".team-sources"
        if (Test-Path $TeamDir) { Remove-Item $TeamDir -Recurse -Force }
        New-Item -ItemType Directory -Path $TeamDir | Out-Null

        $MainZip = Join-Path $TeamDir "main.zip"
        git archive --format=zip -o $MainZip origin/main routing-coordinator
        if ($LASTEXITCODE -ne 0) { throw "git archive origin/main failed" }
        Expand-Archive -LiteralPath $MainZip -DestinationPath $TeamDir -Force
        Remove-Item $MainZip -Force

        $AyoubZip = Join-Path $TeamDir "ayoub.zip"
        git archive --format=zip -o $AyoubZip origin/Ayoub_tache iot-simulator
        if ($LASTEXITCODE -ne 0) { throw "git archive origin/Ayoub_tache failed" }
        Expand-Archive -LiteralPath $AyoubZip -DestinationPath $TeamDir -Force
        Remove-Item $AyoubZip -Force
        $env:TEAM_SOURCES = ".\.team-sources"
    }

    Write-Host "Building and starting full Docker Compose stack..." -ForegroundColor Cyan
    docker compose -f compose.integration.yml up -d --build --wait
    if ($LASTEXITCODE -ne 0) { throw "docker compose up failed (make sure Docker Desktop is running and unpaused)" }

    Write-Host ""
    Write-Host "Stack ready!" -ForegroundColor Green
    Write-Host "  GreenWave Dashboard : http://localhost:8501"
    Write-Host "  RabbitMQ Web UI     : http://localhost:15672  (user: integration / pass: integration-local)"
    Write-Host "  Junction Service    : http://localhost:8001/docs"
    Write-Host "  Routing Coordinator : http://localhost:8000/docs"
    Write-Host "  Redis               : localhost:6379"

    if ($SmokeTest) {
        Write-Host ""
        Write-Host "Running integration smoke test..." -ForegroundColor Cyan
        docker compose -f compose.integration.yml run --rm smoke
        if ($LASTEXITCODE -ne 0) { throw "smoke test failed" }
    }
}
finally {
    Pop-Location
}
