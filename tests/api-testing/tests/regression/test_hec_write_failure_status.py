"""The legacy /_hec route answers a failed write with its error status instead of Success (#17345)."""

from __future__ import annotations

import json
import os
import time
from collections.abc import Generator

import pytest

from support.client import OpenObserveClient
from support.factories import search_payload, time_window, unique_name
from support.wait import wait_until

COLS_LIMIT = int(os.environ.get("ZO_COLS_PER_RECORD_LIMIT", "1000"))


@pytest.fixture
def hec_streams(client: OpenObserveClient) -> Generator[list[str], None, None]:
    names: list[str] = []
    yield names
    for name in names:
        client.streams.delete(name)


def _count(client: OpenObserveClient, stream: str) -> int | None:
    start, end = time_window(minutes=30)
    resp = client.post(
        "_search", json=search_payload(f'SELECT count(*) AS c FROM "{stream}"', start_time=start, end_time=end)
    )
    return resp.json()["hits"][0]["c"] if resp.status_code == 200 else None


def test_hec_batch_over_the_columns_limit_is_a_400_and_a_normal_batch_is_200(
    client: OpenObserveClient, hec_streams: list[str]
):
    """openobserve#17345: a batch whose write failed on the columns limit was answered 200 Success, storing nothing."""
    wide, normal = unique_name("pt_hec_wide"), unique_name("pt_hec_ok")
    hec_streams += [wide, normal]

    # Each event fits the limit but the batch's columns together do not, which fails the write after admission.
    half = COLS_LIMIT // 2 + 1
    events = [{f"{p}_{i}": i for i in range(half)} for p in ("a", "b")]
    resp = client.post("_hec", data="".join(json.dumps({"index": wide, "event": e}) for e in events).encode())
    assert resp.status_code == 400, f"a refused write must not answer {resp.status_code}: {resp.text}"
    body = resp.json()
    assert body["code"] == 400, body
    assert body["text"] == "Invalid data format", body

    lines = "\n".join(json.dumps({"index": normal, "event": {"msg": f"line {i}", "n": i}}) for i in range(3))
    resp = client.post("_hec", data=lines.encode())
    assert resp.status_code == 200, resp.text
    assert resp.json()["text"] == "Success", resp.text
    wait_until(lambda: _count(client, normal) == 3, timeout=30, msg=f"{normal} did not store 3 rows")
    # A late write of the refused batch would show up within a few flushes, so watch for a while.
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        assert not client.streams.exists(wide) or _count(client, wide) == 0, "the refused batch must not be stored"
        time.sleep(1)
