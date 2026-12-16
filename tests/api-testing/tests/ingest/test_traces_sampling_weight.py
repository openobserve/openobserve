"""A span sampled by an `ot=th` threshold in its tracestate stores its adjusted count (#17360)."""

from __future__ import annotations

import time
import uuid
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.factories import search_payload, time_window, unique_name
from support.wait import wait_until

WEIGHT = "o2_sampling_adjusted_count"
MAX_WEIGHT = 1_000_000

# tracestate -> stored weight, or None when the column must stay absent.
CASES = {
    "half": ("ot=th:8", 2),
    "quarter": ("vendor=x,ot=rv:abc;th:c", 4),
    "capped": ("ot=th:ffffffffffffff", MAX_WEIGHT),
    "kept_always": ("ot=th:0", None),
    "unsampled": ("", None),
    "bad_threshold": ("ot=th:zz", None),
}


@pytest.fixture(scope="module")
def sampled_stream(client: OpenObserveClient) -> Generator[dict[str, Any], None, None]:
    stream = unique_name("pytest_sampling_weight")
    now_ns = time.time_ns() - 60 * 10**9
    trace_ids = {case: uuid.uuid4().hex for case in CASES}
    spans = [
        {
            "traceId": trace_ids[case],
            "spanId": uuid.uuid4().hex[:16],
            "traceState": trace_state,
            "name": case,
            "kind": 2,
            "startTimeUnixNano": str(now_ns),
            "endTimeUnixNano": str(now_ns + 5_000_000),
            # A span attribute of the same name must not weight the span.
            "attributes": [{"key": WEIGHT, "value": {"intValue": "999"}}] if case == "unsampled" else [],
            "status": {"code": 0},
        }
        for case, (trace_state, _) in CASES.items()
    ]
    payload = {
        "resourceSpans": [
            {
                "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": stream}}]},
                "scopeSpans": [{"scope": {"name": "pytest"}, "spans": spans}],
            }
        ]
    }
    resp = client.otlp.traces_json(payload, stream=stream)
    assert resp.status_code == 200, f"Precondition: spans must ingest, got {resp.status_code}: {resp.text}"
    yield {"stream": stream, "trace_ids": trace_ids}
    client.streams.delete(stream, type_="traces")


def _rows(client: OpenObserveClient, stream: str) -> dict[str, dict[str, Any]]:
    start, end = time_window(minutes=30)
    resp = client.post(
        "_search",
        params={"type": "traces"},
        json=search_payload(f'SELECT * FROM "{stream}"', start_time=start, end_time=end, size=50),
        raise_for_status=False,
    )
    hits = resp.json().get("hits", []) if resp.status_code == 200 else []
    return {hit["operation_name"]: hit for hit in hits}


def test_sampled_spans_store_their_adjusted_count(client: OpenObserveClient, sampled_stream):
    stream = sampled_stream["stream"]
    rows = wait_until(
        lambda: (r := _rows(client, stream)) and len(r) == len(CASES) and r,
        timeout=60,
        msg=f"not every seeded span of {stream} became searchable",
    )
    for case, (trace_state, expected) in CASES.items():
        row = rows[case]
        assert row["trace_id"] == sampled_stream["trace_ids"][case]
        if expected is None:
            assert row.get(WEIGHT) is None, f"{case} ({trace_state!r}) must carry no weight, got {row.get(WEIGHT)}"
        else:
            assert row.get(WEIGHT) == pytest.approx(expected), f"{case} ({trace_state!r}): {row.get(WEIGHT)}"


def test_span_attribute_cannot_spoof_the_weight(client: OpenObserveClient, sampled_stream):
    stream = sampled_stream["stream"]
    rows = wait_until(
        lambda: (r := _rows(client, stream)) and "unsampled" in r and r,
        timeout=60,
        msg=f"the unsampled span of {stream} never became searchable",
    )
    row = rows["unsampled"]
    assert row.get(WEIGHT) is None, f"a span attribute set the weight column: {row.get(WEIGHT)}"
    assert str(row.get(f"attr_{WEIGHT}")) == "999", f"the span attribute was not kept aside: {sorted(row)}"
