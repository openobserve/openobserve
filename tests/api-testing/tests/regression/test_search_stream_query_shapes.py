"""Query shapes that must not be split by time or offered a histogram answer as one correct result (#16933, #16954, #16986, #17208, #17600)."""

from __future__ import annotations

import os
import time
from collections import Counter
from collections.abc import Generator
from datetime import UTC, datetime
from itertools import accumulate

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name
from support.sse import read_sse_frames
from support.wait import wait_until

HOUR_US = 3_600_000_000
DAY_US = 24 * HOUR_US
SHIFT_US = 8 * HOUR_US
# hours-ago of each hour bucket -> rows in it; the counts are distinct so the ranked top 3 has no ties
BUCKET_ROWS = {40: 1, 34: 2, 28: 3, 22: 4, 16: 5, 10: 1}
# rows inside the last minute before the query end: the search planner keeps that minute as its own time partition
RECENT_SECONDS_AGO = (50, 20)


def _seed_rows(now: int) -> list[dict]:
    hour_floor = now // HOUR_US * HOUR_US
    rows = []
    for hours_ago, count in BUCKET_ROWS.items():
        for k in range(count):
            rows.append(
                {"_timestamp": hour_floor - hours_ago * HOUR_US + 600_000_000 + k * 10_000_000, "seq": len(rows)}
            )
    for seconds_ago in RECENT_SECONDS_AGO:
        rows.append({"_timestamp": now - seconds_ago * 1_000_000, "seq": len(rows)})
    return rows


