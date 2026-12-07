"""Renaming a scheduled pipeline (ENT#3383), and chained pipeline output not being re-routed (#14673, by design)."""
from __future__ import annotations

import logging
import time
import uuid
from collections.abc import Generator
from typing import Any

import pytest

from conftest import DEFAULT_ORG_ID
from support.client import OpenObserveClient
from support.factories import unique_name
from support.pipeline_routing import ingest_until_routed
from support.wait import wait_until

logger = logging.getLogger(__name__)


def _stream_node(node_id: str, stream: str, io_type: str) -> dict[str, Any]:
    return {
        "id": node_id,
        "type": io_type,
        "data": {"node_type": "stream", "stream_name": stream, "stream_type": "logs", "org_id": DEFAULT_ORG_ID},
        "position": {"x": 100, "y": 100},
        "io_type": io_type,
    }


def _realtime_payload(name: str, source: str, destination: str) -> dict[str, Any]:
    input_id, output_id = str(uuid.uuid4()), str(uuid.uuid4())
    return {
        "name": name,
        "description": "",
        "source": {"source_type": "realtime"},
        "org": DEFAULT_ORG_ID,
        "nodes": [_stream_node(input_id, source, "input"), _stream_node(output_id, destination, "output")],
        "edges": [{"id": f"e-{input_id}-{output_id}", "source": input_id, "target": output_id}],
    }


def _scheduled_payload(name: str, source: str, destination: str) -> dict[str, Any]:
    """Every minute, copy the last minute of `source` into `destination`."""
    query_id, output_id = str(uuid.uuid4()), str(uuid.uuid4())
    return {
        "name": name,
        "description": "",
        "source": {"source_type": "scheduled"},
        "org": DEFAULT_ORG_ID,
        "nodes": [
            {
                "id": query_id,
                "type": "input",
                "data": {
                    "node_type": "query",
                    "stream_type": "logs",
                    "org_id": DEFAULT_ORG_ID,
                    "query_condition": {
                        "type": "sql",
                        "conditions": None,
                        "sql": f'SELECT * FROM "{source}"',
                        "promql": None,
                        "promql_condition": None,
                        "aggregation": None,
                        "vrl_function": None,
                        "search_event_type": "DerivedStream",
                    },
                    "trigger_condition": {
                        "period": 1,
                        "operator": "=",
                        "threshold": 0,
                        "frequency": 1,
                        "cron": "",
                        "frequency_type": "minutes",
                        "silence": 0,
                    },
                },
                "position": {"x": 100, "y": 100},
                "io_type": "input",
            },
            _stream_node(output_id, destination, "output"),
        ],
        "edges": [{"id": f"e-{query_id}-{output_id}", "source": query_id, "target": output_id}],
    }


class _Created:
    """Pipelines and streams a test made, deleted pipelines first."""

    def __init__(self, client: OpenObserveClient):
        self.client = client
        self.pipelines: list[str] = []
        self.streams: list[str] = []

    def pipeline(self, payload: dict[str, Any]) -> str:
        resp = self.client.post("pipelines", json=payload)
        assert resp.status_code == 200, f"pipeline create failed: {resp.status_code} {resp.text}"
        self.pipelines.append(resp.json()["id"])
        return self.pipelines[-1]

    def cleanup(self) -> None:
        for pipeline_id in self.pipelines:
            self.client.delete(f"pipelines/{pipeline_id}")
        for stream in self.streams:
            try:
                self.client.delete(f"streams/{stream}?type=logs")
            except Exception as e:
                logger.warning("stream cleanup failed for %s: %s", stream, e)


@pytest.fixture
def created(client: OpenObserveClient) -> Generator[_Created, None, None]:
    made = _Created(client)
    yield made
    made.cleanup()


def _hits(client: OpenObserveClient, sql: str, minutes: int = 15) -> list[dict[str, Any]]:
    now = int(time.time())
    resp = client.post(
        "_search?type=logs&use_cache=false",
        json={
            "query": {
                "sql": sql,
                "start_time": (now - minutes * 60) * 1_000_000,
                "end_time": (now + 60) * 1_000_000,
                "size": 1000,
            }
        },
    )
    assert resp.status_code == 200, f"search failed: {resp.status_code} {resp.text}"
    return resp.json().get("hits", [])


