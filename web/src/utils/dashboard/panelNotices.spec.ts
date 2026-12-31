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
import { gt } from "@/types/i18n";
import { buildPanelNotices, describeSeriesLimit } from "./panelNotices";

describe("describeSeriesLimit", () => {
  it("states one chart-wide cap for a single query", () => {
    const { body } = describeSeriesLimit({ shown: 100, total: 150, cap: 100 }, undefined, gt);
    expect(String(body)).toBe("Showing 100 of 150 series. A chart draws at most 100 series.");
  });

  it("states the cap per query when several queries each drew up to it", () => {
    const { body } = describeSeriesLimit(
      { shown: 115, total: 165, cap: 100, perQuery: true },
      undefined,
      gt,
    );
    expect(String(body)).toBe("Showing 115 of 165 series. Each query draws at most 100 series.");
  });
});

describe("buildPanelNotices on a box plot from raw values", () => {
  const ids = (input: Parameters<typeof buildPanelNotices>[0]) =>
    buildPanelNotices(input, gt).map((notice) => notice.id);

  it.each([
    [{ boxplotNotice: { rawRows: 10000, resultIndex: 0, capped: true } }, ["boxplot-capped"]],
    [{ boxplotNotice: { rawRows: 10000, resultIndex: 0, capped: false } }, []],
    [{ boxplotNotice: null }, []],
  ])("%j -> %j", (input, expected) => {
    expect(ids(input)).toEqual(expected);
  });

  it("says the statistics use only the first rows and that Builder mode is exact", () => {
    const [notice] = buildPanelNotices(
      { boxplotNotice: { rawRows: 10000, resultIndex: 0, capped: true } },
      gt,
    );
    expect(String(notice.body)).toBe(
      "Statistics use only the first 10,000 rows the query returned. Builder mode gives exact statistics.",
    );
  });
});

describe("buildPanelNotices on a host map with unmapped text", () => {
  it("titles its own notice and counts the cells", () => {
    const notices = buildPanelNotices({ hostmapNotice: { unmappedText: 2 } }, gt);
    expect(notices.map((notice) => notice.id)).toEqual(["unmapped-text"]);
    const [notice] = notices;
    expect(String(notice.title)).toBe("Unmapped text values");
    expect(String(notice.chipLabel)).toBe("2 unmapped values");
    expect(String(notice.body)).toBe(
      "Value field must be numeric or mapped: 2 cells have text with no value mapping.",
    );
  });

  it("shows nothing when every text value is mapped", () => {
    expect(buildPanelNotices({ hostmapNotice: { unmappedText: 0 } }, gt)).toEqual([]);
    expect(buildPanelNotices({ hostmapNotice: null }, gt)).toEqual([]);
  });
});

describe("buildPanelNotices on a heatmap", () => {
  it("titles a cut and duplicate rows as themselves, never as a series limit", () => {
    const notices = buildPanelNotices(
      { heatmapNotice: { limits: ["Showing 1 of 2 rows"], duplicateRows: 2300 }, canEdit: true },
      gt,
    );
    expect(notices.map((notice) => notice.id)).toEqual(["heatmap-limit", "duplicate-rows"]);
    for (const notice of notices) {
      expect(`${notice.title} ${notice.chipLabel}`).not.toContain("Series");
      expect(notice.action).toBeUndefined();
    }
    expect(notices.map((notice) => String(notice.title))).toEqual([
      "Display limit reached",
      "Duplicate rows",
    ]);
    expect(String(notices[0].body)).toBe("Showing 1 of 2 rows");
    expect(String(notices[1].body)).toBe(
      "Duplicate (x, y) rows found: 2,300; each affected cell shows the first row's value",
    );
  });

  it("keeps the series limit beside it when a query also passed the series cap", () => {
    const notices = buildPanelNotices(
      {
        seriesLimit: { shown: 100, total: 200, cap: 100 },
        heatmapNotice: { limits: ["cut"], duplicateRows: 0 },
      },
      gt,
    );
    expect(notices.map((notice) => notice.id)).toEqual(["series-cap", "heatmap-limit"]);
  });
});

describe("buildPanelNotices with a failed query (o2-enterprise#4381)", () => {
  it("leads with an error that carries the server's message", () => {
    const notices = buildPanelNotices(
      { queryFailures: ["invalid promql query"], functionErrors: ["bad vrl"] },
      gt,
    );
    expect(notices.map((notice) => notice.id)).toEqual(["query-failed", "function-error"]);
    const [notice] = notices;
    expect(notice.tone).toBe("error");
    expect(String(notice.chipLabel)).toBe("1 query failed");
    expect(String(notice.body)).toBe("The chart shows only the queries that returned results.");
    expect(notice.details).toEqual(["invalid promql query"]);
    expect(notice.copyText).toBe("invalid promql query");
  });

  it("counts every failed query and shows nothing without one", () => {
    const [notice] = buildPanelNotices({ queryFailures: ["a", "b"] }, gt);
    expect(String(notice.chipLabel)).toBe("2 queries failed");
    expect(buildPanelNotices({ queryFailures: [] }, gt)).toEqual([]);
  });

  it("counts two queries with the same error as two, and lists the error once", () => {
    const [notice] = buildPanelNotices({ queryFailures: ["boom", "boom"] }, gt);
    expect(String(notice.chipLabel)).toBe("2 queries failed");
    expect(notice.details).toEqual(["boom"]);
    expect(notice.copyText).toBe("boom");
  });
});
