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
import { scopeFilterToStream, streamQualifiedFields } from "./streamScopedFilter";

const STREAMS = ["foo", "bar"];

const CASES: [string, string, string][] = [
  ["foo.level='error' or bar.level='error'", "foo", "foo.level='error' or NULL"],
  ["foo.level='error' or bar.level='error'", "bar", "NULL or bar.level='error'"],
  ["not bar.level = 'x'", "foo", "not NULL"],
  ["bar.level between 1 and 5 or foo.a = 1", "foo", "NULL or foo.a = 1"],
  ["case when bar.x = 'a' and foo.y = 1 then 1 else 0 end = 1", "foo", "NULL"],
  ["foo.a = 1 and (bar.b = 2 or foo.c = 3)", "foo", "foo.a = 1 and (NULL or foo.c = 3)"],
  ["(foo.a + 1) > 2 or bar.b = 2", "foo", "(foo.a + 1) > 2 or NULL"],
  ["extract(hour from bar.ts) = 3 and foo.a = 1", "foo", "NULL and foo.a = 1"],
  [
    String.raw`foo.p = 'C:\temp\new' or bar.x = 'run ${"`"}ls${"`"}'`,
    "foo",
    String.raw`foo.p = 'C:\temp\new' or NULL`,
  ],
  [
    "foo.msg = 'see bar.level' or foo.n = 'it''s bar.x'",
    "foo",
    "foo.msg = 'see bar.level' or foo.n = 'it''s bar.x'",
  ],
  [`"bar".level = 1 or Bar.level = 2 or foo.a = 3`, "foo", "NULL or NULL or foo.a = 3"],
  ["bar.x is null", "foo", "NULL"],
  ["foo.level is distinct from 'x'", "foo", "foo.level is distinct from 'x'"],
  ["baz.level = 1", "foo", "baz.level = 1"],
  ["(bar.a = 1", "foo", "NULL"],
  ["bar.a = 'x", "foo", "bar.a = 'x"],
  ["bar.level='x'or foo.a=1", "foo", "NULL or foo.a=1"],
  [`foo.a=1 or"bar".x=1`, "foo", "foo.a=1 or NULL"],
];

describe("scopeFilterToStream", () => {
  it.each(CASES)("scopes %s to %s", (filter, stream, expected) => {
    expect(scopeFilterToStream(filter, stream, STREAMS)).toBe(expected);
  });

  it.each([
    ...new Set(CASES.map(([filter]) => filter)),
    "not (bar.a = 1 or foo.b = 2)",
    "foo.a not between bar.lo and 5 or foo.b = 1",
    "bar.a in (1, 2) and foo.b in ('x', bar.c)",
    "(bar.a + 1) > 2 and foo.b = 1",
    "foo.a = 1 or (bar.b)",
    "coalesce(bar.a, foo.b) = 1 and bar /* note */ . level = 'x'",
  ])("leaves no other stream's field in %s", (filter) => {
    for (const stream of STREAMS) {
      const scoped = scopeFilterToStream(filter, stream, STREAMS);
      const others = streamQualifiedFields(scoped, STREAMS).filter((f) => f.stream !== stream);
      expect(others).toEqual([]);
    }
  });
});

describe("scopeFilterToStream with a stream named in upper case", () => {
  it("quotes the qualifiers the engine would fold to lower case", () => {
    const streams = ["MyApp", "other"];
    const filter = `MyApp.level='error' or other.level='error' or myapp.code=1 or "MyApp".x=2`;
    expect(scopeFilterToStream(filter, "MyApp", streams)).toBe(
      `"MyApp".level='error' or NULL or "MyApp".code=1 or "MyApp".x=2`,
    );
    expect(scopeFilterToStream(filter, "other", streams)).toBe(
      "NULL or other.level='error' or NULL or NULL",
    );
  });
});

describe("streamQualifiedFields", () => {
  it("lists the fields qualified with a selected stream, outside literals", () => {
    const filter = `foo.a = 1 or "bar".b = 2 or Bar.c = 3 or baz.d = 4 or x = 'bar.e'`;
    expect(streamQualifiedFields(filter, STREAMS)).toEqual([
      { stream: "foo", field: "a" },
      { stream: "bar", field: "b" },
      { stream: "bar", field: "c" },
    ]);
  });
});
