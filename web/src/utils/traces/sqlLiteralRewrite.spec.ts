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
import { Parser } from "@openobserve/node-sql-parser";
import { rewriteWhereLiterals, type LiteralNode } from "./sqlLiteralRewrite";

const parser = new Parser();

const collectAndReplace = (
  whereClause: string,
  targetValue: string,
  replacementSql: string,
): string | null =>
  rewriteWhereLiterals(whereClause, parser, "traces", (where) => {
    const out = new Map<LiteralNode, string>();
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      const lit = node as Partial<LiteralNode>;
      if (lit.type === "single_quote_string" && lit.value === targetValue) {
        out.set(lit as LiteralNode, replacementSql);
        return;
      }
      Object.values(node).forEach(walk);
    };
    walk(where);
    return out;
  });

describe("rewriteWhereLiterals", () => {
  it("rewrites literals when a line comment contains an unmatched apostrophe", () => {
    const where = "-- don't include healthchecks\nduration > '10ms'";
    expect(collectAndReplace(where, "10ms", "10000000")).toBe(
      "-- don't include healthchecks\nduration > 10000000",
    );
  });

  it("rewrites literals when a block comment contains an unmatched apostrophe", () => {
    const where = "/* user's trace */ duration > '10ms'";
    expect(collectAndReplace(where, "10ms", "10000000")).toBe(
      "/* user's trace */ duration > 10000000",
    );
  });

  it("rewrites literals after a double-quoted identifier with escaped quotes", () => {
    const where = '"user\'s""col" = \'10ms\'';
    expect(collectAndReplace(where, "10ms", "10000000")).toBe('"user\'s""col" = 10000000');
  });
});
