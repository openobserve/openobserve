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
import i18n from "@/locales";
import type { IncidentInsights } from "@/services/incidentInsights";
import type { TranslateFn } from "@/types/i18n";
import { alertRows, clusterLabelKey, clusterRows, incidentListRoute } from "./insightLinks";
import { parseListQuery } from "@/components/alerts/incidentList/incidentListState";
import { insightTiles, TILE_LINKS, tileLink } from "./insightTiles";
import {
  aiShares,
  newIncidentsPoints,
  parseRange,
  resolvedShares,
  severityShares,
  shareText,
} from "./insightsModel";
import { newIncidentsOption } from "./newIncidentsChart";

const t = i18n.global.t as unknown as TranslateFn;
const DAY = 86_400_000_000;
const DEC_10 = Date.UTC(2026, 11, 10) * 1000;

const open = (over: Partial<IncidentInsights["open"]> = {}): IncidentInsights["open"] => ({
  total: 13,
  unowned: 5,
  acknowledged: 3,
  by_severity: { P1: 4, P2: 6, P3: 3 },
  by_ai: { root_cause: 8, inconclusive: 2, failed: 1, running: 2, not_run: 0 },
  by_alert: [],
  by_cluster: [],
  longest: [],
  ...over,
});

const byKey = <T extends { key: string }>(items: T[]) =>
  Object.fromEntries(items.map((item) => [item.key, item]));

describe("links into the incident list", () => {
  it("sends only the filters of the link, and always the status", () => {
    expect(
      incidentListRoute("acme", { status: "active", severity: undefined, labels: { env: ["a"] } }),
    ).toEqual({
      name: "incidentList",
      query: { org_identifier: "acme", status: "active", labels: '{"env":["a"]}' },
    });
  });

  it("finds the label that most open incidents name the cluster by", () => {
    const labels = [
      { key: "k8s-cluster", value: "prod", count: 5 },
      { key: "cluster", value: "prod", count: 2 },
      { key: "namespace", value: "prod", count: 90 },
      { key: "cluster", value: "dev", count: 70 },
    ];
    expect(clusterLabelKey(labels, "prod")).toBe("k8s-cluster");
    expect(clusterLabelKey(labels, "stage")).toBeNull();
    expect(clusterLabelKey(undefined, "prod")).toBeNull();
  });

  it("links an alert by its name and leaves one without a name unlinked", () => {
    const [named, unnamed] = alertRows(
      t,
      "acme",
      open({
        by_alert: [
          { alert_id: "a", alert_name: "Disk full", count: 3 },
          { alert_id: "b", alert_name: null as unknown as string, count: 1 },
        ],
      }),
    );

    // By id, as the count is; a search by name also finds incidents the alert only joined.
    expect(named.to).toMatchObject({
      query: { status: "active", alert: "a", alert_name: "Disk full" },
    });
    expect(unnamed).toMatchObject({
      name: "Alert name not recorded",
      to: { query: { alert: "b", alert_name: "Alert name not recorded" } },
    });
  });

  it("links a cluster only when its label is known", () => {
    const counts = open({ by_cluster: [{ cluster: "prod", count: 3 }] });
    const labels = [{ key: "cluster", value: "prod", count: 3 }];

    expect(clusterRows("acme", counts, labels)[0].to).toMatchObject({
      query: { labels: '{"cluster":["prod"]}' },
    });
    expect(clusterRows("acme", counts, undefined)[0].to).toBeUndefined();
    const named = open({ by_cluster: [{ cluster: "prod", count: 3, key: "k8s-cluster" }] });
    expect(clusterRows("acme", named, labels)[0].to).toMatchObject({
      query: { labels: '{"k8s-cluster":["prod"]}' },
    });
  });
});

describe("shares", () => {
  it("keeps every severity, at zero too, with its share of the open incidents", () => {
    const rows = severityShares(t, open());

    expect(rows.map((row) => [row.id, row.count, row.share])).toEqual([
      ["P1", 4, "31%"],
      ["P2", 6, "46%"],
      ["P3", 3, "23%"],
      ["P4", 0, "0%"],
    ]);
    expect(rows[0].link).toEqual({ status: "active", severity: "P1" });
    expect(shareText(0, 0)).toBe("—");
  });

  it("shows an AI outcome beyond the three only when it occurs", () => {
    expect(aiShares(t, open()).map((row) => row.id)).toEqual([
      "root_cause",
      "inconclusive",
      "failed",
      "running",
    ]);
  });

  it("calls what the AI outcomes leave of the total not recorded, without a link", () => {
    const rest = aiShares(t, open({ total: 20 })).at(-1)!;

    expect(rest).toMatchObject({ id: "not_recorded", count: 7, label: "Not recorded" });
    expect(rest.link).toBeUndefined();
  });

  it("shows who resolved incidents, and the unrecorded ones only when there are any", () => {
    const resolved = { total: 10, automatic: 6, by_person: 3, not_recorded: 1 };

    expect(resolvedShares(t, resolved).map((row) => [row.label, row.count])).toEqual([
      ["Automatically", 6],
      ["By a person", 3],
      ["Not recorded", 1],
    ]);
    expect(resolvedShares(t, { ...resolved, total: 9, not_recorded: 0 })).toHaveLength(2);
  });
});

