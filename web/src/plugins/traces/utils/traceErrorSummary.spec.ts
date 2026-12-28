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
import {
  errorSpansDeepestFirst,
  spanErrorMessage,
  spanErrorText,
  spanErrorTextSql,
  textColumns,
  toolResultErrorLine,
} from "./traceErrorSummary";

const span = (id: string, parent: string, extra: Record<string, unknown> = {}) => ({
  span_id: id,
  reference_parent_span_id: parent,
  service_name: `svc-${id}`,
  operation_name: `op-${id}`,
  start_time: 100,
  span_status: "UNSET",
  ...extra,
});

describe("errorSpansDeepestFirst", () => {
  it("returns no entries when no span has ERROR status", () => {
    expect(errorSpansDeepestFirst([span("a", ""), span("b", "a")])).toEqual([]);
    expect(errorSpansDeepestFirst([])).toEqual([]);
  });

  it("orders error spans by tree depth, deepest first", () => {
    const spans = [
      span("root", "", { span_status: "ERROR" }),
      span("mid", "root"),
      span("leaf", "mid", { span_status: "ERROR" }),
      span("child", "root", { span_status: "ERROR" }),
    ];
    expect(errorSpansDeepestFirst(spans).map((e) => e.spanId)).toEqual(["leaf", "child", "root"]);
  });

  it("breaks a depth tie by the earliest start time", () => {
    const spans = [
      span("root", ""),
      span("late", "root", { span_status: "ERROR", start_time: 500 }),
      span("early", "root", { span_status: "ERROR", start_time: 200 }),
    ];
    expect(errorSpansDeepestFirst(spans).map((e) => e.spanId)).toEqual(["early", "late"]);
  });

  it("treats a span whose parent is not in the trace as a root", () => {
    const spans = [
      span("orphan", "missing", { span_status: "ERROR", start_time: 1 }),
      span("root", ""),
      span("child", "root", { span_status: "ERROR", start_time: 9 }),
    ];
    expect(errorSpansDeepestFirst(spans).map((e) => e.spanId)).toEqual(["child", "orphan"]);
  });

  it("does not loop on a parent cycle", () => {
    const spans = [
      span("a", "b", { span_status: "ERROR" }),
      span("b", "a", { span_status: "ERROR" }),
    ];
    expect(errorSpansDeepestFirst(spans)).toHaveLength(2);
  });

  it("carries service, operation and message for each entry", () => {
    const spans = [span("a", "", { span_status: "ERROR", status_message: "boom" })];
    expect(errorSpansDeepestFirst(spans)).toEqual([
      { spanId: "a", serviceName: "svc-a", operationName: "op-a", message: "boom" },
    ]);
  });
});

describe("spanErrorMessage", () => {
  const exceptionEvents = JSON.stringify([
    { name: "log", _timestamp: 1, message: "ignored" },
    { name: "exception", _timestamp: 2, "exception.message": "connection reset by peer" },
  ]);

  it("prefers status_message", () => {
    expect(
      spanErrorMessage({
        status_message: "deadline exceeded",
        events: exceptionEvents,
        error_type: "Timeout",
        http_status_code: 504,
      }),
    ).toBe("deadline exceeded");
  });

  it("falls back to the exception event message when status_message is empty", () => {
    expect(spanErrorMessage({ status_message: "", events: exceptionEvents, error_type: "X" })).toBe(
      "connection reset by peer",
    );
  });

  it("reads events given as an array", () => {
    expect(
      spanErrorMessage({ events: [{ name: "exception", "exception.message": "kaput" }] }),
    ).toBe("kaput");
  });

  it("falls back to error_type when there is no exception message", () => {
    expect(spanErrorMessage({ status_message: "", events: "[]", error_type: "Timeout" })).toBe(
      "Timeout",
    );
  });

  it("falls back to the HTTP status code, either field name", () => {
    expect(spanErrorMessage({ events: "not json", http_status_code: 503 })).toBe("503");
    expect(spanErrorMessage({ http_response_status_code: "502" })).toBe("502");
  });

  it("ignores a non-error HTTP code", () => {
    expect(spanErrorMessage({ http_status_code: 200 })).toBe("");
    expect(spanErrorMessage({ http_status_code: 399, http_response_status_code: 404 })).toBe("404");
  });

  it("returns an empty string when no source is present", () => {
    expect(spanErrorMessage({})).toBe("");
    expect(spanErrorMessage({ status_message: "  ", events: "[]", http_status_code: 0 })).toBe("");
  });
});

