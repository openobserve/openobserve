"""Skills & MCP usage: the pinned Insights queries return the documented numbers over search and streaming search.

The `.sql` files under `fixtures/skill_mcp_usage/` are pinned by `llmSkillMcpUsage.spec.ts`; this test runs them
unchanged (only `__STREAM__` is replaced) against five ingested traces. W1 is the last 30 minutes, W2 the 30 minutes
that ended 2 hours before W1 did. With `SKILL_MCP_STREAM` set the test writes into that stream and keeps it, so open
LLM Insights on it right after; run it again only once W1 has passed, or the earlier traces count twice.
"""

from __future__ import annotations

import os
import time
import uuid
from pathlib import Path

import pytest

from support.sse import read_sse_frames
from support.wait import wait_until

FIXTURES = Path(__file__).resolve().parents[2] / "fixtures" / "skill_mcp_usage"
MINUTE_NS = 60 * 10**9
SERVER = "mcp.example.com"
SKILL_SOURCE = "file:///skills/alpha"
KIND_INTERNAL, KIND_SERVER, KIND_CLIENT = 1, 2, 3
STATUS_ERROR = 2


def _attr(key: str, value: str | int) -> dict:
    if isinstance(value, int):
        return {"key": key, "value": {"intValue": str(value)}}
    return {"key": key, "value": {"stringValue": value}}


class _Trace:
    """One trace's spans, each starting a millisecond after the previous one."""

    def __init__(self, start_ns: int):
        self.trace_id = uuid.uuid4().hex
        self.start_ns = start_ns
        self.spans: list[dict] = []

    def span(
        self, name: str, attrs: dict, *, kind: int = KIND_INTERNAL, parent: str | None = None, error: bool = False
    ) -> str:
        span_id = uuid.uuid4().hex[:16]
        start = self.start_ns + len(self.spans) * 1_000_000
        span = {
            "traceId": self.trace_id,
            "spanId": span_id,
            "name": name,
            "kind": kind,
            "startTimeUnixNano": str(start),
            "endTimeUnixNano": str(start + 5_000_000),
            "attributes": [_attr(k, v) for k, v in attrs.items()],
        }
        if parent:
            span["parentSpanId"] = parent
        if error:
            span["status"] = {"code": STATUS_ERROR}
        self.spans.append(span)
        return span_id

    def tool(self, name: str, attrs: dict, **kw) -> str:
        return self.span(name, {"gen_ai.operation.name": "execute_tool", **attrs}, **kw)

    def skill(
        self,
        skill: str,
        *,
        resource: str | None = None,
        error: bool = False,
        error_type: str | None = None,
        source: str | None = None,
        parent: str | None = None,
    ):
        attrs = {"gen_ai.tool.name": "load_skill", "gen_ai.skill.name": skill}
        if source or skill == "alpha":
            attrs["gen_ai.skill.source.uri"] = source or SKILL_SOURCE
        if resource:
            attrs["gen_ai.skill.resource.name"] = resource
        if error_type:
            attrs["error.type"] = error_type
        return self.tool(f"execute_tool load_skill {skill}", attrs, error=error, parent=parent)

    def mcp(
        self,
        tool: str,
        *,
        server: bool = True,
        operation: bool = True,
        error_type: str | None = None,
        parent: str | None = None,
    ):
        attrs = {"gen_ai.tool.name": tool, "mcp.method.name": "tools/call"}
        if server:
            attrs.update({"server.address": SERVER, "server.port": 443})
        if error_type:
            attrs["error.type"] = error_type
        emit = self.tool if operation else self.span
        return emit(f"tools/call {tool}", attrs, kind=KIND_CLIENT, parent=parent)

    def chat(self, tokens: int, *, parent: str | None = None) -> str:
        attrs = {
            "gen_ai.operation.name": "chat",
            "gen_ai.request.model": "skill-mcp-test-model",
            "gen_ai.response.model": "skill-mcp-test-model",
            "gen_ai.usage.input_tokens": tokens - tokens // 4,
            "gen_ai.usage.output_tokens": tokens // 4,
            "gen_ai.usage.total_tokens": tokens,
        }
        return self.span("chat skill-mcp-test-model", attrs, kind=KIND_CLIENT, parent=parent)


