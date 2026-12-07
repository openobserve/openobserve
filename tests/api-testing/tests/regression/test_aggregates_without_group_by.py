"""Statistical and bitwise aggregates with no GROUP BY must return one row, not a 400 about `_timestamp`."""

from __future__ import annotations

import math
import time
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import search_payload, unique_name
from support.wait import wait_until

X_VALUES = [2, 4, 4, 4, 5, 5, 7, 9]
BITS = [1, 2, 4, 8, 1, 2, 4, 8]
NAMES = ["api", "web", "db", "auth", "api", "web", "db", "auth"]
ROWS = len(X_VALUES)


@pytest.fixture(scope="module")
def stream(client: OpenObserveClient) -> Generator[str, None, None]:
    name = unique_name("e2e_agg_no_group_by")
    now_us = int(time.time() * 1_000_000)
    records = [
        {
            "_timestamp": now_us - i * 1_000_000,
            "x": x,
            "y": 2 * x + 1,
            "flag": i % 2 == 0,
            "bits": BITS[i],
            "name": NAMES[i],
        }
        for i, x in enumerate(X_VALUES)
    ]
    try:
        client.streams.ingest_json(name, records)
        wait_until(
            lambda: [h.get("c") for h in _hits(_search(client, f'SELECT count(*) AS c FROM "{name}"'))] == [ROWS],
            timeout=60,
            interval=1.0,
            msg=f"{name} not searchable",
        )
        yield name
    finally:
        deleted = client.streams.delete(name)
        assert deleted.status_code == 200, f"deleting {name}: HTTP {deleted.status_code} {deleted.text[:200]}"


def _search(client: OpenObserveClient, sql: str):
    now_us = int(time.time() * 1_000_000)
    body = search_payload(sql, start_time=now_us - 3_600_000_000, end_time=now_us + 60_000_000, size=100)
    return client.post("_search?type=logs", json=body)


def _hits(resp) -> list[dict[str, Any]]:
    resp.raise_for_status()
    return resp.json().get("hits", [])


def _single_value(client: OpenObserveClient, stream: str, expr: str) -> Any:
    resp = _search(client, f'SELECT {expr} AS v FROM "{stream}"')
    assert resp.status_code == 200, f"{expr}: HTTP {resp.status_code} {resp.text[:400]}"
    hits = resp.json().get("hits", [])
    assert len(hits) == 1, f"{expr}: expected one row, got {hits}"
    return hits[0]["v"]


NUMERIC_AGGREGATES = [
    pytest.param("stddev(x)", math.sqrt(32 / 7), id="stddev"),
    pytest.param("stddev_samp(x)", math.sqrt(32 / 7), id="stddev_samp"),
    pytest.param("stddev_pop(x)", 2.0, id="stddev_pop"),
    pytest.param("var_samp(x)", 32 / 7, id="var_samp"),
    pytest.param("var_pop(x)", 4.0, id="var_pop"),
    pytest.param("corr(x, y)", 1.0, id="corr"),
    pytest.param("covar_samp(x, y)", 64 / 7, id="covar_samp"),
    pytest.param("regr_slope(y, x)", 2.0, id="regr_slope"),
    pytest.param("bit_or(bits)", 15, id="bit_or"),
    pytest.param("bit_and(bits)", 0, id="bit_and"),
    pytest.param("percentile_cont(0.5) WITHIN GROUP (ORDER BY x)", 4.5, id="percentile_cont_within_group"),
]


@pytest.mark.parametrize(("expr", "expected"), NUMERIC_AGGREGATES)
def test_numeric_aggregate_without_group_by(client: OpenObserveClient, stream: str, expr: str, expected: float):
    assert _single_value(client, stream, expr) == pytest.approx(expected, rel=1e-6)


@pytest.mark.parametrize(("expr", "expected"), [("bool_and(flag)", False), ("bool_or(flag)", True)])
def test_bool_aggregate_without_group_by(client: OpenObserveClient, stream: str, expr: str, expected: bool):
    assert _single_value(client, stream, expr) is expected


def test_string_agg_without_group_by(client: OpenObserveClient, stream: str):
    value = _single_value(client, stream, "string_agg(name, ',')")
    assert sorted(value.split(",")) == sorted(NAMES), value
