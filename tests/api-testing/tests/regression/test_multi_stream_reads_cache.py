"""_search_multi_stream reads the aggregation cache its own earlier call wrote (#17721); needs the streaming_aggs_cache shard."""

from __future__ import annotations

import time
from typing import Any

from support.client import OpenObserveClient
from support.sse import read_sse_frames
from support.wait import wait_until
from tests.regression.test_rows_cache_time_cells import _Server, server  # noqa: F401

HOUR = 3_600_000_000
MINUTE = 60_000_000
HOURS = 20

GROUPS = ["a", "b"]

# Grouped by more than the histogram so the planner sends it to the aggregation cache, not the result cache.
HIST_SQL = (
    "SELECT histogram(_timestamp, '1 hour') AS ts, grp, count(*) AS {alias} FROM \"{stream}\" "
    "GROUP BY ts, grp ORDER BY {alias} DESC"
)


def _frames(client: OpenObserveClient, path: str, body: dict[str, Any], params: dict[str, str]) -> list:
    resp = client.post(path, params=params, json=body)
    assert resp.status_code == 200, f"{path}: {resp.status_code} {resp.text[:500]}"
    frames = read_sse_frames(resp)
    assert not [d for e, d in frames if e == "error"], f"error frames: {frames}"
    return frames


def _metas(frames: list) -> list[dict[str, Any]]:
    return [d for e, d in frames if e == "search_response_metadata"]


def _stream(client: OpenObserveClient, sql: str, start: int, end: int, use_cache: bool) -> list:
    body = {"query": {"sql": sql, "start_time": start, "end_time": end, "from": 0, "size": -1}}
    return _frames(client, "_search_stream", body, {"type": "logs", "use_cache": str(use_cache).lower()})


def _multi(client: OpenObserveClient, sql: str, start: int, end: int) -> list:
    body = {"sql": [{"sql": sql, "start_time": start, "end_time": end}], "start_time": start, "end_time": end}
    params = {"type": "logs", "search_type": "dashboards", "use_cache": "true"}
    return _frames(client, "_search_multi_stream", {**body, "from": 0, "size": -1}, params)


def _sliced(frames: list) -> bool:
    metas = _metas(frames)
    return len(metas) > 1 and all(m.get("streaming_aggs") for m in metas)


def _cache_ratios(frames: list) -> list[int]:
    return [m["results"].get("result_cache_ratio", 0) for m in _metas(frames)]


def _assert_counts(name: str, frames: list, alias: str) -> None:
    hits = [d.get("hits", []) for e, d in frames if e == "search_response_hits"]
    assert hits, f"{name}: no hits frames"
    final = hits[-1]
    assert len(final) == HOURS * len(GROUPS), f"{name}: {final}"
    assert {h[alias] for h in final} == {60 // len(GROUPS)}, f"{name}: {final}"


def test_multi_stream_histogram_reads_the_aggregation_cache(server: _Server, temp_stream_name: str):  # noqa: F811
    """openobserve#17721: every sub-query forced use_cache=false, so the cache was written and never read back."""
    server.start(ZO_INGEST_ALLOWED_UPTO="48")
    client = OpenObserveClient(base_url=server.base)
    base = (int(time.time()) * 1_000_000 - 27 * HOUR) // (2 * HOUR) * (2 * HOUR)
    rows = [{"_timestamp": base + k * MINUTE, "grp": GROUPS[k % len(GROUPS)]} for k in range(HOURS * 60)]
    resp = client.post(f"{temp_stream_name}/_json", json=rows)
    assert resp.status_code == 200, resp.text
    server.restart_with_cacheable_past()
    # The planner sizes aggregation partitions from parquet bytes only, so rows still in the memtable get one partition.
    flush = client.put("node/flush", prefix="")
    assert flush.status_code == 200, f"node/flush: {flush.status_code} {flush.text}"
    start, end = base, base + HOURS * HOUR
    probe_sql = HIST_SQL.format(alias="probe_cnt", stream=temp_stream_name)
    wait_until(
        lambda: _sliced(_stream(client, probe_sql, start, end, False)),
        timeout=90,
        interval=2,
        msg="precondition: the histogram never ran as a sliced streaming aggregation",
    )

    # Control: the same shape through _search_stream reads its own cache, so a miss below is the multi-stream path's.
    control_sql = HIST_SQL.format(alias="stream_cnt", stream=temp_stream_name)
    control_cold = _stream(client, control_sql, start, end, True)
    control_warm = _stream(client, control_sql, start, end, True)
    _assert_counts("control warm", control_warm, "stream_cnt")
    assert _sliced(control_cold), f"control: the cold _search_stream was not sliced: {_cache_ratios(control_cold)}"
    assert max(_cache_ratios(control_warm)) > 0, (
        f"control: _search_stream missed its cache: {_cache_ratios(control_warm)}"
    )

    sql = HIST_SQL.format(alias="cnt", stream=temp_stream_name)
    cold, warm = _multi(client, sql, start, end), _multi(client, sql, start, end)
    assert _sliced(cold), (
        f"the multi-stream sub-query was not a sliced streaming aggregation: {len(_metas(cold))} frames"
    )
    for name, frames in (("cold", cold), ("warm", warm)):
        _assert_counts(name, frames, "cnt")
    assert max(_cache_ratios(warm)) > 0, f"the second multi-stream call missed the cache: ratios {_cache_ratios(warm)}"