describe("tiles", () => {
  const pages = { hidden: false, loading: false, failed: false };
  const resolved = { total: 40, automatic: 30, by_person: 8, not_recorded: 2 };

  it("shows six numbers, each with what it is part of", () => {
    const tiles = insightTiles(t, {
      open: open(),
      resolved,
      pages: { ...pages, data: { pages: 1530, delivered: 1500, not_recorded: 0 } },
      days: 7,
    });

    expect(tiles.map((tile) => [tile.key, tile.value, tile.sub, tile.selectable])).toEqual([
      ["open", 13, "Open or acknowledged now", true],
      ["no_owner", 5, "8 have an owner", true],
      ["p1", 4, "31% of open", true],
      ["acknowledged", 3, "10 not acknowledged", true],
      ["pages", 1500, "of 1,530 sent in 7 days", false],
      ["resolved", 40, "8 by a person, 2 not recorded", true],
    ]);
    expect(TILE_LINKS.resolved).toEqual({ status: "resolved", sort: "resolved", order: "desc" });
  });

  it("the resolved tile's list starts where its count does", () => {
    const link = tileLink("resolved", DEC_10)!;
    expect(incidentListRoute("acme", link)).toMatchObject({
      query: { status: "resolved", resolved_since: String(DEC_10) },
    });
    expect(tileLink("resolved")).toEqual(TILE_LINKS.resolved);
    expect(tileLink("open", DEC_10)).toEqual(TILE_LINKS.open);
    expect(tileLink("pages", DEC_10)).toBeUndefined();
  });

  it("links every tile to a status the list knows", () => {
    for (const link of Object.values(TILE_LINKS)) {
      expect(parseListQuery({ status: link!.status }).view).toBe(link!.status);
    }
  });

  it("raises a tone only for a problem", () => {
    const calm = byKey(
      insightTiles(t, {
        open: open({ unowned: 0, by_severity: {} }),
        resolved,
        pages: { ...pages, data: { pages: 10, delivered: 8, not_recorded: 2 } },
        days: 7,
      }),
    );
    expect(calm.no_owner.tone).toBe("neutral");
    expect(calm.p1.tone).toBe("neutral");
    // Two pages have no recorded delivery, which is not the same as two missed ones.
    expect(calm.pages.tone).toBe("neutral");
    expect(calm.pages.sub).toBe("of 10 sent in 7 days, 2 not recorded");

    const missed = byKey(
      insightTiles(t, {
        open: open(),
        resolved,
        pages: { ...pages, data: { pages: 10, delivered: 8, not_recorded: 1 } },
        days: 7,
      }),
    );
    expect(missed.pages.tone).toBe("error");
    expect(missed.no_owner.tone).toBe("error");
  });

  it("never shows a number for something it could not read", () => {
    const tiles = (reading: Partial<typeof pages> & { data?: never }) =>
      byKey(insightTiles(t, { pages: { ...pages, ...reading }, days: 30 }));

    expect(tiles({}).open.value).toBe("—");
    expect(tiles({}).resolved).toMatchObject({ label: "Resolved in 30 days", value: "—" });
    expect(tiles({ failed: true }).pages).toMatchObject({
      value: "—",
      sub: "The pages could not be read",
    });
    expect(tiles({ hidden: true }).pages).toBeUndefined();
  });

  it("says when no page was sent instead of showing none delivered", () => {
    const { pages: tile } = byKey(
      insightTiles(t, {
        open: open(),
        pages: { ...pages, data: { pages: 0, delivered: 0, not_recorded: 0 } },
        days: 7,
      }),
    );
    expect(tile).toMatchObject({ value: "—", sub: "No pages sent in 7 days" });
  });
});

describe("new incidents", () => {
  const days = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      day_start: DEC_10 - (count - 1 - i) * DAY,
      count: 1,
    }));

  it("reads the range from the URL, a week by default", () => {
    expect([parseRange("30"), parseRange("90"), parseRange("8"), parseRange(undefined)]).toEqual([
      30, 90, 7, 7,
    ]);
  });

  it("keeps days as they are, and sums 90 of them to weeks that end today", () => {
    expect(newIncidentsPoints(days(30), 30)).toHaveLength(30);

    const weeks = newIncidentsPoints(days(90), 90);
    expect(weeks).toHaveLength(13);
    expect(weeks.at(-1)).toEqual({ start: DEC_10 - 6 * DAY, count: 7 });
    expect(weeks[0].count).toBe(90 - 12 * 7);
    expect(weeks.reduce((sum, week) => sum + week.count, 0)).toBe(90);
  });

  const colors = {
    bar: "#111111",
    text: "#222222",
    label: "#333333",
    line: "#444444",
    tooltipBg: "#555555",
    tooltipBorder: "#666666",
  };
  const option = (count: number, weekly = false) =>
    newIncidentsOption(
      t,
      days(count).map(({ day_start }, i) => ({ start: day_start, count: i })),
      weekly,
      colors,
    );

  it("numbers the columns while there is room, and never a zero", () => {
    const [week] = option(7).series;
    expect(week.label.show).toBe(true);
    expect(week.label.formatter({ value: 3 })).toBe("3");
    expect(week.label.formatter({ value: 0 })).toBe("");
    expect(option(30).series[0].label.show).toBe(false);
  });

  it("names the day or the week in the tooltip", () => {
    expect(option(7).tooltip.formatter([{ dataIndex: 6 }])).toBe("Dec 10<br/>6 new incidents");
    expect(option(2, true).tooltip.formatter([{ dataIndex: 1 }])).toBe(
      "Week from Dec 10<br/>1 new incident",
    );
    expect(option(7).tooltip.formatter([])).toBe("");
  });
});
