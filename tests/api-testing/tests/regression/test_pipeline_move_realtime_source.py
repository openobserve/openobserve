"""A realtime pipeline can move to a stream no pipeline reads, but not onto another pipeline's stream (#17760)."""

from __future__ import annotations

import uuid
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name
from support.wait import wait_until

ORG = "default"


def _stream_node(io_type: str, stream: str) -> dict[str, Any]:
    data = {"node_type": "stream", "stream_name": stream, "stream_type": "logs", "org_id": ORG}
    return {"id": str(uuid.uuid4()), "type": io_type, "data": data, "position": {"x": 0, "y": 0}, "io_type": io_type}


def _payload(name: str, source: str) -> dict[str, Any]:
    src, dst = _stream_node("input", source), _stream_node("output", f"{source}_out")
    return {
        "name": name,
        "description": "",
        "source": {"source_type": "realtime", "stream_name": source, "stream_type": "logs", "org_id": ORG},
        "org": ORG,
        "nodes": [src, dst],
        "edges": [{"id": "e1", "source": src["id"], "target": dst["id"]}],
    }


def _stored(client: OpenObserveClient, name: str) -> dict[str, Any] | None:
    resp = client.get("pipelines")
    assert resp.status_code == 200, resp.text
    return next((p for p in resp.json()["list"] if p["name"] == name), None)


def _with_source(pipeline: dict[str, Any], stream: str) -> dict[str, Any]:
    moved = dict(pipeline)
    moved["source"] = {**pipeline["source"], "stream_name": stream}
    moved["nodes"] = [
        {**n, "data": {**n["data"], "stream_name": stream}} if n["io_type"] == "input" else n for n in pipeline["nodes"]
    ]
    return moved


def _source_node(pipeline: dict[str, Any]) -> dict[str, Any]:
    return next(n for n in pipeline["nodes"] if n["io_type"] == "input")


@pytest.fixture
def streams(client: OpenObserveClient) -> Generator[dict[str, str], None, None]:
    names = {k: unique_name(f"pt_move_{k}") for k in ("a", "b", "c")}
    for stream in names.values():
        client.streams.ingest_json(stream, [{"msg": "seed"}])
    yield names
    for stream in names.values():
        client.streams.delete(stream)
        client.streams.delete(f"{stream}_out")


@pytest.fixture
def pipeline_names(client: OpenObserveClient) -> Generator[list[str], None, None]:
    names: list[str] = []
    yield names
    for p in client.get("pipelines").json().get("list", []):
        if p["name"] in names:
            client.delete(f"pipelines/{p['pipeline_id']}")


def test_realtime_pipeline_moves_to_a_free_stream_but_not_a_taken_one(
    client: OpenObserveClient, streams: dict[str, str], pipeline_names: list[str]
):
    """openobserve#17760: every source change was refused as 'stream already in use', even onto a free stream."""
    mover, holder = unique_name("pt_move_p"), unique_name("pt_hold_p")
    pipeline_names += [mover, holder]
    for name, source in ((mover, streams["a"]), (holder, streams["c"])):
        resp = client.post("pipelines", json=_payload(name, source))
        assert resp.status_code == 200, resp.text

    stored = wait_until(lambda: _stored(client, mover), timeout=15, msg=f"{mover} not listed")
    resp = client.put("pipelines", json=_with_source(stored, streams["b"]))
    assert resp.status_code == 200, f"moving onto a stream no pipeline reads must succeed: {resp.text}"
    moved = _stored(client, mover)
    assert moved is not None
    assert moved["source"]["stream_name"] == streams["b"], moved["source"]
    assert _source_node(moved)["data"]["stream_name"] == streams["b"], moved["nodes"]

    resp = client.put("pipelines", json=_with_source(moved, streams["c"]))
    assert resp.status_code == 400, f"moving onto another pipeline's stream must be refused: {resp.text}"
    assert "same source stream already exists" in resp.json()["message"], resp.text
    assert _stored(client, mover)["source"]["stream_name"] == streams["b"], "a refused move must keep the source"
