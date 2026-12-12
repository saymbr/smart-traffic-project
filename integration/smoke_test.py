"""Exercise the assembled stack through the same proxy that serves the dashboard."""

import json
import time
import uuid
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

import pika

from models import AmbulanceGPS
from rabbitmq_publisher import RabbitMQPublisher


BASE_URL = "http://dashboard:8501"
OPERATOR_HEADERS = {"X-API-Key": "AGADIR-SAMU-2026"}
ORIGIN = "N03_SOUK_EL_HAD"
DESTINATION = "N15_CHU_SOUSS_MASSA"
SOUK_ROAD = {ORIGIN, "N08_RP_SALAM"}


def request(path, method="GET", data=None, headers=None):
    headers = dict(headers or {})
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        headers["Content-Type"] = "application/json"
    with urlopen(Request(BASE_URL + path, body, headers, method=method), timeout=5) as response:
        if response.headers.get_content_type() == "application/json":
            return json.load(response)
        return response.read().decode()


def wait_for(description, probe, timeout=25):
    deadline = time.monotonic() + timeout
    last_error = None
    while time.monotonic() < deadline:
        try:
            if result := probe():
                print(f"PASS {description}")
                return result
        except (URLError, TimeoutError) as exc:
            last_error = exc
        time.sleep(0.4)
    raise AssertionError(f"Timed out waiting for {description} (last HTTP error: {last_error})")


def run():
    endpoints = wait_for("dashboard proxy is reachable", lambda: request("/integration-mode"))
    routing = endpoints["routing"]
    junction = endpoints["junction"]
    assert "app.js" in request("/")

    graph = request(f"{routing}/graph")
    nodes = request(f"{junction}/nodes")
    points = {node["id"]: node for node in graph["intersections"]}
    assert set(points) == {node["id"] for node in nodes["nodes"]}
    road_geometries = request("/assets/road_geometries.json")["edges"]
    for segment in graph["segments"]:
        start, end = segment["from"], segment["to"]
        assert len(road_geometries.get(f"{start}__{end}") or road_geometries[f"{end}__{start}"]) > 2
    print(f"PASS {len(points)} shared Agadir nodes and curved geometry for {len(graph['segments'])} roads")

    wait_for(
        "Ayoub's GPS reaches the coordinator",
        lambda: request(f"{routing}/ambulances/AMB001")["position"],
    )
    wait_for(
        "Ayoub's traffic is translated into congestion on the Souk El Had road",
        lambda: any(
            {seg["from"], seg["to"]} == SOUK_ROAD and 0.60 <= seg["congestion"] <= 0.95
            for seg in request(f"{routing}/graph")["segments"]
        ),
    )
    wait_for(
        "Ayoub's bus occupancy reaches the dashboard's junction API",
        lambda: any(edge["bhns_busy"] for edge in request(f"{junction}/nodes")["edges"]),
    )

    ambulance = f"SMOKE-{uuid.uuid4().hex[:8]}"
    origin = points[ORIGIN]
    publisher = RabbitMQPublisher()
    try:
        gps = AmbulanceGPS(
            ambulance_id=ambulance, priority="urgence", speed=60,
            latitude=origin["lat"], longitude=origin["lon"],
        )
        publisher.publish("iot.gps", gps.model_dump())
    finally:
        publisher.close()
    recorded = wait_for(
        "known GPS position arrives through Ayoub's publisher",
        lambda: request(f"{routing}/ambulances/{ambulance}")["position"],
    )
    assert recorded["priority"] == "P1" and recorded["nearest_carrefour"] == ORIGIN

    failed_node = None
    try:
        route = request(f"{routing}/route", "POST", {
            "ambulance_id": ambulance, "priority": "P1",
            "origin_id": recorded["nearest_carrefour"], "destination_id": DESTINATION,
        })
        assert route["path"][0] == ORIGIN and route["path"][-1] == DESTINATION, route
        assert route["commands_sent"] > 0 and not route["degraded"], route
        state = request(f"{routing}/ambulances/{ambulance}")
        assert state["route"]["path"] == route["path"]
        print(f"PASS dashboard routing API exposes the coordinator path: {route['path']}")
        wait_for(
            "coordinator command changes the Souk El Had signal to PREEMPT_GREEN",
            lambda: request(f"{junction}/nodes/{ORIGIN}")["spat_phase"] == "PREEMPT_GREEN",
        )

        failed_node = route["path"][1]
        request(f"{junction}/nodes/{failed_node}/crash", "POST", headers=OPERATOR_HEADERS)
        wait_for(
            "junction crash is reported to the coordinator",
            lambda: failed_node in request(f"{routing}/health")["down_carrefours"],
        )
        wait_for(
            "coordinator reroutes around the crashed junction",
            lambda: failed_node not in request(f"{routing}/ambulances/{ambulance}")["route"]["path"],
        )
        request(f"{junction}/nodes/{failed_node}/recover", "POST", headers=OPERATOR_HEADERS)
        wait_for(
            "junction recovery is reported to the coordinator",
            lambda: failed_node not in request(f"{routing}/health")["down_carrefours"],
        )
        failed_node = None

        wait_for(
            "rerouted ambulance still owns the Souk El Had priority signal",
            lambda: request(f"{junction}/nodes/{ORIGIN}")["lock_owner"] == ambulance,
        )
        publisher = RabbitMQPublisher()
        try:
            publisher.channel.basic_publish(
                exchange="traffic.events", routing_key=f"carrefour.command.{ORIGIN}",
                body=json.dumps({
                    "carrefour_id": ORIGIN, "action": "RESET",
                    "ambulance_id": ambulance, "priority": "P1",
                }),
                properties=pika.BasicProperties(content_type="application/json"),
            )
        finally:
            publisher.close()
        wait_for(
            "a RESET on the coordinator command topic releases the priority signal",
            lambda: request(f"{junction}/nodes/{ORIGIN}")["light_state"] == "NORMAL",
        )
    finally:
        if failed_node:
            request(f"{junction}/nodes/{failed_node}/recover", "POST", headers=OPERATOR_HEADERS)
        try:
            request(f"{routing}/ambulances/{ambulance}/route", "DELETE")
        except HTTPError as exc:
            if exc.code != 404:
                raise


if __name__ == "__main__":
    run()
