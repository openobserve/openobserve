// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest";
import { spanErrorTextSql } from "./traceErrorSummary";
import {
  byTrace,
  failedCallName,
  failedSpansSql,
  lastCallStatusSql,
  sessionPredicate,
  toFailedSpan,
  traceIdsPredicate,
  turnFailures,
  type FailedSpan,
} from "./turnFailures";

const span = (spanId: string, extra: Partial<FailedSpan> = {}): FailedSpan => ({
  traceId: "t1",
  spanId,
  parentSpanId: "root",
  isRoot: false,
  toolName: "",
  operationName: spanId,
  operation: "execute_tool",
  errorText: "",
  endTime: 0,
  ...extra,
});

const ids = (spans: FailedSpan[]) => spans.map((s) => s.spanId);

describe("turnFailures", () => {
  it("leaves an answered turn's failed tools as failed calls, the op-less ones included", () => {
    const spans = [
      span("bash", { endTime: 10 }),
      // A Claude Code tool fails on a child span with no operation name.
      span("exec", { operation: "", parentSpanId: "tool", endTime: 20 }),
    ];
    const { failure, calls } = turnFailures(spans, false);
    expect(failure).toBeNull();
    expect(ids(calls)).toEqual(["bash", "exec"]);
  });

  it("counts a retried LLM error as a failed call, not as the turn's failure", () => {
    const { failure, calls } = turnFailures([span("chat-429", { operation: "chat" })], false);
    expect(failure).toBeNull();
    expect(ids(calls)).toEqual(["chat-429"]);
  });

  it("names the last failed LLM call as the failure and keeps an earlier one as a call", () => {
    const spans = [
      span("chat-retried", { operation: "chat", endTime: 10 }),
      span("grep", { endTime: 20 }),
      span("chat-final", { operation: "chat", endTime: 30 }),
    ];
    const { failure, calls } = turnFailures(spans, true);
    expect(failure?.spanId).toBe("chat-final");
    expect(ids(calls)).toEqual(["chat-retried", "grep"]);
  });

  it("breaks an end-time tie between failed LLM calls on span id, as the summary does", () => {
    const spans = [
      span("a", { operation: "chat", endTime: 30 }),
      span("b", { operation: "chat", endTime: 30 }),
    ];
    expect(turnFailures(spans, true).failure?.spanId).toBe("b");
    expect(turnFailures([...spans].reverse(), true).failure?.spanId).toBe("b");
  });

  it("names a failed root as the failure, and never counts it as a call", () => {
    const root = span("agent", { isRoot: true, parentSpanId: "", operation: "invoke_agent" });
    const { failure, calls } = turnFailures([root, span("edit")], false);
    expect(failure?.spanId).toBe("agent");
    expect(ids(calls)).toEqual(["edit"]);
  });

  // A single-chat trace: the root span is the LLM call.
  it("counts a failed root LLM call once, as the failure", () => {
    const root = span("chat", { isRoot: true, parentSpanId: "", operation: "chat" });
    const { failure, calls } = turnFailures([root], false);
    expect(failure?.spanId).toBe("chat");
    expect(calls).toEqual([]);
  });

  it("drops both the failed root and the failed last LLM call from the calls", () => {
    const root = span("agent", { isRoot: true, parentSpanId: "", operation: "invoke_agent" });
    const chat = span("chat", { operation: "chat", endTime: 50 });
    const { failure, calls } = turnFailures([root, chat, span("bash")], true);
    expect(failure?.spanId).toBe("agent");
    expect(ids(calls)).toEqual(["bash"]);
  });

  it("keeps a turn that ended on a failed tool answered: only the LLM call can fail it", () => {
    const { failure, calls } = turnFailures([span("ask", { endTime: 99 })], false);
    expect(failure).toBeNull();
    expect(ids(calls)).toEqual(["ask"]);
  });
});