def _traces(now_ns: int) -> list[_Trace]:
    w1 = now_ns - 10 * MINUTE_NS
    t1, t2, t3, t4 = (_Trace(w1 + i * 10**9) for i in range(4))
    t5 = _Trace(now_ns - 125 * MINUTE_NS)

    t1.skill("alpha")
    t1.skill("alpha")
    t1.skill("beta", error=True)
    t1.skill("alpha", resource="references/guide.md")
    t1.chat(100)

    t2.mcp("search")
    t2.span(
        "tools/call search",
        {"gen_ai.tool.name": "search", "mcp.method.name": "tools/call", "server.address": SERVER, "server.port": 443},
        kind=KIND_SERVER,
    )
    t2.mcp("fmt", server=False, operation=False)
    t2.span("initialize", {"mcp.method.name": "initialize", "server.address": SERVER}, kind=KIND_CLIENT)
    t2.chat(200)

    agent = t3.span(
        "invoke_agent usage-agent",
        {"gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "usage-agent", "gen_ai.usage.total_tokens": 300},
    )
    t3.skill("alpha", parent=agent)
    t3.skill("beta", parent=agent)
    t3.mcp("search", error_type="tool_error", parent=agent)
    t3.chat(300, parent=agent)

    t4.tool("execute_tool skill", {"gen_ai.tool.name": "skill"})
    t4.tool("execute_tool mcp__srv__x", {"gen_ai.tool.name": "mcp__srv__x"})
    t4.span(
        "tools/call search",
        {"gen_ai.tool.name": "search", "mcp.method.name": "tools/call", "server.address": SERVER, "server.port": 443},
        kind=KIND_SERVER,
    )
    t4.chat(400)

    for _ in range(4):
        t5.skill("gamma")
    t5.chat(250)
    return [t1, t2, t3, t4, t5]


def _sql(name: str, stream: str) -> str:
    return (FIXTURES / f"{name}.sql").read_text().strip().replace("__STREAM__", stream)


def _run(client, name: str, stream: str, start_ns: int, end_ns: int, *, streamed: bool = False) -> list[dict]:
    resp = client.post(
        "_search_stream" if streamed else "_search",
        params={"type": "traces", "use_cache": "false", "search_type": "ui"},
        json={
            "query": {
                "sql": _sql(name, stream),
                "start_time": start_ns // 1000,
                "end_time": end_ns // 1000,
                "from": 0,
                "size": 100,
            }
        },
    )
    assert resp.status_code == 200, f"{name}: {resp.status_code} {resp.text[:500]}"
    if streamed:
        frames = read_sse_frames(resp)
        assert not [d for e, d in frames if e in ("error", "search_error")], frames
        metas = [d for e, d in frames if e == "search_response_metadata"]
        assert not any(m.get("results", {}).get("is_partial") for m in metas), metas
        hits = [d["hits"] for e, d in frames if e == "search_response_hits"]
        if hits:
            return hits[-1] if any(m.get("streaming_aggs") for m in metas) else [h for batch in hits for h in batch]
        return [h for m in metas for h in m.get("results", {}).get("hits", [])]
    return resp.json().get("hits", [])


def _ingest(client, stream: str, traces: list[_Trace]) -> None:
    spans = [s for t in traces for s in t.spans]
    body = {
        "resourceSpans": [
            {
                "resource": {"attributes": [_attr("service.name", "skill-mcp-usage")]},
                "scopeSpans": [{"scope": {"name": "skill-mcp-usage"}, "spans": spans}],
            }
        ]
    }
    resp = client.post("v1/traces", json=body, headers={"stream-name": stream})
    assert resp.status_code == 200, f"OTLP ingest failed: {resp.status_code} {resp.text[:300]}"


def _wait_for_traces(client, stream: str, window: tuple[int, int], expected: int) -> None:
    wait_until(
        lambda: (rows := _run(client, "coverage", stream, *window)) and int(rows[0].get("traces", 0)) == expected,
        timeout=90,
        interval=2,
        msg=f"{expected} traces in {stream}",
    )


@pytest.fixture(scope="module")
def usage(client):
    stream = os.environ.get("SKILL_MCP_STREAM") or f"skill_mcp_{uuid.uuid4().hex[:8]}"
    keep = bool(os.environ.get("SKILL_MCP_STREAM"))
    now_ns = time.time_ns()
    traces = _traces(now_ns)
    _ingest(client, stream, traces)
    w1 = (now_ns - 30 * MINUTE_NS, now_ns + MINUTE_NS)
    both = (now_ns - 150 * MINUTE_NS, now_ns + MINUTE_NS)
    _wait_for_traces(client, stream, both, 5)
    yield {"stream": stream, "w1": w1, "both": both, "ids": [t.trace_id for t in traces]}
    if not keep:
        client.delete(f"streams/{stream}?type=traces")


@pytest.fixture(scope="module")
def edge(client):
    """Usage with no token telemetry and a failed resource read, apart from the documented numbers."""
    stream = f"skill_mcp_edge_{uuid.uuid4().hex[:8]}"
    now_ns = time.time_ns()
    e1 = _Trace(now_ns - 10 * MINUTE_NS)
    e2 = _Trace(now_ns - 9 * MINUTE_NS)
    # Agent spans give the evidence drawer roots even when usage is unknown.
    agent = {"gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "edge-agent"}
    root1, root2 = e1.span("invoke_agent edge", agent), e2.span("invoke_agent edge", agent)
    e1.skill("delta", source="file:///skills/delta", parent=root1)
    e1.mcp("ping", parent=root1)
    e2.skill("eps", resource="references/missing.md", error=True, error_type="not_found", parent=root2)
    _ingest(client, stream, [e1, e2])
    w1 = (now_ns - 30 * MINUTE_NS, now_ns + MINUTE_NS)
    _wait_for_traces(client, stream, w1, 2)
    yield {"stream": stream, "w1": w1, "ids": [e1.trace_id, e2.trace_id]}
    client.delete(f"streams/{stream}?type=traces")


def _by(rows: list[dict], *keys: str) -> dict:
    return {tuple(r.get(k, "") for k in keys): r for r in rows}


def _metrics(row: dict, *names: str) -> tuple:
    return tuple(row.get(n) if n == "tokens" else int(row.get(n) or 0) for n in names)


def test_skill_rows_count_successful_loads_and_tokens_once_per_trace(client, usage):
    """Failed loads and resource reads are not loads; a repeat raises calls, never tokens."""
    rows = _by(_run(client, "skill_by_calls", usage["stream"], *usage["w1"]), "skill")
    assert set(rows) == {("alpha",), ("beta",)}, rows
    assert _metrics(rows[("alpha",)], "calls", "failed", "reads", "traces", "tokens") == (3, 0, 1, 2, 400)
    assert _metrics(rows[("beta",)], "calls", "failed", "reads", "traces", "tokens") == (1, 1, 0, 1, 300)
    assert rows[("alpha",)]["source_uri"] == SKILL_SOURCE
    assert int(rows[("alpha",)]["source_uris"]) == 1


def test_mcp_rows_count_tools_call_only_and_drop_the_server_span(client, usage):
    """Server and (server, tool) rows; no SERVER-side duplicate, no `initialize`, no name guessing from `mcp__`."""
    servers = _by(_run(client, "mcp_server_by_calls", usage["stream"], *usage["w1"]), "server")
    assert set(servers) == {(f"{SERVER}:443",), ("",)}, servers
    assert _metrics(servers[(f"{SERVER}:443",)], "calls", "failed", "traces", "tokens") == (1, 1, 1, 200)
    assert _metrics(servers[("",)], "calls", "failed", "traces", "tokens") == (1, 0, 1, 200)

    tools = _by(_run(client, "mcp_tool_by_calls", usage["stream"], *usage["w1"]), "server", "tool")
    assert set(tools) == {(f"{SERVER}:443", "search"), ("", "fmt")}, tools
    assert _metrics(tools[(f"{SERVER}:443", "search")], "calls", "failed", "traces", "tokens") == (1, 1, 1, 200)
    assert _metrics(tools[("", "fmt")], "calls", "failed", "traces", "tokens") == (1, 0, 1, 200)


def test_coverage_reports_the_window_totals(client, usage):
    """T4's bare `skill` and `mcp__srv__x` tool spans stay in tool_spans and in no row."""
    [row] = _run(client, "coverage", usage["stream"], *usage["w1"])
    got = {k: int(row.get(k) or 0) for k in row}
    assert got == {
        "traces": 4,
        "tokens": 1000,
        "token_traces": 4,
        "tool_spans": 11,
        "skill_spans": 6,
        "skill_other": 0,
        "mcp_spans": 3,
        "skill_traces": 2,
        "skill_tokens": 400,
        "skill_token_traces": 2,
        "mcp_traces": 1,
        "mcp_tokens": 200,
        "mcp_token_traces": 1,
    }


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("skill_by_calls", [("gamma", 4, 250), ("alpha", 3, 400), ("beta", 1, 300)]),
        ("skill_by_tokens", [("alpha", 3, 400), ("beta", 1, 300), ("gamma", 4, 250)]),
    ],
)
def test_both_sorts_over_the_wider_window(client, usage, name, expected):
    """Only the wider window adds gamma, first by calls but last by associated tokens."""
    narrow = _run(client, name, usage["stream"], *usage["w1"], streamed=True)
    assert [r["skill"] for r in narrow] == ["alpha", "beta"], narrow
    rows = _run(client, name, usage["stream"], *usage["both"], streamed=True)
    assert [(r["skill"], *_metrics(r, "calls", "tokens")) for r in rows] == expected, rows


