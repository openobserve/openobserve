"""Traces SQL engine fixes: subquery histograms, ORDER BY ratio, alias.* (ENT#3424, ENT#3759)."""

from __future__ import annotations

import logging
import secrets
import time
from collections.abc import Generator
from dataclasses import dataclass
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.otlp_json import span, traces_request
from support.sse import read_sse_frames
from support.wait import wait_until

logger = logging.getLogger(__name__)

HOUR_NS = 3_600_000_000_000
SEC_NS = 1_000_000_000
HOUR_US = 3_600_000_000
SERVICE = "e2e-traces-sql-engine"


@dataclass
class Spread:
    stream: str
    window: tuple[int, int]
    long_spans: int


def _new_stream(item: str) -> str:
    return f"e2e_tsql_{item}_{secrets.token_hex(4)}"


def _ingest(client: OpenObserveClient, stream: str, spans: list[dict[str, Any]]) -> None:
    for i in range(0, len(spans), 500):
        resp = client.post(
            "v1/traces", json=traces_request(spans[i : i + 500], service=SERVICE), headers={"stream-name": stream}
        )
        assert resp.status_code == 200, f"Precondition: traces must ingest, got {resp.status_code}: {resp.text}"


def _span(start_ns: int, name: str = "op", *, error: bool = False, attrs: list | None = None) -> dict[str, Any]:
    sp = span(name, trace_id=secrets.token_hex(16), span_id=secrets.token_hex(8), time_unix_nano=start_ns)
    sp["status"] = {"code": 2 if error else 1}
    if attrs:
        sp["attributes"] = attrs
    return sp


def _search(client: OpenObserveClient, sql: str, window: tuple[int, int], size: int = 100) -> list[dict[str, Any]]:
    body = {"query": {"sql": sql, "start_time": window[0], "end_time": window[1], "from": 0, "size": size}}
    resp = client.post("_search", params={"type": "traces", "use_cache": "false"}, json=body)
    assert resp.status_code == 200, f"{sql}: {resp.status_code} {resp.text[:500]}"
    return resp.json()["hits"]


def _stream_frames(
    client: OpenObserveClient, sql: str, window: tuple[int, int], use_cache: bool
) -> list[tuple[str, dict[str, Any]]]:
    body = {"query": {"sql": sql, "start_time": window[0], "end_time": window[1], "from": 0, "size": -1}}
    params = {"type": "traces", "search_type": "ui", "use_cache": str(use_cache).lower()}
    resp = client.post("_search_stream", params=params, json=body, timeout=180)
    assert resp.status_code == 200, f"{sql}: {resp.status_code} {resp.text[:500]}"
    frames = read_sse_frames(resp)
    errors = [data for event, data in frames if event == "error"]
    assert not errors, f"{sql} streamed an error: {errors}"
    return frames


def _metas(frames: list[tuple[str, dict[str, Any]]]) -> list[dict[str, Any]]:
    return [data for event, data in frames if event == "search_response_metadata"]


def _hits(frames: list[tuple[str, dict[str, Any]]]) -> list[dict[str, Any]]:
    metas = _metas(frames)
    hits = [data.get("hits") or [] for event, data in frames if event == "search_response_hits"]
    # Streaming-aggs frames each hold every bucket merged so far; other partitions stream disjoint rows.
    if any(meta.get("streaming_aggs") for meta in metas):
        return hits[-1] if hits else []
    return [hit for frame in hits for hit in frame]


def _stream(client: OpenObserveClient, sql: str, window: tuple[int, int], use_cache: bool) -> list[dict[str, Any]]:
    return _hits(_stream_frames(client, sql, window, use_cache))


def _count(client: OpenObserveClient, stream: str, window: tuple[int, int]) -> int:
    hits = _search(client, f'SELECT count(*) AS c FROM "{stream}"', window)
    return int(hits[0]["c"]) if hits else 0


def _wait_for(client: OpenObserveClient, stream: str, window: tuple[int, int], spans: int) -> None:
    wait_until(
        lambda: _count(client, stream, window) >= spans,
        timeout=90,
        interval=1,
        msg=f"{stream}: all {spans} spans must become searchable",
    )


def _flush(client: OpenObserveClient) -> None:
    # The planner sizes aggregation partitions from parquet files only, so memtable rows would plan as one.
    resp = client.put("node/flush", prefix="")
    assert resp.status_code == 200, f"node/flush: {resp.status_code} {resp.text}"


