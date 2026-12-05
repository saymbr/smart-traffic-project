"""Dijkstra shortest path on a weighted graph (pure function, no I/O)."""
import heapq
from typing import Dict, Iterable, List, Tuple

# node -> list of (neighbour, edge_id, cost)
Adjacency = Dict[str, List[Tuple[str, str, float]]]


class NoPathError(Exception):
    """Raised when no path exists between source and target."""


def dijkstra(
    adjacency: Adjacency,
    source: str,
    target: str,
    blocked_nodes: Iterable[str] = (),
) -> Tuple[List[str], List[str], float]:
    """Return (nodes, edges, total_cost) of the cheapest path.

    `blocked_nodes` are never entered (e.g. failed carrefours), except the source
    and the target themselves: an ambulance must still be able to leave or reach them.
    Costs must be non-negative (guaranteed by the congestion cost model).
    """
    if source not in adjacency:
        raise KeyError(f"unknown node: {source}")
    if target not in adjacency:
        raise KeyError(f"unknown node: {target}")

    blocked = set(blocked_nodes) - {source, target}
    dist: Dict[str, float] = {source: 0.0}
    prev: Dict[str, Tuple[str, str]] = {}
    visited = set()
    heap: List[Tuple[float, str]] = [(0.0, source)]

    while heap:
        d, node = heapq.heappop(heap)
        if node in visited:
            continue
        visited.add(node)
        if node == target:
            break
        for neighbour, edge_id, cost in adjacency[node]:
            if cost < 0:
                raise ValueError(f"negative cost on edge {edge_id}")
            if neighbour in blocked or neighbour in visited:
                continue
            new_dist = d + cost
            if new_dist < dist.get(neighbour, float("inf")):
                dist[neighbour] = new_dist
                prev[neighbour] = (node, edge_id)
                heapq.heappush(heap, (new_dist, neighbour))

    if target not in visited:
        raise NoPathError(f"no path from {source} to {target}")

    nodes, edges = [target], []
    current = target
    while current != source:
        parent, edge_id = prev[current]
        edges.append(edge_id)
        nodes.append(parent)
        current = parent
    nodes.reverse()
    edges.reverse()
    return nodes, edges, dist[target]