def test_trace_scope_keeps_the_tools_and_usage_on_other_spans(client, usage):
    """Only T3 has an invoke_agent span; its separately instrumented calls and 300 tokens still count."""
    rows = _run(client, "skill_scoped", usage["stream"], *usage["w1"], streamed=True)
    assert [(r["skill"], *_metrics(r, "calls", "traces", "tokens")) for r in rows] == [
        ("alpha", 1, 1, 300),
        ("beta", 1, 1, 300),
    ]
    [coverage] = _run(client, "coverage_scoped", usage["stream"], *usage["w1"], streamed=True)
    assert _metrics(coverage, "traces", "skill_traces", "skill_tokens") == (1, 1, 300)


def test_a_failed_resource_read_is_a_read_and_neither_a_load_nor_a_failure(client, edge):
    """`eps` has one failed read: reads 1, no calls, no failed load, no traces, no tokens."""
    rows = _by(_run(client, "skill_by_calls", edge["stream"], *edge["w1"]), "skill")
    assert set(rows) == {("delta",), ("eps",)}, rows
    assert _metrics(rows[("eps",)], "calls", "failed", "reads", "traces") == (0, 0, 1, 0)
    assert rows[("eps",)].get("tokens") is None


def test_calls_in_traces_without_token_telemetry_have_unknown_tokens_not_zero(client, edge):
    """No span reported usage: `tokens` is null and `token_traces` 0, so the card shows an unknown, not 0."""
    skill = _by(_run(client, "skill_by_tokens", edge["stream"], *edge["w1"]), "skill")[("delta",)]
    assert _metrics(skill, "calls", "traces", "token_traces") == (1, 1, 0)
    assert skill.get("tokens") is None
    tool = _by(_run(client, "mcp_tool_by_tokens", edge["stream"], *edge["w1"]), "server", "tool")
    assert _metrics(tool[(f"{SERVER}:443", "ping")], "calls", "traces", "token_traces") == (1, 1, 0)
    assert tool[(f"{SERVER}:443", "ping")].get("tokens") is None

    [coverage] = _run(client, "coverage", edge["stream"], *edge["w1"])
    got = {k: int(coverage.get(k) or 0) for k in coverage}
    assert (got["traces"], got["token_traces"], got["skill_traces"], got["skill_token_traces"]) == (2, 0, 1, 0)
    assert (got["mcp_traces"], got["mcp_token_traces"], got["tokens"]) == (1, 0, 0)


