"""Pipelines that write an enrichment table: scheduled runs fill it and honour append_data (#17488); realtime is refused."""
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
from support.wait import wait_until

logger = logging.getLogger(__name__)


def _node(node_id: str, io_type: str, data: dict[str, Any], meta: dict[str, str] | None = None) -> dict[str, Any]:
    node = {"id": node_id, "type": io_type, "data": data, "position": {"x": 100, "y": 100}, "io_type": io_type}
    if meta is not None:
        node["meta"] = meta
    return node


def _table_node(node_id: str, table: str, append: bool) -> dict[str, Any]:
    data = {"node_type": "stream", "stream_name": table, "stream_type": "enrichment_tables", "org_id": DEFAULT_ORG_ID}
    return _node(node_id, "output", data, {"append_data": str(append).lower()})


def _scheduled_to_table(name: str, source: str, table: str, append: bool) -> dict[str, Any]:
    query_id, output_id = str(uuid.uuid4()), str(uuid.uuid4())
    query = {
        "node_type": "query",
        "stream_type": "logs",
        "org_id": DEFAULT_ORG_ID,
        "query_condition": {
            "type": "sql",
            "conditions": None,
            "sql": f'SELECT _timestamp, batch, seq FROM "{source}"',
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
    }
    return {
        "name": name,
        "description": "",
        "source": {"source_type": "scheduled"},
        "org": DEFAULT_ORG_ID,
        "nodes": [_node(query_id, "input", query), _table_node(output_id, table, append)],
        "edges": [{"id": f"e-{query_id}-{output_id}", "source": query_id, "target": output_id}],
    }


class _Created:
    def __init__(self, client: OpenObserveClient):
        self.client = client
        self.pipelines: list[str] = []
        self.streams: list[tuple[str, str]] = []

    def cleanup(self) -> None:
        for pipeline_id in self.pipelines:
            self.client.delete(f"pipelines/{pipeline_id}")
        for stream, stream_type in self.streams:
            resp = self.client.delete(f"streams/{stream}?type={stream_type}")
            if resp.status_code not in (200, 404):
                logger.warning("stream cleanup failed for %s: %s %s", stream, resp.status_code, resp.text)


@pytest.fixture
def created(client: OpenObserveClient) -> Generator[_Created, None, None]:
    made = _Created(client)
    yield made
    made.cleanup()


def _table_batches(client: OpenObserveClient, table: str) -> dict[str, int]:
    now = int(time.time())
    resp = client.post(
        "_search?type=enrichment_tables&use_cache=false",
        json={
            "query": {
                "sql": f'SELECT batch, count(*) AS n FROM "{table}" GROUP BY batch',
                "start_time": (now - 86400) * 1_000_000,
                "end_time": (now + 60) * 1_000_000,
                "size": 100,
            }
        },
    )
    # The table only exists once the first run has written it.
    if resp.status_code != 200:
        return {}
    return {hit["batch"]: hit["n"] for hit in resp.json().get("hits", []) if hit.get("batch")}


def _ingest_batch(client: OpenObserveClient, source: str, rows: int) -> str:
    batch = uuid.uuid4().hex
    resp = client.post(f"{source}/_json", json=[{"batch": batch, "seq": i} for i in range(rows)])
    assert resp.status_code == 200, f"ingest failed: {resp.status_code} {resp.text}"
    return batch


def _create_scheduled(client: OpenObserveClient, created: _Created, append: bool) -> tuple[str, str]:
    name = unique_name("lpf2p_etdst")
    source, table = f"{name}_src", f"{name}_tbl"
    created.streams += [(source, "logs"), (table, "enrichment_tables")]
    # Saving a scheduled pipeline test-runs its query, which fails until the source stream exists.
    seed = client.post(f"{source}/_json", json=[{"_timestamp": (int(time.time()) - 900) * 1_000_000, "batch": "seed", "seq": -1}])
    assert seed.status_code == 200, f"seed ingest failed: {seed.status_code} {seed.text}"
    resp = client.post("pipelines", json=_scheduled_to_table(name, source, table, append))
    assert resp.status_code == 200, f"pipeline create failed: {resp.status_code} {resp.text}"
    created.pipelines.append(resp.json()["id"])
    return source, table


@pytest.mark.parametrize("append", [False, True], ids=["append_off_replaces", "append_on_accumulates"])
def test_scheduled_pipeline_writes_enrichment_table_and_honours_append(
    client: OpenObserveClient, created: _Created, append: bool
):
    source, table = _create_scheduled(client, created, append)

    first = _ingest_batch(client, source, 3)
    wait_until(lambda: _table_batches(client, table).get(first) == 3, timeout=180, interval=10,
               msg=f"the scheduled run never wrote batch {first} into {table}")

    # Ingested after the run that copied `first`, so the next run's window holds only `second`.
    second = _ingest_batch(client, source, 4)
    batches = wait_until(lambda: (b := _table_batches(client, table)).get(second) == 4 and b, timeout=180, interval=10,
                         msg=f"the scheduled run never wrote batch {second} into {table}")

    if append:
        assert batches.get(first) == 3, f"append_data=true must keep earlier rows: {batches}"
    else:
        assert first not in batches, f"append_data=false must replace the table, earlier rows remain: {batches}"


def test_realtime_pipeline_into_enrichment_table_is_refused_and_not_stored(
    client: OpenObserveClient, created: _Created
):
    name = unique_name("lpf2p_etrt")
    source, table = f"{name}_src", f"{name}_tbl"
    created.streams.append((source, "logs"))
    input_id, output_id = str(uuid.uuid4()), str(uuid.uuid4())
    source_node = {"node_type": "stream", "stream_name": source, "stream_type": "logs", "org_id": DEFAULT_ORG_ID}
    payload = {
        "name": name,
        "description": "",
        "source": {"source_type": "realtime"},
        "org": DEFAULT_ORG_ID,
        "nodes": [_node(input_id, "input", source_node), _table_node(output_id, table, False)],
        "edges": [{"id": f"e-{input_id}-{output_id}", "source": input_id, "target": output_id}],
    }

    resp = client.post("pipelines", json=payload)

    assert resp.status_code == 400, f"expected 400, got {resp.status_code} {resp.text}"
    assert "EnrichmentTables can only be used in Scheduled pipelines" in resp.json()["message"]
    names = [p["name"] for p in client.get("pipelines").json()["list"]]
    assert name not in names, "a refused pipeline must not be stored"
