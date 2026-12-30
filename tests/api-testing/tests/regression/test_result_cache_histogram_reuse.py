"""Cached searches return only the buckets and rows the uncached query would (#16539, #16641, #16644, #16651, #16650).

Since #17550 and #17609 histograms are cached only by the streaming aggregation cache, so they go through
`_search_stream`; since #17631 row queries have no result cache, and their checks guard the plain search.
"""

from __future__ import annotations

import time
from collections import Counter
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.sse import read_sse_frames
from support.wait import wait_until
from tests.regression.test_rows_cache_time_cells import _Server, server  # noqa: F401

HOUR = 3_600_000_000
MINUTE = 60_000_000


def _seed(server: _Server, stream: str, stamps: list[int]) -> OpenObserveClient:  # noqa: F811
    """Ingest one row per stamp and wait until every row is searchable, on a server that caches the hours they fill."""
    server.start(ZO_INGEST_ALLOWED_UPTO="48")
    client = OpenObserveClient(base_url=server.base)
    resp = client.post(f"{stream}/_json", json=[{"_timestamp": ts, "i": i} for i, ts in enumerate(stamps)])
    assert resp.status_code == 200, resp.text
    assert resp.json()["status"][0]["successful"] == len(stamps), resp.text
    server.restart_with_cacheable_past()

    def all_visible() -> bool:
        hits, _ = _search(client, f'SELECT count(*) AS c FROM "{stream}"', min(stamps), max(stamps) + 1, False)
        return bool(hits) and hits[0]["c"] == len(stamps)

    wait_until(all_visible, timeout=60, interval=1, msg=f"{stream} never showed {len(stamps)} rows")
    return client


def _search(
    client: OpenObserveClient, sql: str, start: int, end: int, use_cache: bool, **query: Any
) -> tuple[list[dict[str, Any]], int]:
    """(hits, result_cache_ratio) of one /_search call."""
    body = {"query": {"sql": sql, "start_time": start, "end_time": end, "from": 0, "size": 100, **query}}
    resp = client.post("_search", params={"type": "logs", "use_cache": str(use_cache).lower()}, json=body)
    assert resp.status_code == 200, f"{sql}: {resp.status_code} {resp.text}"
    body = resp.json()
    return body["hits"], body.get("result_cache_ratio", 0)


def _stream(client: OpenObserveClient, sql: str, start: int, end: int, **query: Any) -> list[dict[str, Any]]:
    """The final rows of one cached `_search_stream` call that the aggregation cache served."""
    body = {"query": {"sql": sql, "start_time": start, "end_time": end, "from": 0, "size": -1, **query}}
    params = {"type": "logs", "search_type": "ui", "use_cache": "true"}
    resp = client.post("_search_stream", params=params, json=body)
    assert resp.status_code == 200, f"{sql}: {resp.status_code} {resp.text[:500]}"
    frames = read_sse_frames(resp)
    assert not [d for e, d in frames if e == "error"], f"error frames: {frames}"
    assert any(d.get("streaming_aggs") for e, d in frames if e == "search_response_metadata"), (
        f"{sql} was not served by the aggregation cache: {frames}"
    )
    # Each streaming-aggs hits frame holds every bucket merged so far, so the last one is the answer.
    hits = [d.get("hits", []) for e, d in frames if e == "search_response_hits"]
    return hits[-1] if hits else []


