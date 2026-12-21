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
  firstRumEventIdentity,
  resolveRumSessionUserLabel,
  rumSessionUserIdentitySelect,
} from "./sessionUserIdentity";

describe("RUM session user labels", () => {
  it.each([
    [{ user_email: " ada@example.test ", user_name: "Ada", user_id: "42" }, "ada@example.test"],
    [{ user_email: " \t\n ", user_name: " Ada ", user_id: "42" }, "Ada"],
    [{ user_name: " ", user_id: " 42 " }, "42"],
    [{ user_email: null, user_name: " ", user_id: "" }, null],
  ] as const)("resolves %o in email, name, ID order", (identity, expected) => {
    expect(resolveRumSessionUserLabel(identity)).toBe(expected);
  });

  it("uses the earliest nonblank value across the breadcrumb and failed request batches", () => {
    const breadcrumbs = [
      { date: 10, usr_name: " " },
      { date: 30, usr_name: "Later" },
    ];
    const failedRequests = [{ date: 20, usr_name: " Earlier " }];
    expect(firstRumEventIdentity([...breadcrumbs, ...failedRequests], {})).toEqual({
      user_name: "Earlier",
    });
  });

  it("skips malformed identity fields without rendering their string representations", () => {
    const rows = [{ usr_email: false, usr_name: { value: "Ada" }, usr_id: 0 }];
    expect(firstRumEventIdentity(rows, {})).toEqual({ user_id: "0" });
  });

  it("keeps the first label across polls until a higher priority field arrives", () => {
    const previous = { user_name: "First" };
    expect(firstRumEventIdentity([{ usr_name: "Later", usr_id: "42" }], previous)).toEqual(
      previous,
    );
    expect(firstRumEventIdentity([{ usr_email: "new@example.test" }], previous)).toEqual({
      user_email: "new@example.test",
    });
  });

  it("emits typed nulls for missing columns and normalizes present values before aggregation", () => {
    const sql = rumSessionUserIdentitySelect({ usr_id: true }).join(", ");
    expect(sql).not.toMatch(/usr_name|usr_email/);
    expect(sql).toContain("CAST(NULL AS VARCHAR) AS user_name");
    expect(sql).toContain("CAST(NULL AS VARCHAR) AS user_email");
    expect(sql).toContain(
      "MAX(NULLIF(regexp_replace(CAST(usr_id AS VARCHAR), '^\\s+|\\s+$', '', 'g'), '')) AS user_id",
    );
  });
});
