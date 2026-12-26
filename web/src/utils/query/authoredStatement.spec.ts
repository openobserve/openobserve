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

import { describe, expect, it, vi } from "vitest";
import { isAuthoredStatement } from "@/utils/query/authoredStatement";
import { createTracesSqlTexts } from "@/utils/traces/tracesSqlTexts";

// Fails the imports above if anything they load needs the SQL parser at module scope.
vi.mock("@openobserve/node-sql-parser/build/datafusionsql", () => {
  throw new Error("the SQL parser must not load with the traces SQL texts");
});

describe("isAuthoredStatement", () => {
  it.each([
    ["SeLeCt * from s"],
    ["wItH x as (select 1) select * from x"],
    ["ExPlAiN VeRbOsE select 1"],
    ["explain\n\tformat json select 1"],
    ['select "from" from "select"'],
    ["-- where a = 1\nSELECT 1"],
    ["/* select */ /* -- */ select 1"],
    ["((/* c */ select ')' from s)); -- end"],
    ["select"],
    ["select/* c */1"],
  ])("%j is a statement", (text) => {
    expect(isAuthoredStatement(text)).toBe(true);
  });

  it.each([
    [""],
    ["   "],
    ['"select" = 1'],
    ["'select * from s'"],
    ["name = 'with select' AND x = 1"],
    ["-- select * from s"],
    ["-- c\n-- select 1\nlevel = 'x'"],
    ["/* select * from s"],
    ["/* select 1 */ level = 'x'"],
    ["selects = 1"],
    ["select_count > 5"],
    ["with_retry = true"],
    ["explain"],
    ["explain -- c\nselect 1"],
    ["explained select 1"],
    ["(select 1) > 0"],
  ])("%j is not a statement", (text) => {
    expect(isAuthoredStatement(text)).toBe(false);
  });

  it("is what the traces SQL texts load, without the parser", () => {
    expect(createTracesSqlTexts).toBeTypeOf("function");
  });
});
