"""LLM sessions lose no request to the prompt cut their queries read.

The session queries cut each prompt to a user message. These cases sit at its edge: a user
message that holds no text.
"""

from __future__ import annotations

import json
import logging
import secrets
import time
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.otlp_json import now_unix_nano, span, string_attr, traces_request
from support.wait import wait_until

logger = logging.getLogger(__name__)

SEC = 1_000_000_000
HOUR_US = 60 * 60 * 1000 * 1000
IMAGE = {"type": "image_url", "image_url": {"url": "data:image/png;base64,QUJD"}}


@pytest.fixture
def stream(client: OpenObserveClient) -> Generator[str, None, None]:
    name = f"e2e_llm_session_{secrets.token_hex(4)}"
    yield name
    try:
        client.streams.delete(name, type_="traces")
    except Exception as e:
        logger.warning("could not delete trace stream %s: %s", name, e)


def _chat(trace_id: str, session: str, start_ns: int, messages: list[dict[str, Any]]) -> dict[str, Any]:
    return span(
        "chat gpt-4o",
        trace_id=trace_id,
        span_id=secrets.token_hex(8),
        time_unix_nano=start_ns,
        duration_nanos=2 * SEC,
        attributes=[
            string_attr("gen_ai.operation.name", "chat"),
            string_attr("gen_ai.request.model", "gpt-4o"),
            string_attr("gen_ai.conversation.id", session),
            string_attr("gen_ai.input.messages", json.dumps(messages)),
            string_attr("gen_ai.output.messages", json.dumps([{"role": "assistant", "content": "ok"}])),
        ],
    )


def _ingest(client: OpenObserveClient, stream: str, spans: list[dict[str, Any]]) -> None:
    resp = client.post("v1/traces", json=traces_request(spans), headers={"stream-name": stream})
    assert resp.status_code == 200, f"Precondition: the spans must ingest, got {resp.status_code}: {resp.text}"


def _window() -> dict[str, int]:
    end_us = int(time.time() * 1_000_000) + 60_000_000
    return {"start_time": end_us - HOUR_US, "end_time": end_us}


def _turns(client: OpenObserveClient, stream: str, session: str, window: dict[str, int]) -> dict[str, dict[str, Any]]:
    resp = client.get(f"{stream}/traces/session/details", params={"session_id": session, "size": 100, **window})
    assert resp.status_code == 200, f"session details failed with {resp.status_code}: {resp.text[:300]}"
    return {turn["trace_id"]: turn for turn in resp.json().get("hits") or []}


def _session(client: OpenObserveClient, stream: str, session: str) -> dict[str, Any] | None:
    resp = client.get(f"{stream}/traces/session", params={"from": 0, "size": 25, **_window()})
    assert resp.status_code == 200, f"session list failed with {resp.status_code}: {resp.text[:300]}"
    return next((hit for hit in resp.json().get("hits") or [] if hit["session_id"] == session), None)


def _user_texts(prompt: Any) -> list[str]:
    """The text of each user message of a turn's prompt, as a page reads it for the turn preview."""
    messages = json.loads(prompt) if isinstance(prompt, str) else prompt
    return [m["content"] for m in messages if m.get("role") == "user" and isinstance(m.get("content"), str)]


def test_a_turn_after_a_tool_result_keeps_its_request(client: OpenObserveClient, stream: str):
    """A prompt whose last user message is a tool result still carries the user message that holds the request."""
    session, trace_id = f"sess-{secrets.token_hex(4)}", secrets.token_hex(16)
    request = "What is the weather in Paris today?"
    messages = [
        {"role": "user", "content": request},
        {"role": "assistant", "content": [{"type": "tool_use", "id": "tu_1", "name": "weather", "input": {}}]},
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "tu_1", "content": "18C"}]},
    ]
    _ingest(client, stream, [_chat(trace_id, session, now_unix_nano() - 60 * SEC, messages)])

    def turn() -> dict[str, Any] | None:
        return _turns(client, stream, session, _window()).get(trace_id)

    prompt = wait_until(turn, timeout=90, interval=2, msg="the turn must be listed")["gen_ai_input_messages"]
    assert request in _user_texts(prompt), f"the turn's prompt must keep its request, got {str(prompt)[:300]}"


def test_a_session_that_opens_with_an_image_shows_its_first_text(client: OpenObserveClient, stream: str):
    """A first user message without text does not hide the next user message of the same prompt."""
    session, trace_id = f"sess-{secrets.token_hex(4)}", secrets.token_hex(16)
    messages = [
        {"role": "user", "content": [IMAGE]},
        {"role": "assistant", "content": "I see a chart."},
        {"role": "user", "content": "Describe the chart in one line"},
    ]
    _ingest(client, stream, [_chat(trace_id, session, now_unix_nano() - 60 * SEC, messages)])

    listed = wait_until(lambda: _session(client, stream, session), timeout=90, interval=2, msg="the session must list")
    assert listed["first_user_message"] == "Describe the chart in one line", (
        f"the session must show its first user text, got {listed.get('first_user_message')!r}"
    )
