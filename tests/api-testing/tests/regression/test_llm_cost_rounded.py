"""openobserve#16024: an LLM span's computed cost is stored without float noise."""
from __future__ import annotations

import os
import time
import uuid

from support.client import OpenObserveClient
from support.factories import unique_name
from support.wait import wait_until


def _attr(key: str, value: str | int) -> dict:
    if isinstance(value, int):
        return {"key": key, "value": {"intValue": str(value)}}
    return {"key": key, "value": {"stringValue": value}}


def test_gpt_4o_mini_cost_is_stored_rounded(client: OpenObserveClient):
    stream = unique_name("pyt_llm_cost")
    trace_id, span_id = uuid.uuid4().hex, os.urandom(8).hex()
    now = time.time_ns()
    span = {
        "traceId": trace_id, "spanId": span_id, "name": "chat gpt-4o-mini", "kind": 3,
        "startTimeUnixNano": str(now), "endTimeUnixNano": str(now + 5_000_000),
        "attributes": [
            _attr("gen_ai.operation.name", "chat"),
            _attr("gen_ai.system", "openai"),
            _attr("gen_ai.request.model", "gpt-4o-mini"),
            _attr("gen_ai.usage.input_tokens", 1),
            _attr("gen_ai.usage.output_tokens", 408),
        ],
    }
    payload = {"resourceSpans": [{
        "resource": {"attributes": [_attr("service.name", stream)]},
        "scopeSpans": [{"scope": {"name": "pyt"}, "spans": [span]}],
    }]}
    try:
        resp = client.post("v1/traces", json=payload, headers={"stream-name": stream})
        assert resp.status_code == 200, f"OTLP ingest: {resp.status_code} {resp.text[:300]}"
        query = {"query": {
            "sql": f"SELECT * FROM \"{stream}\" WHERE span_id = '{span_id}'",
            "start_time": now // 1000 - 600_000_000, "end_time": now // 1000 + 600_000_000, "size": 1,
        }}

        def _row() -> dict | None:
            found = client.post("_search?type=traces&use_cache=false", json=query)
            hits = found.json().get("hits", []) if found.status_code == 200 else []
            return hits[0] if hits else None

        row = wait_until(_row, timeout=60, interval=1.0, msg=f"span {span_id} searchable in {stream}")
        assert (row["gen_ai_usage_input_tokens"], row["gen_ai_usage_output_tokens"]) == (1, 408), row
        cost = row["gen_ai_usage_cost"]
        # The price re-syncs upstream, so pin the server's 10-significant-digit rounding, not a value.
        assert cost > 0, f"stored cost {cost!r}"
        assert float(f"{cost:.10g}") == cost, f"stored cost {cost!r} carries float noise"
    finally:
        client.delete(f"streams/{stream}?type=traces")
