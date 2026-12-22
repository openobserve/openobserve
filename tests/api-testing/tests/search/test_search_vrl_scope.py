"""Where a search's VRL runs: on the page cut from the rows, and never on field values (openobserve#17839)."""

from __future__ import annotations

import base64
import time
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name
from support.sse import read_sse_frames
from support.wait import wait_until

ROWS = 25
FANOUT_VRL = "#ResultArray#\n. = flatten(map_values(.) -> |r| { [r, r] })\n."


def _b64(text: str) -> str:
    return base64.b64encode(text.encode()).decode()


@pytest.fixture(scope="module")
def vrl_stream(client: OpenObserveClient) -> Generator[tuple[str, int], None, None]:
    """Rows in the newest minute and older ones, so a streaming search reads several partitions."""
    stream = unique_name("pt_vrl_scope")
    now = int(time.time()) * 1_000_000
    rows = [{"_timestamp": now - (i + 1) * 1_000_000, "seq": i, "kind": f"k{i % 3}"} for i in range(5)]
    rows += [{"_timestamp": now - (i + 1) * 600_000_000, "seq": 5 + i, "kind": f"k{(5 + i) % 3}"} for i in range(20)]
    client.streams.ingest_json(stream, rows)
    wait_until(lambda: len(_stream_hits(client, stream, now, 100)) == ROWS, timeout=30, msg="rows not stored")
    yield stream, now
    client.streams.delete(stream)


def _window(now: int) -> tuple[int, int]:
    return now - 12 * 3_600_000_000, now + 1_000_000


def _stream_hits(
    client: OpenObserveClient, stream: str, now: int, size: int, query_fn: str | None = None, offset: int = 0
) -> list[dict[str, Any]]:
    start, end = _window(now)
    query: dict[str, Any] = {
        "sql": f'SELECT * FROM "{stream}"',
        "start_time": start,
        "end_time": end,
        "from": offset,
        "size": size,
    }
    if query_fn:
        query["query_fn"] = _b64(query_fn)
    resp = client.post(
        "_search_stream",
        params={"type": "logs", "search_type": "ui", "use_cache": "false"},
        json={"query": query},
        stream=True,
    )
    assert resp.status_code == 200, resp.text
    frames = read_sse_frames(resp)
    assert not [d for e, d in frames if e == "error"], frames
    return [h for e, d in frames if e == "search_response_hits" for h in d.get("hits", [])]


def _values(client: OpenObserveClient, stream: str, now: int, vrl_fn: str) -> dict[str, int]:
    start, end = _window(now)
    payload = {
        "fields": ["kind"],
        "size": 10,
        "no_count": False,
        "regions": [],
        "clusters": [],
        "vrl_fn": _b64(vrl_fn),
        "start_time": start,
        "end_time": end,
        "timeout": 30000,
        "stream_name": stream,
        "stream_type": "logs",
        "use_cache": False,
        "sql": _b64(f'SELECT * FROM "{stream}"'),
    }
    resp = client.post("_values_stream", json=payload, stream=True)
    assert resp.status_code == 200, resp.text
    hits = [h for e, d in read_sse_frames(resp) if e == "search_response_hits" for h in d.get("hits", [])]
    assert [h["field"] for h in hits] == ["kind"], hits
    return {v["zo_sql_key"]: v["zo_sql_num"] for v in hits[0]["values"]}


@pytest.mark.parametrize("vrl", [".zo_sql_num = 999\n.", '.zo_sql_key = "rewritten"\n.'], ids=["count", "key"])
def test_values_stream_ignores_the_page_vrl(client: OpenObserveClient, vrl_stream: tuple[str, int], vrl: str):
    """openobserve#17839: the logs page VRL ran on the GROUP BY rows of /_values_stream and rewrote the values."""
    stream, now = vrl_stream
    assert _values(client, stream, now, vrl) == {"k0": 9, "k1": 8, "k2": 8}


def test_a_row_vrl_drops_rows_from_its_page_alone(client: OpenObserveClient, vrl_stream: tuple[str, int]):
    """`from` and `size` count rows before the VRL, so pages neither repeat nor skip rows and are not refilled."""
    stream, now = vrl_stream
    drop_odd = "if mod(to_int!(.seq), 2) == 1 { abort }\n."
    pages = [[h["seq"] for h in _stream_hits(client, stream, now, 10, drop_odd, start)] for start in (0, 10, 20)]
    assert pages == [[0, 2, 4, 6, 8], [10, 12, 14, 16, 18], [20, 22, 24]]


@pytest.mark.parametrize("size", [3, 8])
def test_a_result_array_vrl_runs_once_on_the_page(client: OpenObserveClient, vrl_stream: tuple[str, int], size: int):
    """A #ResultArray# VRL sees the whole page even across partitions, and the rows it adds are all returned."""
    stream, now = vrl_stream
    count = "#ResultArray#\n. = [{\"rows\": length(array!(.))}]\n."
    assert [h["rows"] for h in _stream_hits(client, stream, now, size, count)] == [size]

    seqs = [h["seq"] for h in _stream_hits(client, stream, now, size, FANOUT_VRL)]
    assert seqs == [i // 2 for i in range(size * 2)], seqs