describe("failedCallName", () => {
  it("takes the tool, else the parent's tool, else the span name", () => {
    const toolOf = (id: string) => (id === "tool" ? "Bash" : "");
    expect(failedCallName(span("s", { toolName: "read" }), toolOf)).toBe("read");
    expect(failedCallName(span("s", { parentSpanId: "tool", operationName: "x" }), toolOf)).toBe(
      "Bash",
    );
    expect(failedCallName(span("s", { operationName: "chat claude" }), toolOf)).toBe("chat claude");
    expect(failedCallName(span("s", { operationName: "chat claude" }))).toBe("chat claude");
  });
});

describe("byTrace", () => {
  it("groups failed spans by trace in the order given", () => {
    const grouped = byTrace([
      span("a", { traceId: "t1" }),
      span("b", { traceId: "t2" }),
      span("c", { traceId: "t1" }),
    ]);
    expect([...grouped].map(([trace, spans]) => [trace, ids(spans)])).toEqual([
      ["t1", ["a", "c"]],
      ["t2", ["b"]],
    ]);
  });
});

describe("toFailedSpan", () => {
  it("reads a query row, trimming the text and reading a missing value as empty", () => {
    expect(
      toFailedSpan({
        trace_id: "t1",
        span_id: "s1",
        parent_span_id: null,
        is_root: 1,
        gen_ai_tool_name: "bash",
        operation_name: "execute_tool bash",
        gen_ai_operation_name: "execute_tool",
        error_text: " Tests 1 failed · exit 1 ",
        end_time: "42",
      }),
    ).toEqual({
      traceId: "t1",
      spanId: "s1",
      parentSpanId: "",
      isRoot: true,
      toolName: "bash",
      operationName: "execute_tool bash",
      operation: "execute_tool",
      errorText: "Tests 1 failed · exit 1",
      endTime: 42,
    });
  });
});

describe("failed span queries", () => {
  const all = new Set([
    "reference_parent_span_id",
    "gen_ai_tool_name",
    "gen_ai_operation_name",
    "gen_ai_conversation_id",
    "status_message",
  ]);

  it("reads only failed spans, with the shared error text, earliest first", () => {
    const sql = failedSpansSql("llm", traceIdsPredicate(["a", "b'c"]), all);
    expect(sql).toContain(`FROM "llm"`);
    expect(sql).toContain("WHERE span_status = 'ERROR' AND trace_id IN ('a','b''c')");
    expect(sql).toContain(`${spanErrorTextSql(all)} AS error_text`);
    expect(sql).toContain(
      "CASE WHEN (reference_parent_span_id IS NULL OR reference_parent_span_id = '') THEN 1 ELSE 0 END AS is_root",
    );
    expect(sql).toMatch(/ORDER BY start_time ASC LIMIT \d+$/);
  });

  it("names no column the stream lacks", () => {
    const sql = failedSpansSql("llm", "trace_id = 'a'", new Set());
    for (const column of ["reference_parent_span_id", "gen_ai_tool_name", "status_message"]) {
      expect(sql).not.toContain(`${column} AS`);
      expect(sql).not.toContain(`(${column}`);
    }
    expect(sql).toContain("0 AS is_root");
    expect(sql).toContain("'' AS error_text");
  });

  it("reads each trace's last non-root LLM call, and nothing without an operation column", () => {
    const sql = lastCallStatusSql("llm", "gen_ai_conversation_id = 's1'", all)!;
    expect(sql).toContain(
      "FIRST_VALUE(span_status ORDER BY end_time DESC, span_id DESC) FILTER (WHERE gen_ai_operation_name IN ('chat', 'text_completion', 'generate_content', 'embeddings') AND NOT (reference_parent_span_id IS NULL OR reference_parent_span_id = ''))",
    );
    expect(sql).toContain("GROUP BY trace_id");
    expect(lastCallStatusSql("llm", "x", new Set(["reference_parent_span_id"]))).toBeNull();
  });

  it("matches a session by the column the Sessions list groups by", () => {
    expect(sessionPredicate(all, "s'1")).toBe("gen_ai_conversation_id = 's''1'");
    expect(sessionPredicate(new Set(["llm_session_id"]), "s1")).toBe("llm_session_id = 's1'");
    expect(sessionPredicate(new Set(), "s1")).toBeNull();
  });
});
