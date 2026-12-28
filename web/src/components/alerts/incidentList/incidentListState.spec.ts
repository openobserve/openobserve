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
  CLEARED_FILTERS,
  changeListState,
  defaultListState,
  hasFilters,
  hasListParams,
  legacyListState,
  listRequest,
  listSignature,
  listStateToQuery,
  parseLabels,
  parseListQuery,
  parseSortKey,
  recurringRequest,
  sortChoices,
  sortKey,
  sortLabelKey,
  withListQuery,
} from "./incidentListState";

const page = { page: 3, pageSize: 20 };

describe("the list's URL", () => {
  it("reads every param another page can link with", () => {
    const state = parseListQuery({
      status: "resolved",
      severity: "P1,P3",
      ai: "root_cause,not_run",
      owner: "none",
      labels: '{"k8s_cluster":["prod","dev"]}',
      q: " oom ",
      sort: "resolved",
      order: "asc",
    });

    expect(state).toEqual({
      alert: null,
      resolvedSince: null,
      view: "resolved",
      severity: ["P1", "P3"],
      ai: ["root_cause", "not_run"],
      owner: "none",
      labels: { k8s_cluster: ["prod", "dev"] },
      q: "oom",
      sort: { field: "resolved", order: "asc" },
    });
  });

  it("ignores values it does not know instead of guessing", () => {
    expect(
      parseListQuery({
        status: "closed",
        view: "grid",
        severity: "P9,p1",
        ai: "maybe",
        labels: "{broken",
        sort: "constructor",
        order: "up",
      }),
    ).toEqual(defaultListState());
  });

  it.each(["active", "open", "acknowledged", "resolved", "all"] as const)(
    "keeps ?status=%s",
    (status) => {
      expect(parseListQuery({ status }).view).toBe(status);
    },
  );

  it("round-trips a filtered state and leaves defaults out", () => {
    const state = changeListState(defaultListState(), {
      view: "recurring",
      severity: ["P2"],
      owner: "a@x.io",
      labels: { app: ["api"] },
      q: "cpu",
    });

    expect(listStateToQuery(defaultListState())).toEqual({});
    expect(listStateToQuery(state)).toEqual({
      view: "recurring",
      severity: "P2",
      owner: "a@x.io",
      labels: '{"app":["api"]}',
      q: "cpu",
    });
    expect(parseListQuery(listStateToQuery(state))).toEqual(state);
  });

  it("replaces older filters and keeps the params of other pages", () => {
    const state = changeListState(defaultListState(), { view: "open" });

    expect(withListQuery({ org_identifier: "o", severity: "P1", q: "old" }, state)).toEqual({
      org_identifier: "o",
      status: "open",
    });
    expect(hasListParams({ org_identifier: "o" })).toBe(false);
    expect(hasListParams({ org_identifier: "o", q: "x" })).toBe(true);
  });

  it("reads a single label value and drops values that are not text", () => {
    expect(parseLabels('{"a":"one","b":[1,"two","two"],"c":[]}')).toEqual({
      a: ["one"],
      b: ["two"],
    });
    expect(parseLabels('["a"]')).toEqual({});
    expect(parseLabels("null")).toEqual({});
  });

  it("gives equal states one signature", () => {
    const state = changeListState(defaultListState(), { q: "x " });
    expect(listSignature(state)).toBe(listSignature({ ...state, q: "x" }));
  });
});