def _drill_traces(client, name: str, usage: dict) -> dict[str, int]:
    return {h["trace_id"]: int(h.get("error_spans") or 0) for h in _run(client, name, usage["stream"], *usage["w1"])}


def test_a_skill_row_drill_opens_the_traces_of_every_span_the_row_counts(client, usage):
    t1, t2, t3, *_ = usage["ids"]
    assert set(_drill_traces(client, "drill_skill_alpha", usage)) == {t1, t3}
    # The SERVER-only T4 isn't evidence; both the call and error.type-only failure are.
    assert _drill_traces(client, "drill_mcp_tool_search", usage) == {t2: 0, t3: 1}


def test_a_row_with_only_reads_still_drills(client, edge):
    assert _drill_traces(client, "drill_skill_eps", edge) == {edge["ids"][1]: 1}


def test_uds_keeps_mcp_identity_and_error_attributes(client):
    stream = f"skill_mcp_uds_{uuid.uuid4().hex[:8]}"
    now_ns = time.time_ns()
    seed = _Trace(now_ns - 180 * MINUTE_NS)
    seed.span("seed", {"http.route": "/demo"})
    seed.chat(1)
    try:
        _ingest(client, stream, [seed])
        resp = client.streams.update_settings(stream, type_="traces", defined_schema_fields={"add": ["http_route"]})
        assert resp.status_code == 200, resp.text
        saved = client.get(f"streams/{stream}/schema", params={"type": "traces"}).json()["settings"]
        assert "http_route" in saved["defined_schema_fields"]

        _ingest(client, stream, _traces(now_ns))
        w1 = (now_ns - 30 * MINUTE_NS, now_ns + MINUTE_NS)
        _wait_for_traces(client, stream, w1, 4)
        rows = _by(_run(client, "mcp_tool_by_calls", stream, *w1), "server", "tool")
        assert set(rows) == {(f"{SERVER}:443", "search"), ("", "fmt")}
        assert _metrics(rows[(f"{SERVER}:443", "search")], "calls", "failed", "traces", "tokens") == (1, 1, 1, 200)
    finally:
        client.streams.delete(stream, type_="traces")
