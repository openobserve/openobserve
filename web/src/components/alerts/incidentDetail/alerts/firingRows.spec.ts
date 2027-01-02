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
import type { IncidentAlert, IncidentAlertDefinition } from "@/services/incidents";
import { raw, type TranslateFn } from "@/types/i18n";
import { overviewLanes } from "@/utils/incidents/incidentOverview";
import type { ActivityEntry } from "../activity/activityTypes";
import { firingLanes } from "../overview/firingLanes";
import type { FiringLane } from "../types";
import {
  firingCondition,
  firingDescription,
  firingLogs,
  firingValue,
  safeUrl,
} from "./firingDetails";
import {
  activityLanes,
  alertLanes,
  firingRows,
  firingsWithin,
  ruleOf,
  sortFirings,
  timelineWindow,
} from "./firingRows";

const t = i18n.global.t as unknown as TranslateFn;
const MINUTE = 60_000_000;
const T0 = 1_796_000_000_000_000;
const firing = (id: string, minute: number, over: Partial<IncidentAlert> = {}): IncidentAlert => ({
  incident_id: "i",
  alert_id: id,
  alert_name: `alert_${id}`,
  alert_fired_at: T0 + minute * MINUTE,
  correlation_reason: "alert_id",
  created_at: T0,
  ...over,
});
const triggers = [firing("b", 0), firing("a", 1), firing("a", 5), firing("a", 5)];
const words = { firing: raw("Firing"), count: (count: number) => raw(`${count} firings`) };

describe("firing rows", () => {
  it("lists every firing newest first under unique keys", () => {
    const rows = firingRows(triggers, null);
    expect(rows.map((row) => row.alert_fired_at - T0)).toEqual([5 * MINUTE, 5 * MINUTE, MINUTE, 0]);
    expect(new Set(rows.map((row) => row.key)).size).toBe(4);
    expect(rows[0].markId).toBe(rows[1].markId);
    expect(rows.map((row) => row.series)).toEqual([0, 0, 0, 1]);
  });

  it("gives a finding's bare firing the finding's labels, and no other", () => {
    const labels = { service: "checkout" };
    const [bare, own, alert] = firingRows(
      [
        firing("a", 3, { alert_kind: "autoobserve" }),
        firing("a", 2, { alert_kind: "autoobserve", labels: { pod: "p" } }),
        firing("a", 1),
      ],
      labels,
    ).map((row) => row.trigger.labels);
    expect([bare, own, alert]).toEqual([labels, { pod: "p" }, undefined]);
  });

  it("sorts both ways, with numbers in names in order", () => {
    const rows = firingRows([firing("10", 0), firing("9", 1)], null);
    const names = (order: "asc" | "desc") =>
      sortFirings(rows, { column: "alert_name", order }).map((row) => row.alert_name);
    expect(names("asc")).toEqual(["alert_9", "alert_10"]);
    expect(names("desc")).toEqual(["alert_10", "alert_9"]);
    expect(
      sortFirings(rows, { column: "alert_fired_at", order: "asc" }).map((row) => row.alert_name),
    ).toEqual(["alert_10", "alert_9"]);
  });

  it("filters by a range, its two ends included", () => {
    const rows = firingRows(triggers, null);
    expect(firingsWithin(rows, null)).toHaveLength(4);
    expect(firingsWithin(rows, { start: T0, end: T0 + MINUTE })).toHaveLength(2);
  });
});

