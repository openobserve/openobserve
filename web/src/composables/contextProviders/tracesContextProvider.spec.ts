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
import { createTracesContextProvider } from "./tracesContextProvider";

vi.mock("@/utils/date", () => ({
  getConsumableRelativeTime: vi.fn(() => ({ startTime: 100, endTime: 200 })),
}));

const store = { state: { selectedOrganization: { identifier: "org-ctx" } } };

const searchObjFor = (sqlMode: boolean, editorValue: string): any => ({
  meta: { sqlMode, searchMode: "spans" },
  data: {
    editorValue,
    stream: { selectedStream: { value: "default" } },
    datetime: { type: "relative", relativeTimePeriod: "15m" },
  },
});

describe("createTracesContextProvider", () => {
  it("sends the editor SQL and sqlMode when Traces SQL Mode is on", async () => {
    const sql = "SELECT service_name, count(*) FROM default GROUP BY service_name";
    const context = await createTracesContextProvider(searchObjFor(true, sql), store).getContext();

    expect(context.sqlMode).toBe(true);
    expect(context.currentSQLQuery).toBe(sql);
    expect(context.currentQuery).toBe("");
    expect(context.selectedStreams).toEqual(["default"]);
  });

  it("sends sqlMode false and no SQL when SQL Mode is off", async () => {
    const context = await createTracesContextProvider(
      searchObjFor(false, "service_name = 'api'"),
      store,
    ).getContext();

    expect(context.sqlMode).toBe(false);
    expect(context.currentSQLQuery).toBe("");
    expect(context.currentQuery).toBe("service_name = 'api'");
  });

  it("treats a missing meta as SQL Mode off", async () => {
    const searchObj = searchObjFor(false, "x");
    delete searchObj.meta;
    const context = await createTracesContextProvider(searchObj, store).getContext();

    expect(context.sqlMode).toBe(false);
    expect(context.currentSQLQuery).toBe("");
  });
});
