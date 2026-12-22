"""Smoke test for #16600: the panic is intermittent, so this raises the odds of hitting it but cannot pin it."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

from support.client import OpenObserveClient
from support.factories import search_payload, time_window
from support.sse import read_sse_frames

PARALLEL = 24
BATCHES = 3


def _stream_once(client: OpenObserveClient, sql: str) -> int:
    start, end = time_window(minutes=30)
    resp = client.post(
        "_search_stream?type=logs&use_cache=false",
        json=search_payload(sql, start_time=start, end_time=end, size=5),
        headers={"Accept": "text/event-stream"},
        stream=True,
    )
    frames = read_sse_frames(resp)
    events = [event for event, _ in frames]
    assert "error" not in events, f"stream answered an error frame: {frames[-3:]}"
    assert "search_response_metadata" in events, f"stream ended without its final frame: {events}"
    return resp.status_code


def _healthz(client: OpenObserveClient) -> int:
    return client.get("healthz", prefix="").status_code


def test_parallel_streaming_searches_and_plain_requests_all_answer(client: OpenObserveClient):
    """openobserve#16600: a span guard held across awaits made a finishing search panic whichever request ran next on that worker.

    Smoke only: a panic is not visible over HTTP, so this checks every stream completes cleanly, no connection drops,
    and the server still answers a search after each batch.
    """
    sql = 'SELECT * FROM "stream_pytest_data"'
    for _ in range(BATCHES):
        with ThreadPoolExecutor(max_workers=PARALLEL * 2) as pool:
            streams = [pool.submit(_stream_once, client, sql) for _ in range(PARALLEL)]
            others = [pool.submit(_healthz, client) for _ in range(PARALLEL)]
            stream_codes = [f.result(timeout=120) for f in streams]
            other_codes = [f.result(timeout=120) for f in others]
        assert stream_codes == [200] * PARALLEL, stream_codes
        assert other_codes == [200] * PARALLEL, other_codes
        assert _stream_once(client, sql) == 200, "the server stopped answering searches after the batch"