describe("sorting", () => {
  it("drops a sort the new view cannot show", () => {
    const resolved = changeListState(defaultListState(), {
      view: "resolved",
      sort: { field: "resolved", order: "desc" },
    });

    expect(resolved.sort.field).toBe("resolved");
    expect(changeListState(resolved, { view: "open" }).sort).toEqual({
      field: "severity",
      order: "asc",
    });
  });

  it("lists a direction a column header chose, so the menu always names the current sort", () => {
    const flipped = { field: "last_alert", order: "asc" } as const;

    expect(sortChoices("active", { field: "severity", order: "asc" }).map(sortKey)).toEqual([
      "severity:asc",
      "last_alert:desc",
      "opened:asc",
      "firings:desc",
    ]);
    expect(sortChoices("active", flipped).map(sortKey)).toContain("last_alert:asc");
  });

  it("starts Recurring on most incidents, and keeps that order to Recurring", () => {
    const recurring = changeListState(defaultListState(), { view: "recurring" });
    expect(sortKey(recurring.sort)).toBe("incidents:desc");
    expect(sortChoices("recurring", recurring.sort).map(sortKey)).toEqual([
      "incidents:desc",
      "severity:asc",
      "last_alert:desc",
    ]);
    expect(changeListState(recurring, { view: "active" }).sort).toEqual({
      field: "severity",
      order: "asc",
    });
    expect(parseListQuery({ view: "recurring", sort: "incidents", order: "asc" }).sort).toEqual(
      recurring.sort,
    );
    expect(parseListQuery({ sort: "incidents" }).sort.field).toBe("severity");
  });

  it("keeps an order chosen for Recurring in the link", () => {
    const bySeverity = changeListState(defaultListState(), {
      view: "recurring",
      sort: { field: "severity", order: "asc" },
    });
    const query = listStateToQuery(bySeverity);
    expect(query).toEqual({ view: "recurring", sort: "severity", order: "asc" });
    expect(parseListQuery(query)).toEqual(bySeverity);
  });

  it.each(["active", "open", "resolved", "all"] as const)(
    "offers most firings first in %s, with a name for both directions",
    (view) => {
      const firings = { field: "firings", order: "desc" } as const;
      expect(sortChoices(view, firings)).toContainEqual(firings);
      expect(sortLabelKey(firings, view)).toBe("alerts.incidents.v8.list.sort.mostFirings");
      expect(parseListQuery({ status: view, sort: "firings" }).sort).toEqual(firings);
    },
  );

  it("does not call a resolved incident open", () => {
    const oldest = { field: "opened", order: "asc" } as const;
    expect(sortLabelKey(oldest, "open")).toBe("alerts.incidents.v8.list.sort.openLongest");
    expect(sortLabelKey(oldest, "all")).toBe("alerts.incidents.v8.list.sort.oldest");
  });

  it("parses only its own keys", () => {
    expect(parseSortKey("opened:asc")).toEqual({ field: "opened", order: "asc" });
    expect(parseSortKey("title:asc")).toBeNull();
    expect(parseSortKey("opened")).toBeNull();
  });
});

describe("requests", () => {
  const filtered = changeListState(defaultListState(), {
    severity: ["P1"],
    ai: ["failed"],
    owner: "me",
    labels: { app: ["api"] },
    q: "cpu",
  });

  it("sends every filter, the sort and the page window", () => {
    expect(listRequest(filtered, page)).toEqual({
      status: ["open", "acknowledged"],
      severity: ["P1"],
      ai: ["failed"],
      owner: "me",
      labels: { app: ["api"] },
      q: "cpu",
      sort: "severity",
      order: "asc",
      limit: 20,
      offset: 40,
    });
  });

  it("asks for acknowledged incidents only, on an older server too", () => {
    const acknowledged = parseListQuery({ status: "acknowledged" });
    expect(listRequest(acknowledged, page).status).toEqual(["acknowledged"]);
    expect(listRequest(legacyListState(acknowledged), page, true).status).toEqual(["acknowledged"]);
  });

  it("asks an older server only for what it understands", () => {
    const open = legacyListState({ ...filtered, view: "open" });

    expect(listRequest(open, page, true)).toEqual({ status: ["open"], limit: 20, offset: 40 });
    expect(listRequest(legacyListState(filtered), page, true)).toEqual({ limit: 20, offset: 40 });
    expect(legacyListState({ ...filtered, view: "recurring" }).view).toBe("all");
    expect(hasFilters(open)).toBe(false);
  });

  it("asks for recurring incidents of 30 days without a sort", () => {
    expect(recurringRequest(filtered, page)).toEqual({
      severity: ["P1"],
      ai: ["failed"],
      owner: "me",
      labels: { app: ["api"] },
      q: "cpu",
      days: 30,
      limit: 20,
      offset: 40,
    });
  });

  it("sends the order picked in Recurring, and none for its own", () => {
    const recurring = changeListState(filtered, { view: "recurring" });
    expect(recurringRequest(recurring, page)).not.toHaveProperty("sort");
    const latest = changeListState(recurring, { sort: { field: "last_alert", order: "desc" } });
    expect(recurringRequest(latest, page)).toMatchObject({ sort: "last_alert", order: "desc" });
  });

  it("clears the filters and keeps the search text", () => {
    const cleared = changeListState(filtered, CLEARED_FILTERS);
    expect(hasFilters(filtered)).toBe(true);
    expect(hasFilters(cleared)).toBe(false);
    expect(cleared.q).toBe("cpu");
  });
});