describe("timeline lanes", () => {
  it("draws one lane per alert, with one mark and one count per evaluation", () => {
    const lanes = alertLanes(firingRows(triggers, null), words);
    expect(lanes.map(({ key, sub, series, marks }) => [key, sub, series, marks.length])).toEqual([
      ["a", "2 firings", 0, 2],
      ["b", "1 firings", 1, 1],
    ]);
  });

  it("ranks alerts as Overview does, so each keeps its colour and count on both tabs", () => {
    // "z" wrote the most rows, but in one evaluation; "b" and "c" tie on two firings each.
    const mixed = [
      ...[0, 0, 0, 0].map((minute) => firing("z", minute)),
      ...[1, 2].map((minute) => firing("c", minute)),
      ...[3, 4].map((minute) => firing("b", minute)),
    ];
    const now = T0 + 9 * MINUTE;
    const overview = firingLanes(t, mixed, overviewLanes(mixed, "UTC", now, true), now);
    const alerts = alertLanes(firingRows(mixed, null), words);
    const looks = (lanes: FiringLane[]) =>
      lanes.map(({ key, series, marks }) => [key, series, marks.length]);

    expect(looks(alerts)).toEqual([
      ["b", 0, 2],
      ["c", 1, 2],
      ["z", 2, 1],
    ]);
    expect(looks(alerts)).toEqual(looks(overview));
  });

  it("adds people and AI lanes only when something is on them", () => {
    const entry = (over: Partial<ActivityEntry>): ActivityEntry => ({
      id: "e",
      at: T0,
      category: "status",
      look: "line",
      tone: "neutral",
      icon: "circle",
      title: raw("Acknowledged"),
      ...over,
    });
    expect(activityLanes(t, [entry({})])).toEqual([]);
    const lanes = activityLanes(t, [
      entry({ actor: "Ana" }),
      entry({ category: "paging", title: raw("Page sent") }),
      entry({ category: "ai", title: raw("AI analysis"), steps: [] }),
    ]);
    expect(lanes.map(({ kind, marks }) => [kind, marks.map((mark) => mark.tip)])).toEqual([
      ["people", ["Acknowledged · Ana", "Page sent"]],
      ["ai", ["AI analysis"]],
    ]);
  });

  it("marks what went wrong and what went well on the people lane", () => {
    const entry = (tone: ActivityEntry["tone"]) =>
      ({ id: tone, at: T0, category: "paging", title: raw("Page"), tone }) as ActivityEntry;
    const [people] = activityLanes(t, [entry("critical"), entry("ok"), entry("info")]);
    expect(people.marks.map((mark) => mark.tone)).toEqual(["bad", "good", undefined]);
  });

  it("spans the incident, and every mark outside it", () => {
    const lanes = alertLanes(firingRows(triggers, null), words);
    const incident = { first_alert_at: T0 + MINUTE };
    expect(timelineWindow(lanes, incident, T0 + 9 * MINUTE)).toEqual({
      start: T0,
      end: T0 + 9 * MINUTE,
    });
    expect(
      timelineWindow(lanes, { ...incident, resolved_at: T0 + 2 * MINUTE }, T0 + 9 * MINUTE).end,
    ).toBe(T0 + 5 * MINUTE);
  });

  it("stays quick with thousands of firings", () => {
    const many = Array.from({ length: 20_000 }, (_, index) => firing(String(index % 7), index));
    const lanes = alertLanes(firingRows(many, null), words);
    expect(lanes).toHaveLength(7);
    expect(lanes.reduce((sum, lane) => sum + lane.marks.length, 0)).toBe(20_000);
  });
});

describe("firing details", () => {
  const rule = (over: Partial<IncidentAlertDefinition> = {}): IncidentAlertDefinition => ({
    id: "a",
    name: "renamed",
    stream_name: "app",
    stream_type: "logs",
    trigger_condition: { operator: ">", threshold: 10, period: 5 },
    query_condition: { type: "custom" },
    ...over,
  });

  it("finds the rule by id, never by name", () => {
    expect(ruleOf([rule()], firing("a", 0))?.name).toBe("renamed");
    expect(ruleOf([rule({ id: "z", name: "alert_a" })], firing("a", 0))).toBeNull();
  });

  it("shows a value only when one was recorded", () => {
    expect(firingValue(t, firing("a", 0), rule(), "en-US")).toBeNull();
    expect(firingValue(t, firing("a", 0, { actual_value: 0 }), null, "en-US")).toBe("0");
    expect(firingValue(t, firing("a", 0, { actual_value: 1200 }), rule(), "en-US")).toBe(
      "1,200 rows",
    );
  });

  it("words the condition, and stays silent without a rule", () => {
    expect(firingCondition(t, rule(), "en-US")).toBe("Needs > 10 over 5 min");
    expect(firingCondition(t, null, "en-US")).toBeNull();
    const said = (annotations: Record<string, string>) =>
      firingDescription({ annotations } as unknown as Parameters<typeof firingDescription>[0]);
    expect(said({ description: "p99 > 2s", summary: "Slow" })).toBe("p99 > 2s");
    expect(said({ summary: "Slow" })).toBe("Slow");
    expect(said({})).toBeNull();
    expect(firingCondition(t, rule({ alert_type: "composite" }), "en-US")).toBeNull();
  });

  it("opens the logs around the firing, never past now", () => {
    const at = T0;
    const logs = firingLogs("default", firing("a", 0), rule(), at + 5 * MINUTE);
    expect(logs).toMatchObject({ from: at - 15 * MINUTE, to: at + 5 * MINUTE });
    expect(logs?.route.query).toMatchObject({ stream: "app", from: String(at - 15 * MINUTE) });
    expect(firingLogs("default", firing("a", 0), rule({ stream_type: "metrics" }), at)).toBeNull();
    expect(firingLogs("default", firing("a", 0), null, at)).toBeNull();
  });

  it("filters the logs by the labels of a filter-built alert only", () => {
    const labelled = firing("a", 0, { labels: { pod: "p1" } });
    const query = (type: string) =>
      firingLogs("default", labelled, rule({ query_condition: { type } }), T0)?.route.query.query;
    expect(atob(query("custom") ?? "")).toContain("p1");
    expect(query("sql")).toBe("");
  });

  it("opens only web links", () => {
    expect(safeUrl("https://am.example/x")).toBe("https://am.example/x");
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl("nonsense")).toBeNull();
    expect(safeUrl(null)).toBeNull();
  });
});
