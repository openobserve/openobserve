"""openobserve#17601: needs ZO_AGGS_MIN_NUM_PARTITIONS_SECS unset, since 0 disables the two-day shortcut under test."""
from __future__ import annotations

import time

import pytest

from support.client import OpenObserveClient

HOUR = 3_600_000_000
DAY = 24 * HOUR


def _plan(client: OpenObserveClient, sql: str, span: int) -> dict:
    now = int(time.time() * 1_000_000)
    resp = client.post(
        "_search_partition",
        params={"type": "logs"},
        json={"sql": sql, "start_time": now - span, "end_time": now, "streaming_output": True},
    )
    assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"
    return resp.json()


@pytest.fixture
def stream(client: OpenObserveClient, temp_stream_name: str) -> str:
    rows = [{"_timestamp": int(time.time() * 1_000_000), "svc": "a", "amount": 1}]
    resp = client.post(f"{temp_stream_name}/_json", json=rows)
    assert resp.status_code == 200, resp.text
    return temp_stream_name


@pytest.mark.parametrize("shape", ["group_by", "histogram"])
def test_aggregation_partitioning_follows_the_two_day_rule(client: OpenObserveClient, stream: str, shape: str):
    sql = {
        "group_by": f'SELECT svc, sum(amount) FROM "{stream}" GROUP BY svc',
        "histogram": f'SELECT histogram(_timestamp) AS h, count(*) FROM "{stream}" GROUP BY h',
    }[shape]

    for span in (DAY, 2 * DAY):
        plan = _plan(client, sql, span)
        assert (len(plan["partitions"]), plan["streaming_aggs"]) == (1, False), f"{span // DAY}d: {plan}"
    for span in (3 * DAY, 60 * DAY):
        plan = _plan(client, sql, span)
        assert len(plan["partitions"]) > 1, f"{span // DAY}d: {plan}"
        assert plan["streaming_aggs"] is True, f"{span // DAY}d: {plan}"


def test_a_row_query_is_never_a_streaming_aggregation(client: OpenObserveClient, stream: str):
    plan = _plan(client, f'SELECT * FROM "{stream}"', 60 * DAY)
    assert plan["streaming_aggs"] is False, plan
