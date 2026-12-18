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

import { ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import type { AdvisorSummary } from "@/services/telemetry_advisor";

vi.mock("@/composables/useListViewState", () => ({ useListViewState: () => ({}) }));
import { runNotices } from "./advisorStatus";
import {
  dailySeries,
  formatShare,
  groupSql,
  groupTotal,
  keepTop,
  mergeChange,
  rowsSql,
  toGroups,
} from "./advisorFormat";
import { configureRedaction, patternNameFor, type OrgPattern } from "./advisorRedaction";
import {
  listTabBefore,
  openBreakdown,
  patternWhere,
  streamSettingsLocation,
  subTabFor,
  subTabsOf,
  valueWhere,
} from "./advisorRoute";
import { rotationDays } from "./advisorAnalyse";
import { changedSettings } from "./AdvisorSettings.schema";
import { useAdvisorSort } from "./useAdvisorSort";

const DAY = 86_400_000_000;

const summary = (over: Partial<AdvisorSummary> = {}): AdvisorSummary => ({
  last_run: {
    finished_at: 1,
    run_id: "r",
    region: "us-west",
    streams_total: 10,
    streams_failed: 0,
    duration_ms: 1,
  },
  window_days: 30,
  history_from: 0,
  history_to: 30 * DAY,
  open_by_kind: {},
  streams_sampled: {},
  ...over,
});

describe("runNotices", () => {
  it("says nothing about a clean run with full history outside a super cluster", () => {
    expect(runNotices(summary(), false)).toEqual([]);
  });

  it("never shows a run with an error as clean, and says nothing of sampling or history", () => {
    const run = {
      ...summary().last_run!,
      error: "inventory: 2 of 10 streams failed",
      draw_left: 3,
    };
    const ids = runNotices(summary({ last_run: run, history_to: 8 * DAY }), true).map((n) => n.id);
    expect(ids).toEqual(["region", "failed"]);
  });

  it("reports a missing run before any result", () => {
    expect(runNotices(summary({ last_run: null }), false)).toEqual([
      { id: "noRun", variant: "info" },
    ]);
  });
});

describe("live search groups", () => {
  it("reads a null value and the error counts, then keeps the largest and sums the rest", () => {
    const groups = toGroups([
      { zo_sql_key: "api", zo_sql_num: 5, zo_sql_errors: 1 },
      { zo_sql_key: null, zo_sql_num: 2 },
      { zo_sql_key: "db", zo_sql_num: 3, zo_sql_errors: 2 },
    ]);
    expect(groups[1]).toEqual({ key: null, count: 2, errors: 0, other: false });
    const top = keepTop(groups, 1);
    expect(top).toEqual([
      { key: "api", count: 5, errors: 1, other: false },
      { key: null, count: 5, errors: 2, other: true },
    ]);
    expect(groupTotal(top)).toBe(10);
    expect(keepTop(groups, 5)).toHaveLength(3);
  });

  it("quotes the stream and field and counts error spans only when asked", () => {
    expect(groupSql('a"b', "level", false)).toBe(
      'SELECT "level" AS zo_sql_key, COUNT(*) AS zo_sql_num FROM "a""b" GROUP BY zo_sql_key ORDER BY zo_sql_num DESC LIMIT 10000',
    );
    expect(groupSql("t", "service_name", true)).toContain(
      "SUM(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) AS zo_sql_errors",
    );
  });
});

describe("format", () => {
  it("fills days without queries with zeros, oldest first", () => {
    const now = 10 * (DAY / 1000) + 5;
    expect(dailySeries([{ day: 9 * DAY, queries: 4 }], 3, now).map((d) => d.queries)).toEqual([
      0, 4, 0,
    ]);
  });

  it("shows a tiny share as a floor and an unknown one as a dash", () => {
    expect(formatShare(0.0001)).toBe("<0.1%");
    expect(formatShare(0.125)).toBe("13%");
    expect(formatShare(0.05)).toBe("5.0%");
    expect(formatShare(null)).toBe("—");
  });
});

describe("label merge", () => {
  it("shows the change in series as a whole signed percentage", () => {
    expect(mergeChange(64, 32)).toBe("−50%");
    expect(mergeChange(64, 64)).toBe("0%");
    expect(mergeChange(3, 1)).toBe("−67%");
    expect(mergeChange(0, 0)).toBe("—");
  });
});

describe("routes and links", () => {
  it("names the list tab the previous address shows, or the fallback for any other page", () => {
    expect(listTabBefore("/advisor?org_identifier=o&tab=applied", "logs")).toBe("applied");
    expect(listTabBefore("/advisor?org_identifier=o", "logs")).toBe("overview");
    expect(listTabBefore("/advisor?tab=logs&stream=app", "metrics")).toBe("metrics");
    expect(listTabBefore("/logs?tab=applied", "traces")).toBe("traces");
    expect(listTabBefore(null, "logs")).toBe("logs");
  });

  it("opens a stream's settings on Configuration only when asked, for Shorten retention", () => {
    expect(streamSettingsLocation("o", "logs", "app", "configuration")).toEqual({
      name: "logstreams",
      query: { org_identifier: "o", dialog: "app", dialog_tab: "configuration" },
    });
    expect(streamSettingsLocation("o", "logs", "app")).toEqual({
      name: "logstreams",
      query: { org_identifier: "o", dialog: "app" },
    });
  });

  it("shows an unused log stream its usage and sensitive tabs, and fields when it has too many", () => {
    expect(subTabsOf("logs", true)).toEqual(["usage", "sensitive"]);
    expect(subTabsOf("logs", true, true)).toEqual(["usage", "fields", "sensitive"]);
    expect(subTabsOf("logs", false)).toEqual([
      "usage",
      "fields",
      "values",
      "patterns",
      "index",
      "sensitive",
    ]);
    expect(subTabsOf("metrics", false)).toEqual(["usage", "labels"]);
    expect(subTabsOf("traces", false)).toEqual(["usage", "services"]);
  });

  it("lands each judgment on the tab that holds its evidence", () => {
    expect(subTabFor("unused_field", "logs")).toBe("fields");
    expect(subTabFor("index_add", "logs")).toBe("index");
    expect(subTabFor("index_remove", "logs")).toBe("index");
    expect(subTabFor("index_add_full_text", "logs")).toBe("index");
    expect(subTabFor("query_use_str_match", "logs")).toBe("index");
    expect(subTabFor("query_use_match_all", "logs")).toBe("index");
    expect(subTabFor("sensitive_field", "logs")).toBe("sensitive");
    expect(subTabFor("unused_stream", "metrics")).toBe("usage");
  });

  it("quotes fields and values in the Logs filters", () => {
    expect(valueWhere('a"b', "it's")).toBe(`"a""b" = 'it''s'`);
    expect(valueWhere("level", null)).toBe(`"level" IS NULL`);
    expect(patternWhere("card", "\\d{4}'x")).toBe(`re_match("card", '\\d{4}''x')`);
  });

  it("waits one day at least, and longer as the streams grow", () => {
    expect(rotationDays(5)).toBe(1);
    expect(rotationDays(258)).toBe(12);
    expect(rotationDays(1000)).toBe(49);
  });
});

describe("configureRedaction", () => {
  const card: OrgPattern = { id: "p1", name: "Visa", pattern: "4[0-9]{15}" };
  const request = {
    stream: "app",
    field: "card",
    patternName: "Visa",
    patternId: "",
    patternRegex: "4[0-9]{15}",
    policy: "Redact" as const,
    applyAt: "AtSearch" as const,
  };

  it("creates a pattern the org does not have, then binds it to the field", async () => {
    let patterns: OrgPattern[] = [];
    const api = {
      listPatterns: vi.fn(async () => patterns),
      createPattern: vi.fn(async () => {
        patterns = [card];
      }),
      addAssociation: vi.fn(async () => {}),
    };
    await configureRedaction(request, api);
    expect(api.createPattern).toHaveBeenCalledWith("Visa", "4[0-9]{15}");
    expect(api.addAssociation).toHaveBeenCalledWith(
      "app",
      expect.objectContaining({
        field: "card",
        pattern_id: "p1",
        policy: "Redact",
        apply_at: "AtSearch",
      }),
    );
  });

  it("reuses the org's pattern with the same regex and creates nothing", async () => {
    const api = {
      listPatterns: vi.fn(async () => [{ ...card, name: "Cards" }]),
      createPattern: vi.fn(async () => {}),
      addAssociation: vi.fn(async () => {}),
    };
    await configureRedaction(request, api);
    expect(api.createPattern).not.toHaveBeenCalled();
    expect(api.addAssociation).toHaveBeenCalledWith(
      "app",
      expect.objectContaining({ pattern_name: "Cards" }),
    );
  });

  it("binds an org pattern by its id without listing", async () => {
    const api = {
      listPatterns: vi.fn(async () => []),
      createPattern: vi.fn(async () => {}),
      addAssociation: vi.fn(async () => {}),
    };
    await configureRedaction({ ...request, patternId: "p9" }, api);
    expect(api.listPatterns).not.toHaveBeenCalled();
    expect(api.addAssociation).toHaveBeenCalledWith(
      "app",
      expect.objectContaining({ pattern_id: "p9" }),
    );
  });

  it("never reuses a name the org gave another regex, and drops colons", () => {
    expect(patternNameFor("a:b", "x", [{ id: "1", name: "a-b", pattern: "y" }])).toBe("a-b 2");
    expect(patternNameFor("a", "x", [{ id: "1", name: "a", pattern: "x" }])).toBe("a");
  });
});

describe("changedSettings", () => {
  it("sends only what changed, as numbers", () => {
    const base = { enabled: true, frequency_minutes: 1440, window_days: 30 };
    expect(changedSettings(base, { ...base })).toEqual({});
    expect(changedSettings(base, { ...base, window_days: "60" as unknown as number })).toEqual({
      window_days: 60,
    });
  });
});

describe("useAdvisorSort", () => {
  it("starts from the given sort and goes back to page 1 on a header click", () => {
    const page = ref(3);
    const { sortBy, sortOrder, onSortChange } = useAdvisorSort(page, "volume", "desc");
    expect([sortBy.value, sortOrder.value]).toEqual(["volume", "desc"]);
    onSortChange({ column: "name", order: "asc" });
    expect([sortBy.value, sortOrder.value, page.value]).toEqual(["name", "asc", 1]);
  });
});

describe("openBreakdown", () => {
  it("lists kinds most first, each with the tab that shows it", () => {
    expect(openBreakdown({ sensitive_field: 2, unused_field: 8, index_add: 1 }, "logs")).toEqual([
      { kind: "unused_field", count: 8, sub: "fields" },
      { kind: "sensitive_field", count: 2, sub: "sensitive" },
      { kind: "index_add", count: 1, sub: "index" },
    ]);
  });
});

describe("rowsSql", () => {
  it("reads the rows a rule drops and the rows it keeps, newest first", () => {
    const columns = ["message", "_timestamp", 'we"ird'];
    expect(rowsSql("app", columns, "a = 1", false, "_timestamp")).toBe(
      'SELECT "_timestamp", "message", "we""ird" FROM "app" WHERE (a = 1) ORDER BY "_timestamp" DESC',
    );
    expect(rowsSql("app", [], "a = 1", true, "_timestamp")).toBe(
      'SELECT "_timestamp" FROM "app" WHERE (a = 1) IS NOT TRUE ORDER BY "_timestamp" DESC',
    );
  });
});
