"""_search_multi_stream reads the aggregation cache its own earlier call wrote (#17721); needs the streaming_aggs_cache shard."""

from __future__ import annotations

import time
from typing import Any

from support.client import OpenObserveClient
from support.sse import read_sse_frames
from support.wait import wait_until

HOUR = 3_600_000_000
MINUTE = 60_000_000
HOURS = 20

HIST_SQL = "SELECT histogram(_timestamp, '1 hour') AS ts, count(*) AS {alias} FROM \"{stream}\" GROUP BY ts ORDER BY ts"


def _frames(client: OpenObserveClient, path: str, body: dict[str, Any], params: dict[str, str]) -> list:
    resp = client.post(path, params=params, json=body)
    assert resp.status_code == 200, f"{path}: {resp.status_code} {resp.text[:500]}"
    frames = read_sse_frames(resp)
    assert not [d for e, d in frames if e == "error"], f"error frames: {frames}"
    return frames


def _metas(frames: list) -> list[dict[str, Any]]:
    return [d for e, d in frames if e == "search_response_metadata"]


def _multi(client: OpenObserveClient, sql: str, start: int, end: int) -> list:
    body = {"sql": [{"sql": sql, "start_time": start, "end_time": end}], "start_time": start, "end_time": end}
    params = {"type": "logs", "search_type": "dashboards", "use_cache": "true"}
    return _frames(client, "_search_multi_stream", {**body, "from": 0, "size": -1}, params)


def test_multi_stream_histogram_reads_the_aggregation_cache(client: OpenObserveClient, temp_stream_name: str):
    """openobserve#17721: every sub-query forced use_cache=false, so the cache was written and never read back."""
    base = (int(time.time()) * 1_000_000 - 27 * HOUR) // (2 * HOUR) * (2 * HOUR)
    rows = [{"_timestamp": base + k * MINUTE} for k in range(HOURS * 60)]
    resp = client.post(f"{temp_stream_name}/_json", json=rows)
    assert resp.status_code == 200, resp.text
    # The planner sizes aggregation partitions from parquet bytes only, so rows still in the memtable get one partition.
    flush = client.put("node/flush", prefix="")
    assert flush.status_code == 200, f"node/flush: {flush.status_code} {flush.text}"
    start, end = base, base + HOURS * HOUR
    # The probe runs uncached under its own alias so it neither reads nor seeds the cache under test.
    probe = {
        "query": {
            "sql": HIST_SQL.format(alias="probe_cnt", stream=temp_stream_name),
            "start_time": start,
            "end_time": end,
            "from": 0,
            "size": -1,
        }
    }
    wait_until(
        lambda: any(
            m.get("streaming_aggs")
            for m in _metas(_frames(client, "_search_stream", probe, {"type": "logs", "use_cache": "false"}))
        ),
        timeout=90,
        interval=2,
        msg="precondition: the histogram never planned as a streaming aggregation",
    )

    sql = HIST_SQL.format(alias="cnt", stream=temp_stream_name)
    cold, warm = _multi(client, sql, start, end), _multi(client, sql, start, end)
    for name, frames in (("cold", cold), ("warm", warm)):
        hits = [d.get("hits", []) for e, d in frames if e == "search_response_hits"]
        assert hits, f"{name}: no hits frames"
        final = hits[-1]
        assert len(final) == HOURS, f"{name}: {final}"
        assert {h["cnt"] for h in final} == {60}, f"{name}: {final}"
    assert max(m["results"].get("result_cache_ratio", 0) for m in _metas(warm)) > 0, (
        f"the second call must be served from the cache the first one wrote: {_metas(warm)}"
    )
