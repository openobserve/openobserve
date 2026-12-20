"""Search around applies the query function it is sent, as the Logs page does when a function is on (SC-50)."""

from __future__ import annotations

import base64
import time

import pytest
import requests

from support.client import OpenObserveClient
from support.factories import unique_name
from support.wait import wait_until

ROWS = 9
FUNCTION = ".code_x2 = to_int!(.code) * 2"


def _b64(text: str) -> str:
    return base64.b64encode(text.encode()).decode()


def _hits(client: OpenObserveClient, stream: str) -> list[dict]:
    now = int(time.time() * 1_000_000)
    body = {"query": {"sql": f'SELECT * FROM "{stream}"', "start_time": now - 3_600_000_000,
                      "end_time": now + 60_000_000, "from": 0, "size": 100}}
    return client.post("_search?type=logs&use_cache=false", json=body).json().get("hits", [])


@pytest.fixture(scope="module")
def stream(client: OpenObserveClient):
    name = unique_name("lpf2a_around_fn")
    now = int(time.time() * 1_000_000)
    resp = client.post(f"{name}/_json", json=[{"_timestamp": now - i * 1_000_000, "code": i} for i in range(ROWS)])
    assert resp.status_code == 200, f"ingest: {resp.status_code} {resp.text[:200]}"
    wait_until(lambda: len(_hits(client, name)) == ROWS, timeout=60, interval=1.0, msg=f"{name} never searchable")
    yield name
    client.delete(f"streams/{name}?type=logs")


def _around(client: OpenObserveClient, stream: str, query_fn: str | None) -> requests.Response:
    key = sorted(h["_timestamp"] for h in _hits(client, stream))[ROWS // 2]
    params = {"key": key, "size": 4, "type": "logs", "sql": _b64(f'SELECT * FROM "{stream}" ')}
    if query_fn is not None:
        params["query_fn"] = _b64(query_fn)
    return client.get(f"{stream}/_around", params=params)


def test_around_applies_the_query_function_to_every_row(client: OpenObserveClient, stream: str):
    resp = _around(client, stream, FUNCTION)
    assert resp.status_code == 200, f"_around with query_fn: {resp.status_code} {resp.text[:300]}"
    body = resp.json()
    assert not body.get("function_error"), f"_around reported: {body.get('function_error')}"
    hits = body["hits"]
    assert len(hits) >= 3, f"_around returned too few rows: {hits}"
    assert [h.get("code_x2") for h in hits] == [h["code"] * 2 for h in hits]


def test_around_without_a_query_function_returns_raw_rows(client: OpenObserveClient, stream: str):
    resp = _around(client, stream, None)
    assert resp.status_code == 200, f"_around: {resp.status_code} {resp.text[:300]}"
    hits = resp.json()["hits"]
    assert hits, "_around returned no rows"
    assert all("code_x2" not in h for h in hits), f"raw _around rows carry a derived field: {hits}"
