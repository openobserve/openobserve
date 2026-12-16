"""SELECT DISTINCT over FIRST_VALUE/LAST_VALUE window columns returns one row per partition, not an internal error (#16987 item 16)."""

from __future__ import annotations

import time

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name
from support.sse import read_sse_response
from support.wait import wait_until

SESSIONS = {"s1": ["home", "cart", "pay"], "s2": ["search", "item"], "s3": ["help"]}
SQL = (
    'SELECT DISTINCT sid, '
    'FIRST_VALUE(page) OVER (PARTITION BY sid ORDER BY _timestamp) AS first_page, '
    'LAST_VALUE(page) OVER (PARTITION BY sid ORDER BY _timestamp '
    'ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS last_page '
    'FROM "{stream}"'
)
EXPECTED = sorted((sid, pages[0], pages[-1]) for sid, pages in SESSIONS.items())


def _body(sql: str, size: int) -> dict:
    now = int(time.time() * 1_000_000)
    return {"query": {"sql": sql, "start_time": now - 3_600_000_000, "end_time": now + 60_000_000,
                      "from": 0, "size": size}}


def _count(client: OpenObserveClient, stream: str) -> int | None:
    hits = client.post("_search?type=logs", json=_body(f'SELECT count(*) AS c FROM "{stream}"', 1)).json().get("hits")
    return hits[0].get("c") if hits else None


@pytest.fixture(scope="module")
def stream(client: OpenObserveClient):
    name = unique_name("lpf2a_distinct_window")
    now = int(time.time() * 1_000_000)
    rows = [{"_timestamp": now - 600_000_000 + i * 1_000_000 + j * 10_000_000, "sid": sid, "page": page}
            for j, (sid, pages) in enumerate(SESSIONS.items()) for i, page in enumerate(pages)]
    resp = client.post(f"{name}/_json", json=rows)
    assert resp.status_code == 200, f"ingest: {resp.status_code} {resp.text[:200]}"
    wait_until(lambda: _count(client, name) == len(rows), timeout=60, interval=1.0,
               msg=f"{name} never became searchable")
    yield name
    client.delete(f"streams/{name}?type=logs")


def _rows(hits: list[dict]) -> list[tuple]:
    return sorted((h.get("sid"), h.get("first_page"), h.get("last_page")) for h in hits)


@pytest.mark.parametrize("size", [50, -1])
def test_search_returns_one_row_per_partition(client: OpenObserveClient, stream: str, size: int):
    resp = client.post("_search?type=logs&use_cache=false", json=_body(SQL.format(stream=stream), size))
    assert resp.status_code == 200, f"_search size={size}: {resp.status_code} {resp.text[:300]}"
    body = resp.json()
    assert not body.get("function_error"), f"_search size={size} reported: {body.get('function_error')}"
    assert _rows(body["hits"]) == EXPECTED


@pytest.mark.parametrize("size", [50, -1])
def test_search_stream_returns_one_row_per_partition(client: OpenObserveClient, stream: str, size: int):
    resp = client.post("_search_stream?type=logs&search_type=ui&use_cache=false", json=_body(SQL.format(stream=stream), size))
    assert resp.status_code == 200, f"_search_stream size={size}: {resp.status_code} {resp.text[:300]}"
    assert "event: error" not in resp.text, f"_search_stream size={size} errored: {resp.text[:300]}"
    assert _rows(read_sse_response(resp)["results"]["hits"]) == EXPECTED
