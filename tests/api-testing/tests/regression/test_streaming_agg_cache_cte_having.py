"""A CTE + HAVING aggregation is admitted to the streaming aggregation cache and merges slices correctly (#17436)."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Any

from support.client import OpenObserveClient
from support.sse import read_sse_frames
from support.wait import wait_until
from tests.regression.test_rows_cache_time_cells import _Server, server  # noqa: F401

HOUR = 3_600_000_000
MINUTE = 60_000_000

CTE_SQL = (
    "WITH selected AS (SELECT histogram(_timestamp, '1 day') AS day, userid, COUNT(userid) AS c "
    "FROM \"{stream}\" WHERE event = 'x' GROUP BY day, userid HAVING c > 40) "
    "SELECT day, count(userid) AS {alias} FROM selected GROUP BY day ORDER BY day DESC"
)
# The plain shape the old SQL gate already admitted, so it proves this server slices aggregations at all.
CONTROL_SQL = (
    "SELECT histogram(_timestamp, '1 hour') AS h, userid, count(*) AS control_c FROM \"{stream}\" "
    "GROUP BY h, userid ORDER BY control_c DESC"
)


def _yesterday_start_us() -> int:
    today = datetime.now(UTC).replace(hour=0, minute=0, second=0, microsecond=0)
    return int((today - timedelta(days=1)).timestamp()) * 1_000_000


def _rows(day_start: int) -> list[dict[str, Any]]:
    """u_merge passes HAVING only once its two slices merge; u_single passes in one slice; u_short never passes."""
    plan = [("u_merge", 3, 30, "x"), ("u_merge", 20, 30, "x"), ("u_single", 10, 50, "x")]
    plan += [("u_short", 5, 20, "x"), ("u_short", 15, 15, "x"), ("u_other_event", 12, 60, "y")]
    return [
        {"_timestamp": day_start + hour * HOUR + k * MINUTE // 2, "userid": user, "event": event}
        for user, hour, count, event in plan
        for k in range(count)
    ]


def _stream(client: OpenObserveClient, sql: str, start: int, end: int, use_cache: bool) -> list[dict[str, Any]]:
    body = {"query": {"sql": sql, "start_time": start, "end_time": end, "from": 0, "size": -1}}
    params = {"type": "logs", "search_type": "ui", "use_cache": str(use_cache).lower()}
    resp = client.post("_search_stream", params=params, json=body)
    assert resp.status_code == 200, f"{resp.status_code} {resp.text[:500]}"
    frames = read_sse_frames(resp)
    assert not [d for e, d in frames if e == "error"], f"error frames: {frames}"
    return frames


def _final_hits(frames: list) -> list[dict[str, Any]]:
    hits = [d.get("hits", []) for e, d in frames if e == "search_response_hits"]
    return hits[-1] if hits else []


def _metas(frames: list) -> list[dict[str, Any]]:
    return [d for e, d in frames if e == "search_response_metadata"]


def _sliced(frames: list) -> bool:
    metas = _metas(frames)
    return len(metas) > 1 and all(m.get("streaming_aggs") for m in metas)


def test_cte_having_aggregation_uses_the_cache_and_matches_the_plain_search(
    server: _Server,  # noqa: F811
    temp_stream_name: str,
):
    """openobserve#17436: this shape was refused by the old SQL gate; admitted now, its HAVING must see merged counts."""
    server.start(ZO_INGEST_ALLOWED_UPTO="48")
    client = OpenObserveClient(base_url=server.base)
    day_start = _yesterday_start_us()
    rows = _rows(day_start)
    resp = client.post(f"{temp_stream_name}/_json", json=rows)
    assert resp.status_code == 200, resp.text
    assert resp.json()["status"][0]["successful"] == len(rows), resp.text
    server.restart_with_cacheable_past()
    # The planner sizes aggregation partitions from parquet bytes only, so rows still in the memtable get one partition.
    flush = client.put("node/flush", prefix="")
    assert flush.status_code == 200, f"node/flush: {flush.status_code} {flush.text}"
    start, end = day_start, day_start + 24 * HOUR
    sql = CTE_SQL.format(stream=temp_stream_name, alias="users")
    # The probe runs uncached under its own alias so it neither reads nor seeds the cache under test.
    probe_sql = CTE_SQL.format(stream=temp_stream_name, alias="probe_users")

    control_sql = CONTROL_SQL.format(stream=temp_stream_name)
    wait_until(
        lambda: _sliced(_stream(client, control_sql, start, end, False)),
        timeout=90,
        interval=2,
        msg="precondition: the plain hourly aggregation never ran as a sliced streaming aggregation",
    )
    wait_until(
        lambda: _sliced(_stream(client, probe_sql, start, end, False)),
        timeout=20,
        interval=2,
        msg="the CTE + HAVING query was not admitted as a sliced streaming aggregation while the plain one was",
    )

    plain = client.post(
        "_search",
        params={"type": "logs", "use_cache": "false"},
        json={"query": {"sql": sql, "start_time": start, "end_time": end, "from": 0, "size": 100}},
    )
    assert plain.status_code == 200, plain.text
    day = datetime.fromtimestamp(day_start / 1_000_000, UTC).strftime("%Y-%m-%dT%H:%M:%S")
    assert plain.json()["hits"] == [{"day": day, "users": 2}], plain.json()["hits"]

    cold = _stream(client, sql, start, end, True)
    warm = _stream(client, sql, start, end, True)
    for name, frames in (("cold", cold), ("warm", warm)):
        assert all(m.get("streaming_aggs") for m in _metas(frames)), f"{name} run was not a streaming aggregation"
        assert _final_hits(frames) == [{"day": day, "users": 2}], f"{name}: {_final_hits(frames)}"
    assert max(m["results"].get("result_cache_ratio", 0) for m in _metas(warm)) > 0, (
        f"the warm run must read the aggregation cache the cold run wrote: {_metas(warm)}"
    )
