"""A small outer LIMIT must not cut the groups of a subquery's aggregate (openobserve#18569)."""
from __future__ import annotations

import time
from collections import Counter
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import search_payload, unique_name
from support.wait import wait_until

# The old cut kept max(4 * LIMIT, 1000) keys per partition: 32,000 at LIMIT 500 on 16 partitions.
REPEATED_KEYS = 40_000
SINGLE_KEYS = 300
BUCKETS = 5
BATCH = 5_000


def _rows_per_key(key: int) -> int:
    if key >= REPEATED_KEYS:
        return 1
    return 3 if key % 100 == 0 else 2


ROWS_BY_KEY = {key: _rows_per_key(key) for key in range(REPEATED_KEYS + SINGLE_KEYS)}


def _rows_by_bucket(min_rows: int, max_rows: int) -> dict[int, int]:
    totals: Counter[int] = Counter()
    for key, rows in ROWS_BY_KEY.items():
        if min_rows <= rows <= max_rows:
            totals[key % BUCKETS] += rows
    return dict(totals)


REPEATED_ROWS = _rows_by_bucket(2, 3)
SINGLE_ROWS = _rows_by_bucket(1, 1)
KEYS_PER_COUNT = dict(Counter(ROWS_BY_KEY.values()))

_KEYS = 'SELECT subq_key FROM "{s}" GROUP BY subq_key HAVING count(*) >= 2'
_BY_BUCKET = 'SELECT bucket, count(*) AS n FROM {source} GROUP BY bucket ORDER BY n DESC LIMIT {limit}'

# shape -> (SQL, group column of the answer, value column, exact answer)
SHAPES: dict[str, tuple[str, str, str, dict[int, int]]] = {
    "in": (
        _BY_BUCKET.format(source=f'"{{s}}" WHERE subq_key IN ({_KEYS})', limit="{limit}"),
        "bucket",
        "n",
        REPEATED_ROWS,
    ),
    "not_in": (
        _BY_BUCKET.format(source=f'"{{s}}" WHERE subq_key NOT IN ({_KEYS})', limit="{limit}"),
        "bucket",
        "n",
        SINGLE_ROWS,
    ),
    "join": (
        _BY_BUCKET.format(source=f'"{{s}}" AS a JOIN ({_KEYS}) AS q ON a.subq_key = q.subq_key', limit="{limit}"),
        "bucket",
        "n",
        REPEATED_ROWS,
    ),
    "cte": (
        f"WITH q AS ({_KEYS}) "
        + _BY_BUCKET.format(source='"{s}" AS a JOIN q ON a.subq_key = q.subq_key', limit="{limit}"),
        "bucket",
        "n",
        REPEATED_ROWS,
    ),
    "count_of_counts": (
        'SELECT c, count(*) AS n FROM (SELECT subq_key, count(*) AS c FROM "{s}" GROUP BY subq_key) '
        "GROUP BY c ORDER BY c DESC LIMIT {limit}",
        "c",
        "n",
        KEYS_PER_COUNT,
    ),
}


def _search(client: OpenObserveClient, sql: str, window: tuple[int, int]) -> dict[str, Any]:
    body = search_payload(sql, start_time=window[0], end_time=window[1], size=100)
    resp = client.post("_search", params={"type": "logs", "use_cache": "false"}, json=body, timeout=90)
    assert resp.status_code == 200, f"{resp.status_code} {resp.text[:500]}"
    result = resp.json()
    assert not result.get("is_partial"), result.get("function_error")
    return result


@pytest.fixture(scope="module")
def keyed_stream(client: OpenObserveClient) -> Generator[tuple[str, tuple[int, int]], None, None]:
    stream = unique_name("pyt_subq_limit")
    now = int(time.time() * 1_000_000)
    window = (now - 3_600_000_000, now + 60_000_000)
    rows = [
        {"_timestamp": now - key * 1_000 - copy, "subq_key": f"k{key:05d}", "bucket": key % BUCKETS}
        for key, copies in ROWS_BY_KEY.items()
        for copy in range(copies)
    ]
    count_sql = f'SELECT count(*) AS count FROM "{stream}"'
    try:
        for start in range(0, len(rows), BATCH):
            batch = rows[start : start + BATCH]
            resp = client.post(f"{stream}/_json", json=batch, timeout=90)
            assert resp.status_code == 200, f"{resp.status_code} {resp.text[:300]}"
            assert resp.json()["status"][0]["successful"] == len(batch), resp.text[:300]
        wait_until(
            lambda: _search(client, count_sql, window)["hits"][0]["count"] == len(rows),
            timeout=90,
            interval=1,
            msg=f"{len(rows)} rows searchable",
        )
        yield stream, window
    finally:
        client.streams.delete(stream)


@pytest.mark.parametrize("limit", [20, 500])
@pytest.mark.parametrize("shape", list(SHAPES))
def test_outer_limit_does_not_change_a_subquery_answer(
    client: OpenObserveClient, keyed_stream: tuple[str, tuple[int, int]], shape: str, limit: int
):
    stream, window = keyed_stream
    sql, group, value, expected = SHAPES[shape]

    hits = _search(client, sql.format(s=stream, limit=limit), window)["hits"]

    assert len(hits) == len(expected), hits
    assert {int(h[group]): int(h[value]) for h in hits} == expected
    sort_key = group if shape == "count_of_counts" else value
    assert [h[sort_key] for h in hits] == sorted((h[sort_key] for h in hits), reverse=True), hits
