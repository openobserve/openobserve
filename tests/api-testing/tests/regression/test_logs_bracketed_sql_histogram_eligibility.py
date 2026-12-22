"""A query wrapped in brackets is not histogram-eligible: it has no top-level WHERE for the histogram to reuse (#17755)."""

from __future__ import annotations

import time
from collections.abc import Generator

import pytest

from support.client import OpenObserveClient
from support.factories import search_payload, time_window, unique_name
from support.sse import read_sse_frames
from support.wait import wait_until


@pytest.fixture
def stream(client: OpenObserveClient) -> Generator[str, None, None]:
    name = unique_name("pytest_bracketed_hist")
    now_us = time.time_ns() // 1000
    rows = [
        {"_timestamp": now_us - 60_000_000, "level": "error", "message": "bracketed one"},
        {"_timestamp": now_us - 50_000_000, "level": "info", "message": "bracketed two"},
    ]
    client.post(f"{name}/_json", json=rows, raise_for_status=True)
    yield name
    client.delete(f"streams/{name}?type=logs", raise_for_status=False)


def _stream_search(client: OpenObserveClient, sql: str) -> list[tuple[str, dict]]:
    start, end = time_window(minutes=15)
    resp = client.post(
        "_search_stream",
        params={"type": "logs", "search_type": "ui", "use_cache": "false"},
        json=search_payload(sql, start_time=start, end_time=end, size=10),
    )
    assert resp.status_code == 200, f"search failed: {resp.status_code} {resp.text}"
    return read_sse_frames(resp)


def _eligibility(frames: list[tuple[str, dict]]) -> set:
    return {
        data.get("results", {}).get("is_histogram_eligible")
        for event, data in frames
        if event == "search_response_metadata"
    }


def _hit_messages(frames: list[tuple[str, dict]]) -> list[str]:
    return [
        hit.get("message")
        for event, data in frames
        if event == "search_response_hits"
        for hit in data.get("results", data).get("hits", [])
    ]


def test_bracketed_query_is_not_histogram_eligible(client: OpenObserveClient, stream: str) -> None:
    plain = f"SELECT * FROM \"{stream}\" WHERE level = 'error'"
    wait_until(
        lambda: _hit_messages(_stream_search(client, plain)) == ["bracketed one"],
        timeout=60,
        msg=f"{stream} never became searchable",
    )

    assert _eligibility(_stream_search(client, plain)) == {True}, "control: a plain filter stays histogram-eligible"

    bracketed = _stream_search(client, f"({plain})")
    assert _hit_messages(bracketed) == ["bracketed one"], "the bracketed query still returns its rows"
    assert _eligibility(bracketed) == {False}, "a bracketed query must not be offered a histogram"