# ----- ENT#3383: a renamed scheduled pipeline must run once, not twice -----


def test_renamed_scheduled_pipeline_writes_each_row_once(client: OpenObserveClient, created: _Created):
    """Renaming left the old-name trigger behind, so two triggers ran the pipeline and every row landed twice."""
    name = unique_name("lpf1_3383")
    source = f"{name}_src"
    destination = f"{name}_dst"
    created.streams += [source, destination]

    # Saving a scheduled pipeline test-runs its query, which fails until the source stream exists.
    seed = client.post(f"{source}/_json", json=[{"_timestamp": (int(time.time()) - 900) * 1_000_000, "seq": -1}])
    assert seed.status_code == 200, f"seed ingest failed: {seed.status_code} {seed.text}"
    pipeline_id = created.pipeline(_scheduled_payload(name, source, destination))

    stored = next(p for p in client.get("pipelines").json()["list"] if p["pipeline_id"] == pipeline_id)
    renamed = {**stored, "name": f"{name}_renamed"}
    # The server refuses a rename while a run is in progress, so a 409 is retried.
    def put_rename():
        resp = client.put("pipelines", json=renamed)
        return None if resp.status_code == 409 else [resp]

    (rename,) = wait_until(put_rename, timeout=60, interval=5, msg="rename kept colliding with a run")
    assert rename.status_code == 200, f"rename failed: {rename.status_code} {rename.text}"

    batch = uuid.uuid4().hex
    resp = client.post(f"{source}/_json", json=[{"batch": batch, "seq": i} for i in range(20)])
    assert resp.status_code == 200, f"ingest failed: {resp.status_code} {resp.text}"
    ingested_at = time.monotonic()
    sql = f"SELECT seq FROM \"{destination}\" WHERE batch = '{batch}'"

    wait_until(lambda: len({h["seq"] for h in _hits(client, sql)}) == 20, timeout=240, interval=10,
               msg=f"the renamed pipeline never copied all 20 rows into {destination}")
    # Any trigger copies a row within one 1-minute period of its ingest; 30s more covers scheduler and search lag.
    deadline = ingested_at + 90
    while True:
        seqs = sorted(h["seq"] for h in _hits(client, sql))
        assert seqs == list(range(20)), f"rows written more than once after the rename: {len(seqs)} rows, {seqs}"
        if time.monotonic() >= deadline:
            break
        time.sleep(10)


# ----- #14673: chained pipeline output is not re-routed (by design) -----


def test_chained_pipeline_output_is_not_rerouted_by_design(client: OpenObserveClient, created: _Created):
    """Pins that rows a pipeline writes into B are NOT re-routed by B's own pipeline (#14673, closed as expected
    behaviour): only data ingested directly into a stream runs that stream's pipeline, so pipelines cannot loop."""
    prefix = unique_name("lpf1_chain")
    stream_a, stream_b, stream_c = (f"{prefix}_{s}" for s in "abc")
    created.streams += [stream_a, stream_b, stream_c]
    created.pipeline(_realtime_payload(f"{prefix}_ab", stream_a, stream_b))
    created.pipeline(_realtime_payload(f"{prefix}_bc", stream_b, stream_c))

    # Pipeline B->C is live: a batch ingested straight into B reaches C.
    direct = ingest_until_routed(client, stream_b, stream_c, [{"origin": "direct"}], timeout=60)
    assert direct, f"{stream_b} -> {stream_c} never routed a direct ingest"

    via_a = ingest_until_routed(client, stream_a, stream_b, [{"origin": "via_a"}], timeout=60)
    batch = via_a[0]["batch"]
    # A batch ingested into B after via_a has reached C, so a re-routed via_a row would be searchable in C by now.
    ingest_until_routed(client, stream_b, stream_c, [{"origin": "control"}], timeout=60)
    deadline = time.monotonic() + 10
    while True:
        leaked = _hits(client, f"SELECT batch FROM \"{stream_c}\" WHERE batch = '{batch}'")
        assert not leaked, f"rows written by the A->B pipeline re-entered the B->C pipeline: {leaked}"
        if time.monotonic() >= deadline:
            break
        time.sleep(2)