def _wait_streaming_aggs(client: OpenObserveClient, stream: str, start: int, end: int) -> None:
    """Flush the rows to files and wait until a histogram over them plans on the aggregation cache."""
    # The planner sizes the query from the file list, and a zero-cost query under two days skips the cache.
    flush = client.put("node/flush", prefix="")
    assert flush.status_code == 200, f"node/flush: {flush.status_code} {flush.text}"
    # A distinct alias keeps this probe's cache files apart from the queries under test.
    sql = f"SELECT histogram(_timestamp, '1 hour') AS ts, count(*) AS probe_c FROM \"{stream}\" GROUP BY ts ORDER BY ts DESC"

    def planned() -> bool:
        body = {"query": {"sql": sql, "start_time": start, "end_time": end, "from": 0, "size": -1}}
        params = {"type": "logs", "search_type": "ui", "use_cache": "false"}
        resp = client.post("_search_stream", params=params, json=body)
        if resp.status_code != 200:
            return False
        return any(d.get("streaming_aggs") for e, d in read_sse_frames(resp) if e == "search_response_metadata")

    wait_until(
        planned,
        timeout=90,
        interval=2,
        msg="precondition: histograms never planned on the aggregation cache (needs ZO_AGGS_MIN_NUM_PARTITIONS_SECS=0)",
    )


def _bucket_key(ts: int, step: int, offset: int = 0) -> str:
    """The `histogram()` key label of the bucket holding `ts`, for buckets of `step` shifted by `offset`."""
    local = (ts + offset) // step * step
    return datetime.fromtimestamp(local / 1_000_000, UTC).strftime("%Y-%m-%dT%H:%M:%S")


def _expected_buckets(stamps: list[int], start: int, end: int, step: int, offset: int = 0) -> list[dict[str, Any]]:
    counts = Counter(_bucket_key(ts, step, offset) for ts in stamps if start <= ts < end)
    return [{"ts": key, "c": n} for key, n in sorted(counts.items(), reverse=True)]


