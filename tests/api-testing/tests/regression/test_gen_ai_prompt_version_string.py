"""A free-form `gen_ai.prompt.version` and the prompt variables are stored on the span, not discarded (#16349)."""

from __future__ import annotations

import uuid

from support.client import OpenObserveClient
from support.otlp_json import string_attr, traces_request
from support.wait import wait_until
from tests.ingest.test_gen_ai_messages_extraction import _gen_ai_rows, _gen_ai_span, temp_trace_stream  # noqa: F401


def test_string_prompt_versions_and_variables_are_stored(client: OpenObserveClient, temp_trace_stream: str):
    """openobserve#16349: only positive integers were kept, and `gen_ai.prompt.variable.<key>` attributes were stripped."""
    trace_id = uuid.uuid4().hex
    spans = [
        _gen_ai_span(
            "semver",
            trace_id,
            string_attr("gen_ai.prompt.name", "support-answer"),
            string_attr("gen_ai.prompt.version", "1.0.0"),
            string_attr("gen_ai.prompt.variable.customer", "acme"),
        ),
        _gen_ai_span(
            "alias",
            trace_id,
            string_attr("gen_ai.prompt.name", "support-answer"),
            string_attr("gen_ai.prompt.version", "prod"),
        ),
    ]
    resp = client.post("v1/traces", json=traces_request(spans), headers={"stream-name": temp_trace_stream})
    assert resp.status_code == 200, resp.text

    rows = wait_until(lambda: _gen_ai_rows(client, temp_trace_stream, 2), timeout=30, msg="the spans never became searchable")
    assert rows["semver"].get("gen_ai_prompt_version") == "1.0.0", rows["semver"]
    assert rows["alias"].get("gen_ai_prompt_version") == "prod", rows["alias"]
    assert rows["semver"].get("gen_ai_prompt_variable_customer") == "acme", rows["semver"]
