"""Metrics ingest through a realtime pipeline with a #ResultArray# VRL function stores the rows (openobserve#17545)."""

from __future__ import annotations

import time
import uuid
from collections.abc import Callable, Generator
from typing import Any

import pytest
import requests

from support.client import OpenObserveClient
from support.factories import search_payload, unique_name
from support.prom_remote_write import remote_write
from support.wait import wait_until

ORG = "default"


def _node(io_type: str, data: dict[str, Any]) -> dict[str, Any]:
    return {"id": str(uuid.uuid4()), "type": io_type, "data": data, "position": {"x": 0, "y": 0}, "io_type": io_type}


def _metrics_stream(io_type: str, name: str) -> dict[str, Any]:
    return _node(io_type, {"node_type": "stream", "stream_name": name, "stream_type": "metrics", "org_id": ORG})


def _values(client: OpenObserveClient, metric: str, ts_ms: int) -> list[float]:
    body = search_payload(
        f'SELECT value FROM "{metric}" ORDER BY value ASC',
        start_time=(ts_ms - 600_000) * 1000,
        end_time=(ts_ms + 600_000) * 1000,
    )
    resp = client.post("_search", params={"type": "metrics", "use_cache": "false"}, json=body)
    return [h["value"] for h in resp.json().get("hits", [])] if resp.status_code == 200 else []


@pytest.fixture
def result_array_pipeline(client: OpenObserveClient) -> Generator[Callable[[], tuple[str, str]], None, None]:
    """Builds src -> identity #ResultArray# VRL -> dst on metrics streams; returns (src, dst)."""
    created: dict[str, list[str]] = {"pipelines": [], "functions": [], "streams": []}

    def build() -> tuple[str, str]:
        src, dst, fn = unique_name("pt_ra_src"), unique_name("pt_ra_dst"), unique_name("pt_ra_fn")
        created["streams"] += [src, dst]
        ts_ms = int(time.time()) * 1000 - 60_000
        seed = client.post(
            "ingest/metrics/_json",
            json=[{"__name__": src, "__type__": "gauge", "job": "seed", "_timestamp": ts_ms, "value": -1.0}],
        )
        assert seed.status_code == 200, seed.text
        resp = client.post(
            "functions", json={"name": fn, "function": "#ResultArray#\n.", "params": "row", "transType": 0}
        )
        assert resp.status_code == 200, resp.text
        created["functions"].append(fn)
        a, f, d = (
            _metrics_stream("input", src),
            _node("default", {"node_type": "function", "name": fn, "after_flatten": True}),
            _metrics_stream("output", dst),
        )
        payload = {
            "name": unique_name("pt_ra_pipe"),
            "description": "",
            "source": {"source_type": "realtime"},
            "org": ORG,
            "nodes": [a, f, d],
            "edges": [
                {"id": "e1", "source": a["id"], "target": f["id"]},
                {"id": "e2", "source": f["id"], "target": d["id"]},
            ],
        }
        resp = client.post("pipelines", json=payload)
        assert resp.status_code == 200, resp.text
        created["pipelines"].append(resp.json()["id"])
        return src, dst

    yield build
    for pid in created["pipelines"]:
        client.delete(f"pipelines/{pid}")
    for fn in created["functions"]:
        client.delete(f"functions/{fn}")
    for stream in created["streams"]:
        client.streams.delete(stream, type_="metrics")


def _ingest_json(client: OpenObserveClient, src: str, ts_ms: int) -> requests.Response:
    rows = [
        {"__name__": src, "__type__": "gauge", "job": f"j{i}", "_timestamp": ts_ms, "value": float(i)}
        for i in (1, 2, 3)
    ]
    return client.post("ingest/metrics/_json", json=rows)


def _ingest_remote_write(client: OpenObserveClient, src: str, ts_ms: int) -> requests.Response:
    return remote_write(client, [({"__name__": src, "job": f"j{i}"}, [(ts_ms, float(i))]) for i in (1, 2, 3)])


@pytest.mark.parametrize(
    "ingest", [_ingest_json, _ingest_remote_write], ids=["metrics_json", "prometheus_remote_write"]
)
def test_result_array_function_pipeline_stores_metrics(
    client: OpenObserveClient,
    result_array_pipeline: Callable[[], tuple[str, str]],
    ingest: Callable[[OpenObserveClient, str, int], requests.Response],
):
    """openobserve#17545: the result-array output index was usize::MAX, so metrics ingest panicked mid-request."""
    src, dst = result_array_pipeline()
    ts_ms = int(time.time()) * 1000 - 30_000

    def _accepted() -> requests.Response | None:
        resp = ingest(client, src, ts_ms)
        return resp if resp.status_code < 500 else None

    # The pipeline cache picks up a new pipeline asynchronously, so the first write may still bypass it.
    resp = wait_until(
        lambda: (r := _accepted()) and (_values(client, dst, ts_ms) and r),
        timeout=30,
        interval=2,
        msg=f"{dst} never received rows from the pipeline",
    )
    assert 200 <= resp.status_code < 300, f"ingest through the pipeline must succeed: {resp.status_code} {resp.text}"
    stored = wait_until(
        lambda: (v := _values(client, dst, ts_ms)) and len(v) >= 3 and v,
        timeout=30,
        msg=f"{dst} did not get all three samples",
    )
    assert sorted(set(stored)) == [1.0, 2.0, 3.0], f"the destination must hold exactly the ingested values: {stored}"
