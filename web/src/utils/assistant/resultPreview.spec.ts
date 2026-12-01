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

import cases from "./__fixtures__/result-preview-cases.json";
import { previewOrRaw, previewResponse } from "./resultPreview";

describe("previewResponse", () => {
  // o2-ai's tool_formatting and the server projection (projection.rs) read the same cases.
  it.each(cases as { name: string; tool: string; body: unknown; preview: unknown }[])(
    "$name",
    ({ tool, body, preview }) => {
      expect(previewResponse(tool, body)).toEqual(preview);
    },
  );

  it("previews a long hyphenated value quickly", () => {
    const body = { note: "a-".repeat(4096), other: "b.".repeat(4096) };
    const start = performance.now();
    const preview = previewResponse("GetThing", body);
    expect(performance.now() - start).toBeLessThan(50);
    expect(preview).toEqual({
      fields: [
        ["note", "a-".repeat(100)],
        ["other", "b.".repeat(100)],
      ],
    });
  });

  it("builds nothing from an empty or scalar body", () => {
    expect(previewResponse("GetAlert", {})).toBeNull();
    expect(previewResponse("GetAlert", "text")).toBeNull();
  });
});

describe("previewOrRaw", () => {
  it("keeps an older agent's empty query result as its count and timing", () => {
    expect(previewOrRaw("SearchSQL", { total: 0, took: 4 })).toEqual({ total: 0, took: 4 });
  });

  it("bounds and redacts an older agent's items and fields", () => {
    const items = Array.from({ length: 15 }, (_, i) => ({
      name: `u${i}`,
      password: "hunter2",
      passcode: 1234,
      a: 1,
      b: 2,
      c: 3,
      d: 4,
      e: 5,
      note: "x".repeat(600),
    }));
    const out = previewOrRaw("ListUsers", { items, total: 15 }) as {
      columns: string[];
      items: Record<string, unknown>[];
      total: number;
    };
    expect(out.columns).toEqual(["name", "password", "passcode", "a", "b", "c"]);
    expect(out.items).toHaveLength(10);
    expect(out.items[0]).toEqual({
      name: "u0",
      password: "[redacted]",
      passcode: "[redacted]",
      a: 1,
      b: 2,
      c: 3,
    });
    expect(out.total).toBe(15);
    const fields = previewOrRaw("GetUser", {
      fields: [
        ["name", "u"],
        ["api_token", "t0k"],
        ["note", "y".repeat(600)],
      ],
      name: "u",
    }) as { fields: [string, unknown][]; name: string };
    expect(fields.fields).toEqual([
      ["name", "u"],
      ["api_token", "[redacted]"],
      ["note", "y".repeat(200)],
    ]);
    expect(fields.name).toBe("u");
  });

  it("keeps a current agent's column order and redacts a query's hits", () => {
    const sent = {
      columns: ["email", "role"],
      items: [{ role: "admin" }, { email: "b@x.io", role: "viewer" }],
      total: 2,
    };
    expect(previewOrRaw("ListUsers", sent)).toEqual(sent);
    const hits = previewOrRaw("SearchSQL", {
      hits: [{ msg: "ok", headers: { Authorization: "Bearer abc" }, token: "t" }],
      total: 1,
      took: 4,
    }) as { hits: Record<string, unknown>[]; total: number; took: number };
    expect(hits.hits[0].token).toBe("[redacted]");
    expect(JSON.stringify(hits.hits[0])).not.toContain("Bearer abc");
    expect(hits.total).toBe(1);
    expect(hits.took).toBe(4);
  });
});
