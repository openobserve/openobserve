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
import { requoteFilterFieldNames } from "@/utils/query/sqlIdentifiers";

const fields = new Set(["message", "_timestamp", "level", "k8s-pod"]);

describe("requoteFilterFieldNames", () => {
  it("keeps a double quote inside a single-quoted LIKE literal", () => {
    expect(requoteFilterFieldNames(`message LIKE '%"%'`, fields)).toBe(`message LIKE '%"%'`);
  });

  it("keeps the quotes and spaces inside a str_match literal", () => {
    const filter = `str_match(message,'File "app.py"')`;
    expect(requoteFilterFieldNames(filter, fields)).toBe(filter);
  });

  it("keeps the phrase quotes inside a match_all literal", () => {
    const filter = `match_all('"timeout retry"')`;
    expect(requoteFilterFieldNames(filter, fields)).toBe(filter);
  });

  it("keeps an escaped single quote from ending the literal early", () => {
    const filter = `message = 'it''s "x"' AND level = 'a'`;
    expect(requoteFilterFieldNames(filter, fields)).toBe(filter);
  });

  it("adds spaces around operators and keeps the single-quoted literals", () => {
    expect(requoteFilterFieldNames(`level='error' AND message LIKE '%x%'`, fields)).toBe(
      `level = 'error' AND message LIKE '%x%'`,
    );
  });

  it("unquotes a quoted field name that needs no quoting", () => {
    expect(requoteFilterFieldNames(`"_timestamp" > 5 AND "level" = 'a'`, fields)).toBe(
      `_timestamp > 5 AND level = 'a'`,
    );
  });

  it("keeps the quotes on a field name that needs them and adds them when missing", () => {
    expect(requoteFilterFieldNames(`"k8s-pod" = 'a'`, fields)).toBe(`"k8s-pod" = 'a'`);
    expect(requoteFilterFieldNames(`k8s-pod = 'a'`, fields)).toBe(`"k8s-pod" = 'a'`);
  });

  it("does not touch a quoted name that is not a known field", () => {
    expect(requoteFilterFieldNames(`"other col" = 'a'`, fields)).toBe(`"other col" = 'a'`);
  });
});
