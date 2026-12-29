"""The trace list returns a bounded preview of an LLM trace's request, not its whole prompt.
A first prompt carries the whole conversation so far; 20 such traces once made a 3.47 MB page."""

from __future__ import annotations

import functools
import json
import logging
import secrets
import time
from collections.abc import Generator
from typing import Any

import pytest

from support.client import OpenObserveClient
from support.otlp_json import now_unix_nano, span, string_attr, traces_request
from support.sse import read_sse_response
from support.wait import wait_until

logger = logging.getLogger(__name__)

SEC = 1_000_000_000
HOUR_US = 60 * 60 * 1000 * 1000
PREVIEW_LEN = 400
ROUTES = ("latest", "latest_stream")
WORDS = "scheduler partition span query aggregate memory budget cache index stream".split()


def _text(chars: int) -> str:
    return " ".join(secrets.choice(WORDS) for _ in range(chars // 8))


@pytest.fixture
def stream(client: OpenObserveClient) -> Generator[str, None, None]:
    name = f"e2e_trace_preview_{secrets.token_hex(4)}"
    yield name
    try:
        client.streams.delete(name, type_="traces")
    except Exception as e:
        logger.warning("could not delete trace stream %s: %s", name, e)


def _chat(trace_id: str, start_ns: int, prompt: str) -> dict[str, Any]:
    return span(
        "chat claude",
        trace_id=trace_id,
        span_id=secrets.token_hex(8),
        time_unix_nano=start_ns,
        duration_nanos=2 * SEC,
        attributes=[
            string_attr("gen_ai.operation.name", "chat"),
            string_attr("gen_ai.request.model", "claude-sonnet-4"),
            string_attr("gen_ai.input.messages", prompt),
            string_attr("gen_ai.output.messages", json.dumps([{"role": "assistant", "content": _text(20_000)}])),
        ],
    )


def _list(client: OpenObserveClient, stream: str, route: str) -> tuple[dict[str, dict[str, Any]], int]:
    end_us = int(time.time() * 1_000_000) + 60_000_000
    params = {"start_time": end_us - HOUR_US, "end_time": end_us, "from": 0, "size": 20}
    resp = client.get(f"{stream}/traces/{route}", params=params)
    assert resp.status_code == 200, f"traces/{route} failed with {resp.status_code}: {resp.text[:300]}"
    hits = read_sse_response(resp)["results"]["hits"] if route == "latest_stream" else resp.json().get("hits") or []
    return {h["trace_id"]: h for h in hits}, len(resp.content)


def _list_all(
    client: OpenObserveClient, stream: str, route: str, trace_ids: list[str]
) -> tuple[dict[str, dict[str, Any]], int] | None:
    rows, size = _list(client, stream, route)
    return (rows, size) if all(t in rows for t in trace_ids) else None


def test_list_returns_the_request_cut_to_the_preview_budget(client: OpenObserveClient, stream: str):
    """Each trace carries its turn's request, cut to 400 characters, however large its prompts are."""
    request = "Second turn: rename the retry flag. " + _text(8_000)
    history = [
        {"role": "system", "content": _text(200_000)},
        {"role": "user", "content": "First turn: explain the scheduler"},
        {"role": "assistant", "content": _text(200_000)},
        {"role": "user", "content": [{"type": "text", "text": request}]},
    ]
    trace_ids = [secrets.token_hex(16) for _ in range(3)]
    start = now_unix_nano() - 120 * SEC
    spans = []
    for i, trace_id in enumerate(trace_ids):
        first = start + i * 10 * SEC
        spans.append(_chat(trace_id, first, json.dumps(history)))
        later = history + [{"role": "assistant", "content": _text(100_000)}]
        spans.append(_chat(trace_id, first + 3 * SEC, json.dumps(later)))
    resp = client.post("v1/traces", json=traces_request(spans), headers={"stream-name": stream})
    assert resp.status_code == 200, f"Precondition: the spans must ingest, got {resp.status_code}: {resp.text[:300]}"

    expected = [{"role": "user", "content": request[:PREVIEW_LEN] + "…"}]
    for route in ROUTES:
        rows, size = wait_until(
            functools.partial(_list_all, client, stream, route, trace_ids),
            timeout=90,
            interval=2,
            msg=f"traces/{route} must list every trace",
        )
        for trace_id in trace_ids:
            prompt = rows[trace_id]["gen_ai_input_messages"]
            assert json.loads(prompt) == expected, (
                f"{route}: the preview must be the turn's request cut to {PREVIEW_LEN} characters, got {prompt[:300]}"
            )
        assert size < 16_384, f"{route}: three traces must not carry their prompts, got {size} bytes"


def test_list_reads_the_text_of_an_openai_responses_request(client: OpenObserveClient, stream: str):
    """OpenAI Responses names a user's text part `input_text`; the preview carries its text."""
    prompt = [
        {"role": "developer", "content": "You are a search bot."},
        {"role": "user", "content": [{"type": "input_text", "text": "Find LCEL docs"}]},
    ]
    trace_id = secrets.token_hex(16)
    spans = [_chat(trace_id, now_unix_nano() - 60 * SEC, json.dumps(prompt))]
    resp = client.post("v1/traces", json=traces_request(spans), headers={"stream-name": stream})
    assert resp.status_code == 200, f"Precondition: the spans must ingest, got {resp.status_code}: {resp.text[:300]}"

    for route in ROUTES:
        rows, _ = wait_until(
            functools.partial(_list_all, client, stream, route, [trace_id]),
            timeout=90,
            interval=2,
            msg=f"traces/{route} must list the trace",
        )
        preview = rows[trace_id]["gen_ai_input_messages"]
        assert json.loads(preview) == [{"role": "user", "content": "Find LCEL docs"}], (
            f"{route}: the preview must carry the input_text part, got {preview}"
        )


def test_list_has_no_preview_when_the_first_prompt_has_no_user_message(client: OpenObserveClient, stream: str):
    """A first prompt the cut finds no user message in gives a null preview, never the whole prompt."""
    request = "Rename the retry flag. " + _text(200_000)
    prompts = {
        "object": json.dumps({"messages": [{"role": "user", "content": request}]}),
        "plain text": request,
        "no user role": json.dumps(
            [{"role": "system", "content": _text(200_000)}, {"role": "assistant", "content": request}]
        ),
    }
    trace_ids = {shape: secrets.token_hex(16) for shape in prompts}
    start = now_unix_nano() - 120 * SEC
    spans = [_chat(trace_ids[shape], start + i * 10 * SEC, prompt) for i, (shape, prompt) in enumerate(prompts.items())]
    resp = client.post("v1/traces", json=traces_request(spans), headers={"stream-name": stream})
    assert resp.status_code == 200, f"Precondition: the spans must ingest, got {resp.status_code}: {resp.text[:300]}"

    for route in ROUTES:
        rows, size = wait_until(
            functools.partial(_list_all, client, stream, route, list(trace_ids.values())),
            timeout=90,
            interval=2,
            msg=f"traces/{route} must list every trace",
        )
        for shape, trace_id in trace_ids.items():
            preview = rows[trace_id].get("gen_ai_input_messages")
            assert preview is None, f"{route}: a {shape} prompt must have no preview, got {str(preview)[:300]}"
            assert rows[trace_id].get("has_input_messages") is True, (
                f"{route}: a {shape} prompt must still mark the trace as having a prompt"
            )
        assert size < 16_384, f"{route}: three traces must not carry their prompts, got {size} bytes"
