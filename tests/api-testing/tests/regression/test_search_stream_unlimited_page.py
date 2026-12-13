"""_search_stream with size -999 (no limit) and an offset keeps reading every partition (openobserve#17804)."""

from __future__ import annotations

import time
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import unique_name
from support.sse import read_sse_frames
from support.wait import wait_until

QUERY_WITH_NO_LIMIT = -999
NEWEST, OLDER = 5, 20


@pytest.fixture(scope="module")
def paged_stream(client: OpenObserveClient) -> Generator[tuple[str, int], None, None]:
    """Rows in the newest minute fill the first (mini) partition; older rows only reach later partitions."""
    stream = unique_name("pt_unlimited_page")
    now = int(time.time()) * 1_000_000
    rows = [{"_timestamp": now - (i + 1) * 1_000_000, "seq": i} for i in range(NEWEST)]
    rows += [{"_timestamp": now - (i + 1) * 1_800_000_000, "seq": NEWEST + i} for i in range(OLDER)]
    client.streams.ingest_json(stream, rows)
    wait_until(lambda: len(_page(client, stream, now, 0, 100)) == NEWEST + OLDER, timeout=30, msg="rows not stored")
    yield stream, now
    client.streams.delete(stream)


def _page(client: OpenObserveClient, stream: str, now: int, from_: int, size: int) -> list[dict[str, Any]]:
    body = {
        "query": {
            "sql": f'SELECT * FROM "{stream}"',
            "start_time": now - 12 * 3_600_000_000,
            "end_time": now + 1_000_000,
            "from": from_,
            "size": size,
        }
    }
    resp = client.post(
        "_search_stream", params={"type": "logs", "search_type": "ui", "use_cache": "false"}, json=body, stream=True
    )
    assert resp.status_code == 200, resp.text
    frames = read_sse_frames(resp)
    errors = [d for e, d in frames if e == "error"]
    assert not errors, errors
    return [h for e, d in frames if e == "search_response_hits" for h in d.get("hits", [])]


def test_unlimited_size_with_an_offset_reads_every_partition(client: OpenObserveClient, paged_stream: tuple[str, int]):
    """openobserve#17804: size -999 stopped after the first partition and sent -996 (the default limit) to it."""
    stream, now = paged_stream
    hits = _page(client, stream, now, 3, QUERY_WITH_NO_LIMIT)
    assert [h["seq"] for h in hits] == list(range(3, NEWEST + OLDER)), [h["seq"] for h in hits]


def test_a_positive_size_with_an_offset_still_caps_the_page(client: OpenObserveClient, paged_stream: tuple[str, int]):
    stream, now = paged_stream
    hits = _page(client, stream, now, 3, 5)
    assert [h["seq"] for h in hits] == [3, 4, 5, 6, 7], [h["seq"] for h in hits]
