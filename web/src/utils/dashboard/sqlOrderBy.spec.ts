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
  firstTopLevelOrderBy,
  firstTopLevelOrderByKey,
  hasTopLevelOffset,
  hasTopLevelOrderBy,
} from "./sqlOrderBy";

describe("hasTopLevelOrderBy", () => {
  it("ignores ORDER BY inside literals, quoted identifiers, comments and parentheses", () => {
    expect(hasTopLevelOrderBy(`SELECT 'order by' AS s FROM t`)).toBe(false);
    expect(hasTopLevelOrderBy(`SELECT 'x' as "sort order by" FROM "pt"`)).toBe(false);
    expect(hasTopLevelOrderBy(`SELECT 1 as "a ""order by"" b" FROM t`)).toBe(false);
    expect(hasTopLevelOrderBy(`SELECT * FROM t -- order by y`)).toBe(false);
    expect(hasTopLevelOrderBy(`SELECT row_number() OVER (ORDER BY y) FROM t`)).toBe(false);
    expect(hasTopLevelOrderBy(`SELECT "order" FROM t ORDER BY "order"`)).toBe(true);
  });
});

describe("hasTopLevelOffset", () => {
  it.each([
    ["SELECT * FROM t ORDER BY v DESC OFFSET 10", true],
    ["SELECT * FROM t ORDER BY v DESC LIMIT 5 OFFSET 2", true],
    ["SELECT * FROM t ORDER BY v DESC", false],
    ["SELECT * FROM (SELECT * FROM t OFFSET 3) ORDER BY v", false],
    ["SELECT 'offset 3' AS s, \"offset\" FROM t", false],
    ["SELECT * FROM t ORDER BY v DESC LIMIT 5 OFFSET $1", true],
    ["SELECT * FROM t ORDER BY v DESC OFFSET 0", false],
    ["SELECT * FROM t WHERE offset > 100 ORDER BY v DESC", false],
    ["SELECT stack, offset, sum(v) AS v FROM t GROUP BY stack, offset ORDER BY v DESC", false],
    ["SELECT k.offset FROM t AS k ORDER BY v DESC", false],
  ])("finds a top-level OFFSET in %s", (sql, expected) => {
    expect(hasTopLevelOffset(sql)).toBe(expected);
  });
});

describe("firstTopLevelOrderByKey", () => {
  it("returns the first sort key when it is a plain or quoted column", () => {
    expect(firstTopLevelOrderByKey(`SELECT * FROM t ORDER BY cat DESC LIMIT 5`)).toBe("cat");
    expect(firstTopLevelOrderByKey(`SELECT * FROM t ORDER BY "c""at" desc, v`)).toBe('c"at');
    expect(firstTopLevelOrderByKey(`SELECT * FROM t order by cat -- newest`)).toBe("cat");
    expect(firstTopLevelOrderByKey(`SELECT * FROM t ORDER BY cat NULLS LAST`)).toBe("cat");
  });

  it.each([
    ["ORDER BY value DESC", { key: "value", descending: true }],
    ['ORDER BY "value" desc, stack', { key: "value", descending: true }],
    ["ORDER BY value ASC", { key: "value", descending: false }],
    ["ORDER BY value LIMIT 10", { key: "value", descending: false }],
    ["ORDER BY value DESC NULLS LAST", { key: "value", descending: true }],
  ])("reads the direction of the first sort key: %s", (orderBy, expected) => {
    expect(firstTopLevelOrderBy(`SELECT * FROM t ${orderBy}`)).toEqual(expected);
  });

  it("returns null without a top-level ORDER BY or with an expression key", () => {
    expect(firstTopLevelOrderByKey(`SELECT * FROM t`)).toBeNull();
    expect(firstTopLevelOrderByKey(`SELECT * FROM t ORDER BY lower(cat)`)).toBeNull();
    expect(firstTopLevelOrderByKey(`SELECT * FROM t ORDER BY t.cat`)).toBeNull();
    expect(firstTopLevelOrderByKey(`SELECT * FROM (SELECT * FROM t ORDER BY cat)`)).toBeNull();
  });
});