describe("spanErrorText", () => {
  it("returns the picked message and the HTTP error code separately", () => {
    expect(
      spanErrorText({ status_message: "upstream request failed", http_status_code: "503" }),
    ).toEqual({ message: "upstream request failed", code: "503" });
  });

  it("returns empty parts when no source is present", () => {
    expect(spanErrorText({ status_message: " ", events: "[]", http_status_code: 302 })).toEqual({
      message: "",
      code: "",
    });
  });

  // Each source is read only when every more specific one is empty.
  it("reads the sources most specific first", () => {
    const span: Record<string, unknown> = {
      status_message: "status",
      exception_message: "exception attribute",
      events: JSON.stringify([
        { name: "exception", "exception.message": "event message", "exception.type": "EventType" },
      ]),
      error_message: "error message",
      error_type: "ErrorType",
      exception_type: "ExceptionType",
      gen_ai_tool_call_result: JSON.stringify({
        content: [{ text: "tool said no" }],
        isError: true,
      }),
    };
    const steps: Array<[string, () => void]> = [
      ["status", () => delete span.status_message],
      ["exception attribute", () => delete span.exception_message],
      [
        "event message",
        () => (span.events = [{ name: "exception", "exception.type": "EventType" }]),
      ],
      ["error message", () => delete span.error_message],
      ["ErrorType", () => delete span.error_type],
      ["ExceptionType", () => delete span.exception_type],
      ["EventType", () => delete span.events],
      ["tool said no", () => delete span.gen_ai_tool_call_result],
      ["", () => {}],
    ];
    for (const [expected, drop] of steps) {
      expect(spanErrorText(span).message).toBe(expected);
      drop();
    }
  });

  // SQL can read only the last event, so the Spans list and Top errors agree only if JS does the same.
  it("reads an exception only from the span's last event", () => {
    const retried = [
      { name: "exception", "exception.message": "first attempt" },
      { name: "exception", "exception.message": "final attempt" },
    ];
    expect(spanErrorText({ events: retried }).message).toBe("final attempt");
    expect(
      spanErrorText({
        events: [...retried, { name: "log", message: "retry gave up" }],
        error_type: "RetryError",
      }).message,
    ).toBe("RetryError");
  });
});

describe("toolResultErrorLine", () => {
  const failed = (text: string) =>
    JSON.stringify({ content: [{ type: "text", text }], isError: true });

  it("takes the last non-empty line, where a traceback or shell output puts the error", () => {
    expect(
      toolResultErrorLine(
        failed("Traceback (most recent call last):\n  File \"x.py\"\nKeyError: 'judge'\n\n"),
      ),
    ).toBe("KeyError: 'judge'");
  });

  it("turns a trailing [exit code N] into exit N after that line", () => {
    expect(toolResultErrorLine(failed("ls: cannot access 'x'\n\n\n[exit code 2]"))).toBe(
      "ls: cannot access 'x' · exit 2",
    );
    expect(toolResultErrorLine(failed("[exit code 143]\n"))).toBe("exit 143");
  });

  it("keeps a single-line message whole", () => {
    expect(toolResultErrorLine(failed("Path 'a.ts' not found"))).toBe("Path 'a.ts' not found");
  });

  it("reads only results marked failed", () => {
    expect(toolResultErrorLine(JSON.stringify({ content: [{ text: "ok" }], isError: false }))).toBe(
      "",
    );
    expect(toolResultErrorLine("plain output\n[exit code 1]")).toBe("");
    expect(toolResultErrorLine(undefined)).toBe("");
  });
});

describe("spanErrorTextSql", () => {
  it("coalesces the sources in spanErrorText's order", () => {
    const sql = spanErrorTextSql(
      new Set([
        "gen_ai_tool_call_result",
        "exception_type",
        "error_type",
        "error_message",
        "events",
        "exception_message",
        "status_message",
      ]),
    )!;
    const at = (needle: string) => sql.indexOf(needle);
    const positions = [
      at("btrim(status_message,"),
      at("btrim(exception_message,"),
      at("'exception.message'"),
      at("btrim(error_message,"),
      at("btrim(error_type,"),
      at("btrim(exception_type,"),
      at("'exception.type'"),
      at("json_get_bool(gen_ai_tool_call_result, 'isError')"),
    ];
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(sql.startsWith("COALESCE(")).toBe(true);
  });

  // A column the stream lacks fails the whole query, so it is never named.
  it("names only the columns the stream has", () => {
    const sql = spanErrorTextSql(new Set(["status_message", "span_id"]))!;
    expect(sql).toContain("status_message");
    expect(sql).not.toMatch(/COALESCE|span_id|events|error_type/);
    expect(spanErrorTextSql(new Set(["span_id"]))).toBeNull();
  });

  it("takes only text columns from a schema", () => {
    const fields = [
      { name: "status_message", type: "Utf8" },
      { name: "error_type", type: "Int64" },
      { name: "events", type: "LargeUtf8" },
    ];
    expect([...textColumns(fields)]).toEqual(["status_message", "events"]);
  });
});