def _hour_counts(rows: list[dict]) -> list[int]:
    """Rows per 1 h bucket, oldest bucket first."""
    return [n for _, n in sorted(Counter(r["_timestamp"] // HOUR_US for r in rows).items())]


@pytest.fixture(scope="module")
def shaped_stream(client: OpenObserveClient) -> Generator[tuple[str, list[dict], int], None, None]:
    name = unique_name("pt_shapes")
    now = int(time.time()) * 1_000_000
    rows = _seed_rows(now)
    resp = client.post(f"{name}/_json", json=rows)
    assert resp.status_code == 200, resp.text
    failed = sum(s.get("failed", 0) for s in resp.json().get("status", []))
    if failed:
        client.streams.delete(name)
        msg = f"{failed} rows refused: the oldest bucket is 40h back and needs ZO_INGEST_ALLOWED_UPTO >= 41"
        # a CI shard that loses the wide ingest window must go red, not silently skip
        if os.environ.get("CI"):
            pytest.fail(msg)
        pytest.skip(msg)

    def stored() -> bool:
        resp = client.search.sql(f'SELECT count(*) AS c FROM "{name}"', minutes=60 * 48, raise_for_status=False)
        return resp.status_code == 200 and resp.json()["hits"] and resp.json()["hits"][0]["c"] == len(rows)

    try:
        wait_until(stored, timeout=60, msg=f"{name} never showed its {len(rows)} rows")
        yield name, rows, now
    finally:
        client.streams.delete(name)


def _stream(client: OpenObserveClient, sql: str, now: int, use_cache: str = "false") -> list[tuple[str, dict]]:
    body = {"query": {"sql": sql, "start_time": now - 3 * DAY_US, "end_time": now, "from": 0, "size": 50}}
    resp = client.post(
        "_search_stream", params={"type": "logs", "search_type": "ui", "use_cache": use_cache}, json=body
    )
    assert resp.status_code == 200, f"{sql}: {resp.status_code} {resp.text[:300]}"
    frames = read_sse_frames(resp)
    assert not [d for e, d in frames if e == "error"], f"{sql}: error frames {frames[-3:]}"
    return frames


def _final_hits(frames: list[tuple[str, dict]]) -> list[dict]:
    hits = [d.get("hits", []) for e, d in frames if e == "search_response_hits"]
    return hits[-1] if hits else []


def _eligibility(frames: list[tuple[str, dict]]) -> set:
    return {d.get("results", {}).get("is_histogram_eligible") for e, d in frames if e == "search_response_metadata"}


def test_ranked_histogram_returns_the_top_buckets_by_count(client: OpenObserveClient, shaped_stream):
    """openobserve#16933: each time partition ranked its own buckets, so the global top 3 came back short or wrong."""
    name, rows, now = shaped_stream
    sql = f"SELECT histogram(_timestamp, '1 hour') AS ts, count(*) AS c FROM \"{name}\" GROUP BY ts ORDER BY c DESC LIMIT 3"
    assert [h["c"] for h in _final_hits(_stream(client, sql, now))] == sorted(_hour_counts(rows), reverse=True)[:3]


def test_order_by_a_plain_column_returns_the_global_top_rows_guard(client: OpenObserveClient, shaped_stream):
    """Guard for openobserve#16933: this shape is already one partition on v1.2.0, so it passes without the fix."""
    name, rows, now = shaped_stream
    sql = f'SELECT seq FROM "{name}" ORDER BY seq DESC LIMIT 3'
    top = sorted((r["seq"] for r in rows), reverse=True)[:3]
    assert [h["seq"] for h in _final_hits(_stream(client, sql, now))] == top


def _cross_slice_expectations(rows: list[dict]) -> dict[str, tuple[str, list]]:
    counts = _hour_counts(rows)
    in_subquery = _hour_counts([r for r in rows if r["seq"] >= 2])
    seqs_newest_first = sorted((r["seq"] for r in rows), reverse=True)
    return {
        "cumulative_window": ("cum", list(accumulate(counts))),
        "share_of_total": ("pct", [c * 100 // sum(counts) for c in counts]),
        "in_subquery": ("c", in_subquery),
        "offset_with_limit": ("seq", seqs_newest_first[4:9]),
    }


@pytest.mark.parametrize(
    ("case", "template"),
    [
        (
            "cumulative_window",
            "SELECT histogram(_timestamp, '1 hour') AS ts, sum(count(*)) OVER (ORDER BY histogram(_timestamp, '1 hour')) AS cum"
            ' FROM "{s}" GROUP BY ts ORDER BY ts',
        ),
        (
            "share_of_total",
            "SELECT histogram(_timestamp, '1 hour') AS ts, count(*) * 100 / sum(count(*)) OVER () AS pct"
            ' FROM "{s}" GROUP BY ts ORDER BY ts',
        ),
        (
            "in_subquery",
            "SELECT histogram(_timestamp, '1 hour') AS ts, count(*) AS c FROM \"{s}\""
            ' WHERE seq IN (SELECT seq FROM "{s}" WHERE seq >= 2) GROUP BY ts ORDER BY ts',
        ),
        ("offset_with_limit", 'SELECT seq FROM "{s}" ORDER BY _timestamp DESC LIMIT 5 OFFSET 4'),
    ],
)
def test_query_whose_rows_depend_on_other_slices_is_answered_whole(
    client: OpenObserveClient, shaped_stream, case, template
):
    """openobserve#16954: window, OFFSET and subquery results were computed per time slice and then concatenated."""
    name, rows, now = shaped_stream
    column, expected = _cross_slice_expectations(rows)[case]
    hits = _final_hits(_stream(client, template.format(s=name), now))
    assert [h[column] for h in hits] == expected, hits


@pytest.mark.parametrize(
    "template",
    [
        'SELECT * FROM "{s}" WHERE seq IN (SELECT seq FROM "{s}" WHERE seq < 3)',
        'SELECT seq, (SELECT max(seq) FROM "{s}") AS top FROM "{s}" WHERE seq < 3',
        'WITH small AS (SELECT seq FROM "{s}" WHERE seq < 3) SELECT seq FROM small WHERE seq IN (SELECT seq FROM small)',
    ],
    ids=["in-subquery", "scalar-subquery", "cte-with-subquery"],
)
def test_subquery_query_is_not_histogram_eligible_and_keeps_its_rows(
    client: OpenObserveClient, shaped_stream, template
):
    """openobserve#16986: the histogram reused only the outer filter, so it counted every row of the stream."""
    name, _, now = shaped_stream
    frames = _stream(client, template.format(s=name), now)
    assert sorted(h["seq"] for h in _final_hits(frames)) == [0, 1, 2], _final_hits(frames)
    assert _eligibility(frames) == {False}, "a subquery must not be offered a histogram"


def test_interval_literal_histogram_matches_the_string_interval(client: OpenObserveClient, shaped_stream):
    """openobserve#17600: `interval '1 hour'` failed in the histogram rewrite rule with 'Unexpected argument type'."""
    name, rows, now = shaped_stream
    template = 'SELECT histogram(_timestamp, {iv}) AS ts, count(*) AS c FROM "' + name + '" GROUP BY ts ORDER BY ts'
    as_text = _final_hits(_stream(client, template.format(iv="'1 hour'"), now))
    as_interval = _final_hits(_stream(client, template.format(iv="interval '1 hour'"), now))
    assert [h["c"] for h in as_text] == _hour_counts(rows), as_text
    assert as_interval == as_text


def test_histogram_over_a_shifted_timestamp_has_one_row_per_day(client: OpenObserveClient, shaped_stream):
    """openobserve#17208: the shifted grid was cut at UTC midnight, so one bucket came back as two rows."""
    name, rows, now = shaped_stream
    expected: dict[str, int] = {}
    for r in rows:
        day = (r["_timestamp"] + SHIFT_US) // DAY_US * DAY_US
        key = datetime.fromtimestamp(day / 1_000_000, UTC).strftime("%Y-%m-%dT%H:%M:%S")
        expected[key] = expected.get(key, 0) + 1
    sql = (
        f"SELECT histogram(_timestamp + {SHIFT_US}, '1 day') AS d, count(*) AS c FROM \"{name}\" GROUP BY d ORDER BY d"
    )
    for use_cache in ("true", "false"):
        hits = _final_hits(_stream(client, sql, now, use_cache))
        assert [(h["d"], h["c"]) for h in hits] == sorted(expected.items()), f"use_cache={use_cache}: {hits}"
