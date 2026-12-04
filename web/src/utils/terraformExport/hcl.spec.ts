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
import { assignNames, fromJson, hclString, renderValue, sanitizeName, shellQuote } from "./hcl";

describe("hclString", () => {
  it("quotes a plain value unchanged", () => {
    expect(hclString("default/abc")).toBe('"default/abc"');
  });

  it("escapes quotes and backslashes", () => {
    expect(hclString('a "b" \\c')).toBe('"a \\"b\\" \\\\c"');
  });

  it("doubles template markers so they stay literal", () => {
    expect(hclString("${var.x} and %{if}")).toBe('"$${var.x} and %%{if}"');
  });

  it("leaves a lone $ or % alone", () => {
    expect(hclString("100% $5")).toBe('"100% $5"');
  });

  it("escapes control characters", () => {
    expect(hclString("a\nb\tc\rd\u0001")).toBe('"a\\nb\\tc\\rd\\u0001"');
  });
});

describe("shellQuote", () => {
  it("wraps a value in single quotes", () => {
    expect(shellQuote("openobserve_alert.high")).toBe("'openobserve_alert.high'");
  });

  it("keeps an embedded single quote safe", () => {
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });

  it("leaves shell metacharacters inert", () => {
    expect(shellQuote("$(rm -rf /) `x` ; &")).toBe("'$(rm -rf /) `x` ; &'");
  });
});

describe("sanitizeName", () => {
  it("lowercases and replaces runs of other characters with one underscore", () => {
    expect(sanitizeName("High Error-Rate!!  (prod)")).toBe("high_error_rate_prod");
  });

  it("prefixes a leading digit with r_", () => {
    expect(sanitizeName("5xx alerts")).toBe("r_5xx_alerts");
  });

  it("returns empty when nothing usable is left", () => {
    expect(sanitizeName("日本語")).toBe("");
    expect(sanitizeName("---")).toBe("");
  });
});

describe("assignNames", () => {
  it("falls back to the id when the name has no usable characters", () => {
    expect(assignNames([{ id: "3MpdABC", name: "日本語" }]).get("3MpdABC")).toBe("r_3mpdabc");
  });

  it("uses r when neither name nor id is usable", () => {
    expect(assignNames([{ id: "—", name: "" }]).get("—")).toBe("r");
  });

  it("suffixes collisions in name-then-id order", () => {
    const names = assignNames([
      { id: "c", name: "Errors" },
      { id: "a", name: "errors" },
      { id: "b", name: "Errors" },
    ]);
    // "Errors" sorts before "errors"; b before c among equal names.
    expect(names.get("b")).toBe("errors");
    expect(names.get("c")).toBe("errors_2");
    expect(names.get("a")).toBe("errors_3");
  });

  it("gives the same names whatever order the input arrives in", () => {
    const input = [
      { id: "1", name: "x" },
      { id: "2", name: "x" },
      { id: "3", name: "x_2" },
    ];
    const forward = assignNames(input);
    const backward = assignNames([...input].reverse());
    expect([...forward.entries()].sort()).toEqual([...backward.entries()].sort());
  });

  it("never hands out the same name twice", () => {
    const names = assignNames([
      { id: "1", name: "x" },
      { id: "2", name: "x" },
      { id: "3", name: "x_2" },
    ]);
    expect(new Set(names.values()).size).toBe(3);
    expect(names.get("3")).toBe("x_2_2");
  });
});

describe("renderValue", () => {
  it("quotes object keys that are HCL keywords so jsonencode stays parseable", () => {
    const out = renderValue(fromJson({ for: 1, in: 2, if: 3, true: 4, false: 5, null: 6, ok: 7 }));
    for (const key of ["for", "in", "if", "true", "false", "null"])
      expect(out).toContain(`"${key}"`);
    expect(out).toMatch(/\n {2}ok {6}= 7\n/);
  });
});
