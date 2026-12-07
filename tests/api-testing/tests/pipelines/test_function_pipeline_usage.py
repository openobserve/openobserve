"""A function used by a realtime pipeline: deleting it is refused, and editing it changes newly ingested rows."""
from __future__ import annotations

import json
import logging
import re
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


def _pipeline_payload(name: str, function: str, source: str, destination: str) -> dict[str, Any]:
    """Realtime pipeline: source stream -> function -> destination stream."""
    input_id, function_id, output_id = (str(uuid.uuid4()) for _ in range(3))
    return {
        "name": name,
        "description": "",
        "source": {"source_type": "realtime"},
        "org": DEFAULT_ORG_ID,
        "nodes": [
            {
                "id": input_id,
                "type": "input",
                "data": {"node_type": "stream", "stream_name": source, "stream_type": "logs", "org_id": DEFAULT_ORG_ID},
                "position": {"x": 100, "y": 100},
                "io_type": "input",
            },
            {
                "id": function_id,
                "type": "default",
                "data": {"node_type": "function", "name": function, "after_flatten": False},
                "position": {"x": 300, "y": 100},
                "io_type": "default",
            },
            {
                "id": output_id,
                "type": "output",
                "data": {"node_type": "stream", "stream_name": destination, "stream_type": "logs", "org_id": DEFAULT_ORG_ID},
                "position": {"x": 500, "y": 100},
                "io_type": "output",
            },
        ],
        "edges": [
            {"id": f"e-{input_id}-{function_id}", "source": input_id, "target": function_id},
            {"id": f"e-{function_id}-{output_id}", "source": function_id, "target": output_id},
        ],
    }


class _Created:
    """Everything a test made, deleted children first."""

    def __init__(self, client: OpenObserveClient):
        self.client = client
        self.functions: list[str] = []
        self.pipelines: list[str] = []
        self.streams: list[str] = []

    def function(self, body: str) -> str:
        name = unique_name("lpf1_fn")
        resp = self.client.post("functions", json={"name": name, "function": body, "params": "row", "transType": 0})
        assert resp.status_code == 200, f"function create failed: {resp.status_code} {resp.text}"
        self.functions.append(name)
        return name

    def pipeline(self, function: str) -> dict[str, str]:
        name = unique_name("lpf1_fnpl")
        source = f"{name}_src"
        destination = f"{name}_dst"
        self.streams += [source, destination]
        resp = self.client.post("pipelines", json=_pipeline_payload(name, function, source, destination))
        assert resp.status_code == 200, f"pipeline create failed: {resp.status_code} {resp.text}"
        pipeline_id = resp.json()["id"]
        self.pipelines.append(pipeline_id)
        return {"id": pipeline_id, "name": name, "source": source, "destination": destination}

    def delete_pipeline(self, pipeline_id: str) -> None:
        resp = self.client.delete(f"pipelines/{pipeline_id}")
        assert resp.status_code == 200, f"pipeline delete failed: {resp.status_code} {resp.text}"
        self.pipelines.remove(pipeline_id)

    def cleanup(self) -> None:
        for pipeline_id in self.pipelines:
            self.client.delete(f"pipelines/{pipeline_id}")
        for name in self.functions:
            self.client.delete(f"functions/{name}")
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


def _listed_pipelines(message: str) -> list[dict[str, str]]:
    """Read the dependency list out of the 409 message the way the Functions page does."""
    match = re.search(r"\[([^\]]+)\]", message)
    assert match, f"no pipeline list in the message: {message}"
    return json.loads(match.group(0).replace("'", '"'))


def _stored_body(client: OpenObserveClient, name: str) -> str | None:
    listed = client.get("functions").json().get("list", [])
    return next((f["function"] for f in listed if f["name"] == name), None)


