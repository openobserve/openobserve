"""Pipeline save validation: each malformed graph gets a 400 naming the rule, and nothing is stored."""
from __future__ import annotations

import uuid
from collections.abc import Callable
from typing import Any

import pytest

from conftest import DEFAULT_ORG_ID
from support.client import OpenObserveClient
from support.factories import unique_name


def _node(io_type: str, data: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(uuid.uuid4()), "type": io_type, "data": data, "position": {"x": 0, "y": 0}, "io_type": io_type}


def _stream(io_type: str, stream: str) -> dict[str, Any]:
    return _node(io_type, {"node_type": "stream", "stream_name": stream, "stream_type": "logs", "org_id": DEFAULT_ORG_ID})


def _function(name: str) -> dict[str, Any]:
    return _node("default", {"node_type": "function", "name": name, "after_flatten": True})


def _edge(a: dict[str, Any], b: dict[str, Any]) -> dict[str, Any]:
    return {"id": f"e-{a['id']}-{b['id']}", "source": a["id"], "target": b["id"]}


def _query(period: int) -> dict[str, Any]:
    return _node("input", {
        "node_type": "query",
        "stream_type": "logs",
        "org_id": DEFAULT_ORG_ID,
        "query_condition": {"type": "sql", "sql": 'SELECT * FROM "default"', "search_event_type": "DerivedStream"},
        "trigger_condition": {"period": period, "operator": "=", "threshold": 0, "frequency": 1, "cron": "",
                              "frequency_type": "minutes", "silence": 0},
    })


def _empty(p: str) -> tuple[list, list]:
    return [], []


def _no_edges(p: str) -> tuple[list, list]:
    return [_stream("input", f"{p}_src"), _stream("output", f"{p}_dst")], []


def _unreachable(p: str) -> tuple[list, list]:
    src, dst, stray = _stream("input", f"{p}_src"), _stream("output", f"{p}_dst"), _stream("output", f"{p}_stray")
    # Enough edges for the count check, but the stray node only points back into the graph.
    return [src, dst, stray], [_edge(src, dst), _edge(stray, dst)]


def _cycle(p: str) -> tuple[list, list]:
    src, fn_a, fn_b, dst = _stream("input", f"{p}_src"), _function(f"{p}_fa"), _function(f"{p}_fb"), _stream("output", f"{p}_dst")
    return [src, fn_a, fn_b, dst], [_edge(src, fn_a), _edge(fn_a, fn_b), _edge(fn_b, fn_a), _edge(fn_b, dst)]


def _function_leaf(p: str) -> tuple[list, list]:
    src, fn = _stream("input", f"{p}_src"), _function(f"{p}_fn")
    return [src, fn], [_edge(src, fn)]


def _protected_destination(p: str) -> tuple[list, list]:
    src, dst = _stream("input", f"{p}_src"), _stream("output", "_o2_ai_chat_events")
    return [src, dst], [_edge(src, dst)]


def _protected_source(p: str) -> tuple[list, list]:
    src, dst = _stream("input", "_o2_ai_chat_events"), _stream("output", f"{p}_dst")
    return [src, dst], [_edge(src, dst)]


def _internal_template_destination(p: str) -> tuple[list, list]:
    src, dst = _stream("input", f"{p}_src"), _stream("output", "_o2_{kubernetes_namespace_name}")
    return [src, dst], [_edge(src, dst)]


def _scheduled_period_zero(p: str) -> tuple[list, list]:
    query, dst = _query(0), _stream("output", f"{p}_dst")
    return [query, dst], [_edge(query, dst)]


CASES: list[tuple[str, Callable[[str], tuple[list, list]], str]] = [
    ("empty", _empty, "Empty pipeline"),
    ("no_edges", _no_edges, "Please connect all Nodes"),
    ("unreachable_node", _unreachable, "is not reachable from the source node"),
    ("cycle", _cycle, "Cyclical pipeline detected"),
    ("function_as_terminal_node", _function_leaf, "All terminal nodes must be stream nodes or destination nodes"),
    ("protected_stream_destination", _protected_destination, "is internal and cannot be used in a pipeline"),
    ("protected_stream_source", _protected_source, "is internal and cannot be used in a pipeline"),
    ("internal_template_destination", _internal_template_destination, "would write an internal stream"),
    ("scheduled_period_zero", _scheduled_period_zero, "period missing or is 0"),
]


@pytest.mark.parametrize("build,message", [(b, m) for _, b, m in CASES], ids=[c[0] for c in CASES])
def test_invalid_pipeline_is_refused_with_400_and_not_stored(
    client: OpenObserveClient, build: Callable[[str], tuple[list, list]], message: str
):
    name = unique_name("lpf2p_val")
    nodes, edges = build(name)
    source_type = "scheduled" if nodes and nodes[0]["data"]["node_type"] == "query" else "realtime"
    payload = {"name": name, "description": "", "source": {"source_type": source_type}, "org": DEFAULT_ORG_ID,
               "nodes": nodes, "edges": edges}

    resp = client.post("pipelines", json=payload)

    try:
        assert resp.status_code == 400, f"expected 400, got {resp.status_code} {resp.text}"
        assert message in resp.json()["message"], resp.text
        listed = client.get("pipelines")
        assert listed.status_code == 200, listed.text
        assert name not in [p["name"] for p in listed.json()["list"]], "a refused pipeline must not be stored"
    finally:
        if resp.status_code == 200:
            client.delete(f"pipelines/{resp.json()['id']}")
