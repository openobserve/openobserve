"""A search with no LIMIT and no positive size returns one default page in total (openobserve#18617)."""

from __future__ import annotations

import os
import time
from collections.abc import Generator
from typing import NamedTuple

import pytest

from support.client import OpenObserveClient
from support.factories import search_payload, unique_name
from support.sse import read_sse_frames
from support.wait import wait_until

DEFAULT_LIMIT = int(os.environ.get("ZO_QUERY_DEFAULT_LIMIT", "1000"))
CAPPED_MSG = "Warn: results are capped to meet default limit"
SECOND = 1_000_000
# The streaming engine searches the newest ZO_SEARCH_MINI_PARTITION_DURATION_SECS (60) as its own partition.
MINI_PARTITION = 60 * SECOND
# Each partition must hold more than one default page, or a per-partition cap goes unnoticed.
PER_PARTITION = 2 * DEFAULT_LIMIT
ROWS = 2 * PER_PARTITION
SEARCH_PARAMS = {"type": "logs", "use_cache": "false"}


class Seeded(NamedTuple):
    stream: str
    start: int
    end: int


class Result(NamedTuple):
    seqs: list[int]
    is_partial: bool
    errors: list[str]
    sizes: set[int]
    partitions: dict[tuple[int, int], int]


def _search_stream(client: OpenObserveClient, seeded: Seeded, sql: str, size: int, from_: int = 0) -> Result:
    body = search_payload(sql, start_time=seeded.start, end_time=seeded.end, size=size, from_=from_)
    resp = client.post("_search_stream", params=SEARCH_PARAMS, json=body)
    assert resp.status_code == 200, resp.text[:500]

    seqs, errors, sizes, partitions = [], [], set(), {}
    is_partial, window = False, None
    for event, data in read_sse_frames(resp):
        assert event != "error", data
        if event == "search_response_metadata":
            results = data["results"]
            window = (data["time_offset"]["start_time"], data["time_offset"]["end_time"])
            is_partial = is_partial or results["is_partial"]
            sizes.add(results["size"])
            errors += [e for e in results.get("function_error", []) if e not in errors]
        elif event == "search_response_hits" and data["hits"]:
            seqs += [hit["seq"] for hit in data["hits"]]
            partitions[window] = partitions.get(window, 0) + len(data["hits"])
    return Result(seqs, is_partial, errors, sizes, partitions)


def _search(client: OpenObserveClient, seeded: Seeded, sql: str, size: int, from_: int = 0) -> Result:
    body = search_payload(sql, start_time=seeded.start, end_time=seeded.end, size=size, from_=from_)
    resp = client.post("_search", params=SEARCH_PARAMS, json=body)
    assert resp.status_code == 200, resp.text[:500]
    data = resp.json()
    seqs = [hit["seq"] for hit in data["hits"]]
    return Result(seqs, data["is_partial"], data.get("function_error", []), {data["size"]}, {})


ENDPOINTS = {"_search_stream": _search_stream, "_search": _search}


@pytest.fixture(scope="module")
def seeded(client: OpenObserveClient) -> Generator[Seeded, None, None]:
    """`seq` counts newest first: the first half lands in the newest partition, the rest in the older one."""
    stream = unique_name("pt_default_page")
    end = int(time.time()) * SECOND
    seeded = Seeded(stream, end - 600 * SECOND, end)
    rows = [{"_timestamp": end - (i + 1) * 10_000, "seq": i} for i in range(PER_PARTITION)]
    rows += [{"_timestamp": end - 2 * MINI_PARTITION - i * 10_000, "seq": PER_PARTITION + i} for i in range(PER_PARTITION)]
    try:
        client.streams.ingest_json(stream, rows)

        def stored() -> bool:
            body = search_payload(f'SELECT count(*) AS c FROM "{stream}"', start_time=seeded.start, end_time=end)
            resp = client.post("_search", params=SEARCH_PARAMS, json=body)
            return resp.status_code == 200 and resp.json()["hits"][0]["c"] == ROWS

        wait_until(stored, timeout=60, msg=f"{stream} did not store {ROWS} rows")

        # With a single partition the regression cases would also pass without the fix.
        result = _search_stream(client, seeded, f'SELECT * FROM "{stream}"', ROWS)
        assert result.partitions == {
            (end - MINI_PARTITION, end): PER_PARTITION,
            (seeded.start, end - MINI_PARTITION): PER_PARTITION,
        }
        assert result.seqs == list(range(ROWS))

        yield seeded
    finally:
        client.streams.delete(stream)


@pytest.mark.parametrize("size", [0, -1])
@pytest.mark.parametrize("endpoint", list(ENDPOINTS))
def test_no_limit_and_no_size_returns_one_capped_page_in_total(
    client: OpenObserveClient, seeded: Seeded, endpoint: str, size: int
):
    result = ENDPOINTS[endpoint](client, seeded, f'SELECT * FROM "{seeded.stream}"', size)
    assert result.seqs == list(range(DEFAULT_LIMIT)), f"{len(result.seqs)} rows"
    assert result.sizes == {DEFAULT_LIMIT}
    assert result.is_partial is True
    assert result.errors == [CAPPED_MSG]


@pytest.mark.parametrize(
    "from_",
    [DEFAULT_LIMIT, DEFAULT_LIMIT * 3 // 2, PER_PARTITION, ROWS - DEFAULT_LIMIT],
)
def test_streamed_default_page_past_an_offset_loses_no_rows(client: OpenObserveClient, seeded: Seeded, from_: int):
    """openobserve#18617: each partition was cut to the default limit before `from` skipped rows."""
    result = _search_stream(client, seeded, f'SELECT * FROM "{seeded.stream}"', -1, from_)
    assert result.seqs == list(range(from_, from_ + DEFAULT_LIMIT)), f"{len(result.seqs)} rows"
    more_rows = from_ + DEFAULT_LIMIT < ROWS
    assert result.is_partial is more_rows
    assert result.errors == ([CAPPED_MSG] if more_rows else [])


def test_a_positive_size_pages_across_partitions(client: OpenObserveClient, seeded: Seeded):
    from_ = PER_PARTITION - 50
    result = _search_stream(client, seeded, f'SELECT * FROM "{seeded.stream}"', 100, from_)
    assert result.seqs == list(range(from_, from_ + 100))
    assert result.sizes == {100}
    assert result.is_partial is False, result.errors


@pytest.mark.parametrize("endpoint", list(ENDPOINTS))
def test_a_sql_limit_above_the_default_is_honoured(client: OpenObserveClient, seeded: Seeded, endpoint: str):
    limit = PER_PARTITION + DEFAULT_LIMIT // 2
    result = ENDPOINTS[endpoint](client, seeded, f'SELECT * FROM "{seeded.stream}" LIMIT {limit}', -1)
    assert result.seqs == list(range(limit)), f"{len(result.seqs)} rows"
    assert result.sizes == {limit}
    assert result.is_partial is False, result.errors


@pytest.mark.parametrize("endpoint", list(ENDPOINTS))
def test_a_result_under_the_default_limit_is_not_flagged(client: OpenObserveClient, seeded: Seeded, endpoint: str):
    first, stop = PER_PARTITION - DEFAULT_LIMIT // 2, PER_PARTITION + DEFAULT_LIMIT // 2 - 1
    sql = f'SELECT * FROM "{seeded.stream}" WHERE seq >= {first} AND seq < {stop}'
    result = ENDPOINTS[endpoint](client, seeded, sql, -1)
    assert result.seqs == list(range(first, stop)), f"{len(result.seqs)} rows"
    assert result.is_partial is False, result.errors
    assert result.errors == []