def _bucket_sum(hits: list[dict[str, Any]]) -> int:
    return sum(int(hit["c"]) for hit in hits)


def _delete_stream(client: OpenObserveClient, stream: str) -> None:
    try:
        client.streams.delete(stream, type_="traces")
    except Exception as e:
        logger.warning("could not delete trace stream %s: %s", stream, e)


@pytest.fixture
def trace_stream(client: OpenObserveClient, request: pytest.FixtureRequest) -> Generator[str, None, None]:
    name = _new_stream(request.node.originalname.removeprefix("test_")[:12])
    yield name
    _delete_stream(client, name)


@pytest.fixture(scope="module")
def spread(client: OpenObserveClient) -> Generator[Spread, None, None]:
    """20 traces of 6 spans placed 6 h apart over 35 h, and 20 traces of 3 spans; HAVING count(*) >= 6 keeps 120 spans."""
    stream = _new_stream("3424")
    top = time.time_ns() // HOUR_NS * HOUR_NS - HOUR_NS
    spans = []
    for i in range(40):
        trace_id = secrets.token_hex(16)
        for k in range(6 if i < 20 else 3):
            start = top - (k * 6 + i % 6) * HOUR_NS - (i * 37 % 3600) * SEC_NS
            spans.append(span(f"op{k}", trace_id=trace_id, span_id=secrets.token_hex(8), time_unix_nano=start))
    # Over two days, so an aggregation over the window is cut into time partitions.
    window = ((top - 72 * HOUR_NS) // 1000, top // 1000 + 1)
    _ingest(client, stream, spans)
    _wait_for(client, stream, window, len(spans))
    _flush(client)
    yield Spread(stream=stream, window=window, long_spans=120)
    _delete_stream(client, stream)


def _having(stream: str) -> str:
    return f'SELECT trace_id FROM "{stream}" GROUP BY trace_id HAVING count(*) >= 6'


SHAPES_3424_P1 = {
    "subquery": "SELECT histogram(_timestamp, '1 hour') AS t, count(*) AS c FROM \"{s}\" "
    "WHERE trace_id IN ({sub}) GROUP BY t ORDER BY t",
    "cte": "WITH x AS ({sub}) SELECT histogram(_timestamp, '1 hour') AS t, count(*) AS c FROM \"{s}\" "
    "WHERE trace_id IN (SELECT trace_id FROM x) GROUP BY t ORDER BY t",
    "from-subquery": "SELECT histogram(_timestamp, '1 hour') AS t, count(*) AS c "
    'FROM (SELECT * FROM "{s}" WHERE trace_id IN ({sub})) GROUP BY t ORDER BY t',
}
SELF_JOIN_3424_P2 = (
    "SELECT histogram(a._timestamp, '1 hour') AS t, count(*) AS c FROM \"{s}\" a "
    "JOIN ({sub}) b ON a.trace_id = b.trace_id GROUP BY t ORDER BY t"
)


def _assert_histogram_counts_every_span(client: OpenObserveClient, spread: Spread, template: str) -> None:
    sub = _having(spread.stream)
    plain = f"SELECT histogram(_timestamp, '1 hour') AS t, count(*) AS c FROM \"{spread.stream}\" GROUP BY t"
    # Flushed files reach the file list the planner slices by a little later, as in the sibling slicing tests.
    wait_until(
        lambda: len(_metas(_stream_frames(client, plain, spread.window, use_cache=False))) > 1,
        timeout=90,
        interval=2,
        msg="Precondition: a plain histogram over the window must run in more than one partition",
    )
    count_sql = f'SELECT count(*) AS c FROM "{spread.stream}" WHERE trace_id IN ({sub})'
    assert _search(client, count_sql, spread.window)[0]["c"] == spread.long_spans, "Precondition: plain count(*)"

    sql = template.format(s=spread.stream, sub=sub)
    for label, use_cache in (("uncached", False), ("cached", True), ("cached again", True)):
        hits = _stream(client, sql, spread.window, use_cache)
        assert _bucket_sum(hits) == spread.long_spans, (
            f"{label} _search_stream: histogram buckets sum to {_bucket_sum(hits)}, count(*) is {spread.long_spans}"
        )
    hits = _search(client, sql, spread.window, size=-1)
    assert _bucket_sum(hits) == spread.long_spans, f"_search: buckets sum to {_bucket_sum(hits)}"


@pytest.mark.parametrize("shape", list(SHAPES_3424_P1))
def test_3424_p1_histogram_over_whole_trace_subquery_counts_every_span(
    client: OpenObserveClient, spread: Spread, shape: str
):
    """ENT#3424 P1: histogram() with a whole-trace HAVING subquery or CTE lost spans cut by time partitions."""
    _assert_histogram_counts_every_span(client, spread, SHAPES_3424_P1[shape])


def test_3424_p2_histogram_over_self_join_counts_every_span(client: OpenObserveClient, spread: Spread):
    """ENT#3424 P2: a self-join on the HAVING subquery with histogram() must count what count(*) counts."""
    _assert_histogram_counts_every_span(client, spread, SELF_JOIN_3424_P2)


@pytest.mark.parametrize("endpoint", ["_search", "_search_stream"])
def test_b73_order_by_ratio_then_column(client: OpenObserveClient, trace_stream: str, endpoint: str):
    """ENT#3759 B73: ORDER BY errors * 1.0 / spans DESC, spans DESC came back sorted by spans only."""
    # (spans, errors) per status code: ratio order is the reverse of spans order, and 504/503 tie on ratio.
    plan = {"200": (40, 0), "500": (20, 10), "402": (10, 9), "504": (8, 8), "503": (5, 5)}
    base = time.time_ns() - 30 * 60 * SEC_NS
    spans = []
    for code, (total, errors) in plan.items():
        attrs = [{"key": "http.status_code", "value": {"intValue": code}}]
        spans += [_span(base + len(spans) * SEC_NS // 10, error=i < errors, attrs=attrs) for i in range(total)]
    window = (base // 1000 - 1_000_000, base // 1000 + 60_000_000)
    _ingest(client, trace_stream, spans)
    _wait_for(client, trace_stream, window, len(spans))

    sql = (
        "SELECT http_status_code, count(*) AS spans, count(*) FILTER (WHERE span_status = 'ERROR') AS errors "
        f'FROM "{trace_stream}" GROUP BY http_status_code ORDER BY errors * 1.0 / spans DESC, spans DESC'
    )
    hits = _search(client, sql, window) if endpoint == "_search" else _stream(client, sql, window, False)
    got = [(str(h["http_status_code"]), h["spans"], h["errors"]) for h in hits]
    expected = [("504", 8, 8), ("503", 5, 5), ("402", 10, 9), ("500", 20, 10), ("200", 40, 0)]
    assert got == expected, f"{endpoint}: rows must be ranked by error ratio, then spans; got {got}"


def test_b74_alias_star_returns_every_column(client: OpenObserveClient, trace_stream: str):
    """ENT#3759 B74: `SELECT a.*` failed on duplicate a._timestamp, and with a JOIN kept only 3 columns of a."""
    base = time.time_ns() - 30 * 60 * SEC_NS
    spans = []
    for i in range(10):
        root = _span(base + i * SEC_NS, "root")
        child = span("child", trace_id=root["traceId"], span_id=secrets.token_hex(8), time_unix_nano=base + i * SEC_NS)
        child["parentSpanId"] = root["spanId"]
        spans += [root, child]
    window = (base // 1000 - 1_000_000, base // 1000 + 60_000_000)
    _ingest(client, trace_stream, spans)
    _wait_for(client, trace_stream, window, len(spans))

    # Null cells are left out of a hit, so columns are compared span by span.
    star = {hit["span_id"]: set(hit) for hit in _search(client, f'SELECT * FROM "{trace_stream}"', window)}
    assert len(star) == len(spans), f"Precondition: SELECT * returns every span, got {len(star)}"

    alias = _search(client, f'SELECT a.* FROM "{trace_stream}" a LIMIT 5', window)
    assert len(alias) == 5, f"SELECT a.* must return 5 rows, got {len(alias)}"
    for hit in alias:
        assert set(hit) == star[hit["span_id"]], f"a.* columns differ from SELECT *: {sorted(set(hit))}"

    join = (
        f'SELECT a.*, b.operation_name AS callee FROM "{trace_stream}" a '
        f'JOIN "{trace_stream}" b ON a.trace_id = b.trace_id LIMIT 5'
    )
    joined = _search(client, join, window)
    assert len(joined) == 5, f"the JOIN must return 5 rows, got {len(joined)}"
    for hit in joined:
        assert "span_id" in hit, f"the JOIN dropped columns of a: {sorted(hit)}"
        assert "callee" in hit, f"the JOIN row lost its callee column: {sorted(hit)}"
        missing = star[hit["span_id"]] - set(hit)
        assert not missing, f"the JOIN dropped columns of a: {sorted(missing)}"