def test_deleting_a_function_a_pipeline_uses_is_refused_and_names_the_pipelines(
    client: OpenObserveClient, created: _Created
):
    function = created.function(".lpf1_used = true")
    first = created.pipeline(function)
    second = created.pipeline(function)

    refused = client.delete(f"functions/{function}")
    assert refused.status_code == 409, f"expected 409, got {refused.status_code}: {refused.text}"
    listed = _listed_pipelines(refused.json()["message"])
    assert sorted((p["id"], p["name"]) for p in listed) == sorted(
        (p["id"], p["name"]) for p in (first, second)
    ), f"409 must name exactly the two pipelines: {listed}"
    # The list endpoint can answer empty on a busy server, so presence is polled.
    wait_until(lambda: _stored_body(client, function), timeout=30, interval=2,
               msg=f"function {function} gone after a refused delete")

    created.delete_pipeline(first["id"])
    still_refused = client.delete(f"functions/{function}")
    assert still_refused.status_code == 409, f"expected 409, got {still_refused.status_code}: {still_refused.text}"
    assert [p["id"] for p in _listed_pipelines(still_refused.json()["message"])] == [second["id"]]

    created.delete_pipeline(second["id"])
    deleted = client.delete(f"functions/{function}")
    assert deleted.status_code == 200, f"delete with no dependents failed: {deleted.status_code} {deleted.text}"
    created.functions.remove(function)


def _rows(client: OpenObserveClient, stream: str) -> list[dict[str, Any]]:
    now = int(time.time())
    resp = client.post(
        "_search?type=logs&use_cache=false",
        json={
            "query": {
                "sql": f'SELECT batch, lpf1_version FROM "{stream}"',
                "start_time": (now - 900) * 1_000_000,
                "end_time": (now + 60) * 1_000_000,
                "size": 1000,
            }
        },
    )
    assert resp.status_code == 200, f"search failed: {resp.status_code} {resp.text}"
    return resp.json().get("hits", [])


def _ingest_batch(client: OpenObserveClient, stream: str, count: int = 3) -> str:
    batch = uuid.uuid4().hex
    resp = client.post(f"{stream}/_json", json=[{"batch": batch, "seq": i} for i in range(count)])
    assert resp.status_code == 200, f"ingest failed: {resp.status_code} {resp.text}"
    return batch


def test_editing_a_function_changes_rows_ingested_after_the_edit_only(client: OpenObserveClient, created: _Created):
    function = created.function('.lpf1_version = "one"')
    pipeline = created.pipeline(function)
    source, destination = pipeline["source"], pipeline["destination"]

    before = ingest_until_routed(client, source, destination, [{"seq": i} for i in range(3)], timeout=60)
    assert {row.get("lpf1_version") for row in before} == {"one"}, f"the function did not run: {before}"
    before_batch = before[0]["batch"]

    resp = client.put(
        f"functions/{function}",
        json={"name": function, "function": '.lpf1_version = "two"', "params": "row", "transType": 0},
    )
    assert resp.status_code == 200, f"function update failed: {resp.status_code} {resp.text}"

    # Every ingester rebuilds the pipeline from a watch event, so the first batches after the PUT may predate it.
    def first_batch_with_new_body() -> str | None:
        batch = _ingest_batch(client, source)
        time.sleep(2)
        rows = [r for r in _rows(client, destination) if r.get("batch") == batch]
        return batch if rows and {r.get("lpf1_version") for r in rows} == {"two"} else None

    wait_until(first_batch_with_new_body, timeout=90, interval=3, msg="no batch picked up the edited function")

    last_batch = _ingest_batch(client, source)

    def both_batches() -> list[dict[str, Any]] | None:
        rows = [r for r in _rows(client, destination) if r.get("batch") in (before_batch, last_batch)]
        return rows if {r["batch"] for r in rows} == {before_batch, last_batch} else None

    rows = wait_until(both_batches, timeout=60, interval=2, msg=f"batches never both visible in {destination}")
    versions = {(r["batch"], r.get("lpf1_version")) for r in rows}
    assert versions == {(before_batch, "one"), (last_batch, "two")}, (
        f"rows before the edit must keep the old body and rows after it must use the new one: {versions}"
    )
