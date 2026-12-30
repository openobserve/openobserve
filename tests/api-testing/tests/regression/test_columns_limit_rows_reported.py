"""Rows refused for the per-record or per-batch columns limit are reported as failed, not as an empty success (#17107)."""

from __future__ import annotations

import os

from support.client import OpenObserveClient
from support.wait import wait_until
from tests.ingest.test_bulk import _bulk_post, _ndjson

COLS_LIMIT = int(os.environ.get("ZO_COLS_PER_RECORD_LIMIT", "1000"))


def _wide(prefix: str, count: int) -> dict:
    return {f"{prefix}_{i}": i for i in range(count)}


def _stored_markers(client: OpenObserveClient, stream: str) -> set[str] | None:
    resp = client.search.sql(f'SELECT m FROM "{stream}"', minutes=30, size=50, raise_for_status=False)
    if resp.status_code != 200:
        return None
    return {h.get("m") for h in resp.json().get("hits", [])} or None


def test_json_record_over_the_limit_fails_alone(client: OpenObserveClient, temp_stream_name: str):
    """openobserve#17107: an over-limit record was not counted, and the small record beside it was dropped too."""
    rows = [{"m": "small"}, {"m": "wide", **_wide("w", COLS_LIMIT + 5)}]
    resp = client.post(f"{temp_stream_name}/_json", json=rows)
    assert resp.status_code == 200, resp.text
    status = resp.json()["status"][0]
    assert (status["successful"], status["failed"]) == (1, 1), status
    assert status.get("error"), f"the failure must carry a reason: {status}"
    stored = wait_until(lambda: _stored_markers(client, temp_stream_name), timeout=30, msg="the small row never arrived")
    assert stored == {"small"}, stored


def test_json_batch_over_the_limit_reports_every_row_failed(client: OpenObserveClient, temp_stream_name: str):
    """openobserve#17107: records each within the limit but together over it answered successful 0, failed 0."""
    half = COLS_LIMIT // 2 + 1
    rows = [{"m": "a", **_wide("a", half)}, {"m": "b", **_wide("b", half)}]
    resp = client.post(f"{temp_stream_name}/_json", json=rows)
    assert resp.status_code == 200, resp.text
    status = resp.json()["status"][0]
    assert (status["successful"], status["failed"]) == (0, 2), status


def test_bulk_batch_over_the_limit_answers_one_failed_item_per_row(client: OpenObserveClient, temp_stream_name: str):
    """openobserve#17107: `_bulk` answered errors:false with no items for the refused rows."""
    half = COLS_LIMIT // 2 + 1
    action = {"index": {"_index": temp_stream_name}}
    rows = [{"m": "a", **_wide("a", half)}, {"m": "b", **_wide("b", half)}]
    resp = _bulk_post(client, _ndjson([line for row in rows for line in (action, row)]))
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["errors"] is True, body
    items = [item["index"] for item in body["items"]]
    assert len(items) == 2, body
    assert {i["error"]["type"] for i in items} == {"schema_conformance_failed"}, items
