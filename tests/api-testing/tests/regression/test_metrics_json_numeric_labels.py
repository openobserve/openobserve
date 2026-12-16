"""Metrics JSON hashes numeric and boolean labels as text, so samples that differ only by them stay apart (#17370)."""

from __future__ import annotations

import time
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import search_payload, unique_name
from support.wait import wait_until


@pytest.fixture
def metric_name(client: OpenObserveClient) -> Generator[str, None, None]:
    name = unique_name("pytest_numlabel")
    yield name
    client.streams.delete(name, type_="metrics")


def _stored_rows(client: OpenObserveClient, metric: str, ts_ms: int) -> list[dict[str, Any]]:
    body = search_payload(
        f'SELECT * FROM "{metric}"', start_time=(ts_ms - 600_000) * 1000, end_time=(ts_ms + 600_000) * 1000
    )
    resp = client.post("_search", params={"type": "metrics"}, json=body)
    return resp.json().get("hits", []) if resp.status_code == 200 else []


def test_numeric_and_boolean_labels_make_separate_series(client: OpenObserveClient, metric_name: str):
    """openobserve#17370: a non-string label hashed as empty, so these four samples collapsed into one series."""
    ts_ms = int(time.time()) // 60 * 60 * 1000 - 60_000
    samples = [(200, True, 1.0), (500, True, 2.0), (200, False, 3.0), (500, False, 4.0)]
    rows = [
        {"__name__": metric_name, "__type__": "gauge", "code": code, "ok": ok, "_timestamp": ts_ms, "value": value}
        for code, ok, value in samples
    ]
    resp = client.post("ingest/metrics/_json", json=rows)
    assert resp.status_code == 200, resp.text
    status = resp.json()["status"][0]
    assert (status["successful"], status["failed"]) == (4, 0), status

    stored = wait_until(
        lambda: (r := _stored_rows(client, metric_name, ts_ms)) and len(r) == 4 and r,
        timeout=30,
        msg=f"{metric_name} did not store 4 rows",
    )
    by_labels = {(row["code"], row["ok"]): row["__hash__"] for row in stored}
    assert set(by_labels) == {("200", "true"), ("500", "true"), ("200", "false"), ("500", "false")}, stored
    assert len(set(by_labels.values())) == 4, f"each label set needs its own series hash: {by_labels}"

    resp = client.get("prometheus/api/v1/query", params={"query": metric_name, "time": ts_ms / 1000 + 30})
    assert resp.status_code == 200, resp.text
    series = {(s["metric"]["code"], s["metric"]["ok"]): float(s["value"][1]) for s in resp.json()["data"]["result"]}
    assert series == {
        ("200", "true"): 1.0,
        ("500", "true"): 2.0,
        ("200", "false"): 3.0,
        ("500", "false"): 4.0,
    }, f"PromQL must return one series per label set with its own value: {resp.text[:800]}"