def _sorted(hits: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Buckets newest first; a histogram without ORDER BY has no defined row order."""
    return sorted(hits, key=lambda h: h["ts"], reverse=True)


@pytest.mark.parametrize(
    ("histogram_tz", "request_tz"),
    [("'+05:30'", None), (None, "Asia/Kolkata")],
    ids=["histogram-argument", "request-timezone"],
)
def test_cached_non_utc_day_histogram_keeps_local_bucket_edges(
    server: _Server,  # noqa: F811
    temp_stream_name: str,
    histogram_tz: str | None,
    request_tz: str | None,
):
    """#16539 / #16641: a cached non-UTC '1 day' histogram keeps zone-aligned buckets."""
    now = int(time.time()) * 1_000_000
    stamps = [now - 40 * HOUR + k * 30 * MINUTE for k in range(80)]
    client = _seed(server, temp_stream_name, stamps)
    tz_arg = f", {histogram_tz}" if histogram_tz else ""
    sql = f"SELECT histogram(_timestamp, '1 day'{tz_arg}) AS ts, count(*) AS c FROM \"{temp_stream_name}\" GROUP BY ts"
    extra = {"timezone": request_tz} if request_tz else {}
    ist = int(timedelta(hours=5, minutes=30).total_seconds()) * 1_000_000
    day = 24 * HOUR

    inner = (now - 41 * HOUR, now - 20 * HOUR)
    outer = (now - 41 * HOUR, now - 10 * MINUTE)
    hits, _ = _search(client, sql, *inner, False, **extra)
    assert _sorted(hits) == _expected_buckets(stamps, *inner, day, ist), f"inner window: {hits}"
    _wait_streaming_aggs(client, temp_stream_name, *outer)
    for run in ("first", "repeated"):
        cached = _stream(client, sql, *inner, **extra)
        assert _sorted(cached) == _sorted(hits), f"{run} cached inner window: {cached}"
    cached = _stream(client, sql, *outer, **extra)
    uncached, _ = _search(client, sql, *outer, False, **extra)
    assert _sorted(uncached) == _expected_buckets(stamps, *outer, day, ist), f"uncached outer window: {uncached}"
    assert _sorted(cached) == _sorted(uncached), f"the cache changed the buckets: cached={cached} uncached={uncached}"


def test_cached_histogram_reuses_only_whole_buckets_inside_the_range(server: _Server, temp_stream_name: str):  # noqa: F811
    """#16644: a range ending mid-bucket reused the cached whole-bucket count for its last bucket."""
    top = int(time.time()) // 3600 * HOUR
    stamps = [top - 6 * HOUR + k * 10 * MINUTE for k in range(24)]
    client = _seed(server, temp_stream_name, stamps)
    sql = f"SELECT histogram(_timestamp, '1 hour') AS ts, count(*) AS c FROM \"{temp_stream_name}\" GROUP BY ts ORDER BY ts DESC"

    full = (top - 6 * HOUR, top - 2 * HOUR)
    _wait_streaming_aggs(client, temp_stream_name, *full)
    for run in ("first", "repeated"):
        hits = _stream(client, sql, *full)
        assert hits == _expected_buckets(stamps, *full, HOUR), f"{run} full range: {hits}"

    clipped = (top - 6 * HOUR, top - 2 * HOUR - 30 * MINUTE)
    expected = _expected_buckets(stamps, *clipped, HOUR)
    assert expected[0]["c"] == 3, f"precondition: the last bucket holds three rows inside the range: {expected}"
    cached = _stream(client, sql, *clipped)
    assert cached == expected, f"the last bucket counted rows past the range end: {cached}"
    assert _search(client, sql, *clipped, False)[0] == expected


def test_cached_ascending_limit_query_returns_the_earlier_prefix(server: _Server, temp_stream_name: str):  # noqa: F811
    """#16651: an earlier start on a cached ORDER BY _timestamp ASC LIMIT query kept the cached first rows."""
    top = int(time.time()) // 3600 * HOUR
    stamps = [top - 3 * HOUR + k * MINUTE for k in range(120)]
    client = _seed(server, temp_stream_name, stamps)
    sql = f'SELECT _timestamp FROM "{temp_stream_name}" ORDER BY _timestamp ASC LIMIT 5'

    later = (top - 2 * HOUR, top - HOUR)
    hits, _ = _search(client, sql, *later, True)
    assert [h["_timestamp"] for h in hits] == [top - 2 * HOUR + k * MINUTE for k in range(5)], hits

    earlier = (top - 3 * HOUR, top - HOUR)
    cached, _ = _search(client, sql, *earlier, True)
    expected = [top - 3 * HOUR + k * MINUTE for k in range(5)]
    assert [h["_timestamp"] for h in cached] == expected, f"the first rows did not come from the new prefix: {cached}"
    assert [h["_timestamp"] for h in _search(client, sql, *earlier, False)[0]] == expected


def test_ranked_histogram_with_cache_equals_the_uncached_result(server: _Server, temp_stream_name: str):  # noqa: F811
    """#16650: a top-3 histogram ranked by count merged a cached narrower range into a wrong top 3."""
    top = int(time.time()) // 3600 * HOUR
    per_hour = {10: 9, 9: 8, 8: 7, 7: 1, 6: 2, 5: 6, 4: 3, 3: 5, 2: 4}
    stamps = [top - h * HOUR + k * MINUTE for h, n in per_hour.items() for k in range(n)]
    client = _seed(server, temp_stream_name, stamps)
    ranked = f"SELECT histogram(_timestamp, '1 hour') AS ts, count(*) AS c FROM \"{temp_stream_name}\" GROUP BY ts ORDER BY c DESC LIMIT 3"

    narrow = (top - 6 * HOUR, top - HOUR)
    wide = (top - 10 * HOUR, top - HOUR)
    _wait_streaming_aggs(client, temp_stream_name, *wide)
    for run in ("first", "repeated"):
        hits = _stream(client, ranked, *narrow)
        assert [h["c"] for h in hits] == [6, 5, 4], f"{run} narrow top 3: {hits}"
    cached = _stream(client, ranked, *wide)
    uncached, _ = _search(client, ranked, *wide, False)
    expected = [{"ts": _bucket_key(top - h * HOUR, HOUR), "c": n} for h, n in ((10, 9), (9, 8), (8, 7))]
    assert uncached == expected, uncached
    assert cached == uncached, f"the cache changed the ranked top 3: cached={cached} uncached={uncached}"
