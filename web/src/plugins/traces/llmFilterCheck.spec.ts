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
  dottedFieldHint,
  filterCheckSql,
  filterRejectionMessage,
  isFilterRejection,
} from "./llmFilterCheck";
import { streamQueryError } from "./composables/useLLMStreamQuery";

describe("filterCheckSql", () => {
  it("wraps the filter so a top-level OR stays inside the WHERE", () => {
    expect(filterCheckSql("llm", "a = 1 or b = 2")).toBe(
      `SELECT trace_id FROM "llm" WHERE (a = 1 or b = 2) LIMIT 1`,
    );
  });
});

describe("isFilterRejection", () => {
  it("treats a 400, search's answer to invalid SQL, as the filter being refused", () => {
    expect(isFilterRejection({ response: { status: 400 } })).toBe(true);
  });

  it.each([401, 403, 404, 408, 429])("keeps a valid filter on a %i", (status) => {
    expect(isFilterRejection({ response: { status } })).toBe(false);
    expect(isFilterRejection(streamQueryError({ content: { code: status, message: "m" } }))).toBe(
      false,
    );
  });

  it("reads a streamed search's error event, which carries its status as the code", () => {
    expect(
      isFilterRejection(streamQueryError({ content: { code: 400, message: "no field" } })),
    ).toBe(true);
    expect(isFilterRejection(streamQueryError({ content: { code: 500, message: "down" } }))).toBe(
      false,
    );
  });

  it("says nothing about the filter on a server or network failure", () => {
    expect(isFilterRejection({ response: { status: 503 } })).toBe(false);
    expect(isFilterRejection(new Error("offline"))).toBe(false);
    expect(isFilterRejection(null)).toBe(false);
  });
});

describe("filterRejectionMessage", () => {
  it("prefers the server's message, then its error, then the thrown one", () => {
    expect(filterRejectionMessage({ response: { data: { message: "m", error: "e" } } })).toBe("m");
    expect(filterRejectionMessage({ response: { data: { error: "e" } } })).toBe("e");
    expect(filterRejectionMessage(new Error("boom"))).toBe("boom");
    expect(filterRejectionMessage(null)).toBe("");
  });
});

describe("dottedFieldHint", () => {
  const fields = ["gen_ai_agent_version", "service_name"];

  it("names the stream field a dotted attribute is stored as", () => {
    expect(dottedFieldHint("gen_ai.agent.version = '1'", fields)).toEqual({
      field: "gen_ai.agent.version",
      name: "gen_ai_agent_version",
    });
  });

  it("ignores dotted text inside a quoted value", () => {
    expect(dottedFieldHint("service_name = 'gen_ai.agent.version'", fields)).toBeNull();
  });

  it("has no hint when the underscore form is not a field either", () => {
    expect(dottedFieldHint("foo.bar = 1", fields)).toBeNull();
  });
});
