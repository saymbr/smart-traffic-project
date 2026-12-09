"""Translate the detailed Agadir network to the coordinator's graph schema."""

import json
import sys
from pathlib import Path


def segment_id(start: str, end: str) -> str:
    return "--".join(sorted((start, end)))


def coordinator_graph(network: dict) -> dict:
    segments = {}
    for edge in network["edges"]:
        start, end = sorted((edge["from"], edge["to"]))
        identifier = segment_id(start, end)
        segment = {
            "id": identifier, "from": start, "to": end,
            "length_km": edge["distance_m"] / 1000,
            "bhns": edge["is_bhns_corridor"],
        }
        # The coordinator represents each road as one bidirectional segment.
        if segments.setdefault(identifier, segment) != segment:
            raise ValueError(f"Conflicting lengths or BHNS flags for {identifier}")

    return {
        "intersections": [
            {"id": node["id"], "name": node["name"], "lat": node["lat"], "lon": node["lng"]}
            for node in network["nodes"]
        ],
        "segments": list(segments.values()),
    }


if __name__ == "__main__":
    source, destination = map(Path, sys.argv[1:])
    graph = coordinator_graph(json.loads(source.read_text(encoding="utf-8")))
    destination.write_text(json.dumps(graph, ensure_ascii=False), encoding="utf-8")
