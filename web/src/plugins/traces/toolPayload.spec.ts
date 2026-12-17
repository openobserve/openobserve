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
import { firstPayloadLines, payloadLineCount, payloadLines, toolErrorType } from "./toolPayload";

describe("payloadLines", () => {
  it("gives one line per top-level key, strings quoted and other values as JSON", () => {
    expect(payloadLines('{"command":"ls -la","timeout":15,"opts":{"a":[1,2]}}')).toEqual([
      { key: "command", value: '"ls -la"' },
      { key: "timeout", value: "15" },
      { key: "opts", value: '{"a":[1,2]}' },
    ]);
  });

  it("reads an object that is not a string", () => {
    expect(payloadLines({ q: "hello", ok: true })).toEqual([
      { key: "q", value: '"hello"' },
      { key: "ok", value: "true" },
    ]);
  });

  it("lists each MCP text item as text, then the other top-level keys", () => {
    const raw = JSON.stringify({
      content: [
        { type: "text", text: "line one\nline two" },
        { type: "image", data: "x" },
      ],
      isError: true,
    });
    expect(payloadLines(raw)).toEqual([
      { key: "text", value: '"line one\nline two"' },
      { key: "content", value: '{"type":"image","data":"x"}' },
      { key: "isError", value: "true" },
    ]);
  });

  it("pulls the text items out of a payload cut mid-JSON", () => {
    const raw = '{"content":[{"type":"text","text":"jq: parse error\\nexit 5"},{"type":"te…';
    expect(payloadLines(raw)).toEqual([{ key: "text", value: '"jq: parse error\nexit 5 …"' }]);
  });

  it("leaves plain or unreadable text to be shown as it is", () => {
    expect(payloadLines("just some output")).toBeUndefined();
    expect(payloadLines('{"broken": ')).toBeUndefined();
    expect(payloadLines("")).toBeUndefined();
    expect(payloadLines(undefined)).toBeUndefined();
    expect(payloadLines(null)).toBeUndefined();
  });

  it("names a bare JSON value", () => {
    expect(payloadLines("42")).toEqual([{ key: "value", value: "42" }]);
    expect(payloadLines("[1,2]")).toEqual([{ key: "value", value: "[1,2]" }]);
  });
});

describe("payloadLineCount and firstPayloadLines", () => {
  const lines = [
    { key: "a", value: '"1\n2\n3"' },
    { key: "b", value: "4" },
    { key: "c", value: "5" },
  ];

  it("counts the screen lines a multi-line value takes", () => {
    expect(payloadLineCount(lines)).toBe(5);
  });

  it("keeps the first lines, cutting the value where the limit falls", () => {
    expect(firstPayloadLines(lines, 2)).toEqual([{ key: "a", value: '"1\n2' }]);
    expect(firstPayloadLines(lines, 4)).toEqual([
      { key: "a", value: '"1\n2\n3"' },
      { key: "b", value: "4" },
    ]);
  });
});

describe("toolErrorType", () => {
  it("prefers the span's error type", () => {
    expect(toolErrorType({ error_type: "TimeoutError", status_message: "other" })).toBe(
      "TimeoutError",
    );
    expect(toolErrorType({ "error.type": "ValueError" })).toBe("ValueError");
  });

  it("falls back to the status message, then the status code", () => {
    expect(toolErrorType({ error_type: " ", status_message: "permission denied" })).toBe(
      "permission denied",
    );
    expect(toolErrorType({ status_code: 2 })).toBe("2");
  });

  it("says nothing when the span recorded nothing", () => {
    expect(toolErrorType({ span_status: "ERROR" })).toBeUndefined();
  });
});
