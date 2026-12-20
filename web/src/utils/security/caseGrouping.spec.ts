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
  analysisSource,
  caseLinksOf,
  caseOptionsOf,
  collapseRuns,
  decisionsFirst,
  DEFAULT_SPAN_MINUTES,
  entitySummary,
  MAX_LISTED_ENTITIES,
  isQuiet,
  openedFromCase,
  previewSize,
  spanField,
  spanMinutes,
} from "./caseGrouping";
import { toTimeline, type CaseEntityKind } from "./cases";

const HOUR_MS = 3_600_000;
const NOW = Date.UTC(2026, 11, 1, 12);
const us = (ms: number) => ms * 1000;

describe("decisionsFirst", () => {
  it("puts the entities waiting for a decision first, each group in its order", () => {
    const entities = ["a", "b", "c", "d", "e", "f", "g"].map((value) => ({ value }));
    const shown = decisionsFirst(entities, new Set(["g", "c"])).map((e) => e.value);
    expect(shown).toEqual(["c", "g", "a", "b", "d", "e", "f"]);
  });

  it.each([
    ["two waiting of seven", 2, 7, 5],
    ["seven waiting of nine", 7, 9, 7],
    ["one leftover is named", 0, 6, 6],
    ["fewer than the preview", 0, 3, 3],
  ])("names every entity waiting for a decision: %s", (_name, waiting, total, size) => {
    const entities = Array.from({ length: total }, (_, i) => ({ value: `v${i}` }));
    const marked = new Set(entities.slice(0, waiting).map((e) => e.value));
    expect(previewSize(entities, marked, 5)).toBe(size);
  });
});

describe("isQuiet", () => {
  it.each([
    ["open, 25 h since the last alert", "open", 25, true],
    ["investigating, exactly the quiet period", "acknowledged", 24, true],
    ["open, an alert 2 h ago", "open", 2, false],
    ["closed, long quiet: a closed case reads its time", "resolved", 300, false],
  ])("%s", (_name, status, hoursAgo, quiet) => {
    expect(isQuiet({ status, last_alert_at: us(NOW - hoursAgo * HOUR_MS) }, NOW, 24)).toBe(quiet);
  });

  it("never reads a case with no alert time as quiet", () => {
    expect(isQuiet({ status: "open", last_alert_at: 0 }, NOW, 24)).toBe(false);
  });
});

describe("entitySummary", () => {
  const ips = (...values: string[]) =>
    values.map((value) => ({ kind: "ip" as CaseEntityKind, value }));

  const atCap = ips(...Array.from({ length: MAX_LISTED_ENTITIES }, (_, i) => `10.0.0.${i}`));

  it.each([
    ["none", [], "", 0, null, [], false],
    ["one", ips("1.1.1.1"), "", 1, "ip", ["1.1.1.1"], false],
    [
      "many, first two named",
      ips("1.1.1.1", "2.2.2.2", "3.3.3.3"),
      "",
      3,
      "ip",
      ["1.1.1.1", "2.2.2.2"],
      false,
    ],
    [
      "a searched one comes first",
      ips("1.1.1.1", "2.2.2.2", "3.3.3.3"),
      "3.3",
      3,
      "ip",
      ["3.3.3.3", "1.1.1.1"],
      false,
    ],
    [
      "mixed kinds share no noun",
      [...ips("1.1.1.1"), { kind: "user" as CaseEntityKind, value: "bob" }],
      "",
      2,
      null,
      ["1.1.1.1", "bob"],
      false,
    ],
    [
      "a list at the server's cap may hold more",
      atCap,
      "",
      MAX_LISTED_ENTITIES,
      "ip",
      ["10.0.0.0", "10.0.0.1"],
      true,
    ],
  ])("%s", (_name, entities, searched, count, kind, shown, capped) => {
    const summary = entitySummary(entities, searched);
    expect(summary.count).toBe(count);
    expect(summary.kind).toBe(kind);
    expect(summary.shown.map((e) => e.value)).toEqual(shown);
    expect(summary.capped).toBe(capped);
  });

  it("marks only the searched entity", () => {
    const shown = entitySummary(ips("1.1.1.1", "3.3.3.3"), "3.3.3.3").shown;
    expect(shown.map((e) => e.match)).toEqual([true, false]);
  });
});

describe("openedFromCase", () => {
  const escalated = (announced?: string[]) => ({
    timestamp: 1,
    type: "EscalatedFrom",
    data: { case_id: "case-1", ...(announced ? { announced } : {}) },
  });
  it.each([
    ["the escalation opened the incident", [escalated([])], "case-1"],
    ["the case was linked into an existing incident", [escalated()], null],
    ["no escalation", [{ timestamp: 1, type: "Comment", data: {} }], null],
    ["events not loaded", null, null],
  ])("%s", (_name, events, expected) => {
    expect(openedFromCase(events)).toBe(expected);
  });
});

describe("analysisSource", () => {
  const opened = [{ timestamp: 1, type: "EscalatedFrom", data: { case_id: "c1", announced: [] } }];
  it.each([
    ["opened by a case", opened, false, true, { caseId: "c1" }],
    ["linked, its events name no opening case", [], false, true, "own"],
    ["linked, events still loading", undefined, false, true, "loading"],
    ["linked, events failed: never its own analysis", undefined, true, true, "failed"],
    ["never linked, events failed", undefined, true, false, "own"],
  ])("%s", (_name, events, failed, linked, expected) => {
    expect(analysisSource(events, failed, linked)).toEqual(expected);
  });
});

describe("caseLinksOf", () => {
  it("reads every link, the latest single link winning and every split-out case kept, newest first", () => {
    expect(
      caseLinksOf([
        { timestamp: 3, type: "ContinuedAs", data: { incident_id: "new" } },
        { timestamp: 1, type: "ContinuationOf", data: { incident_id: "old" } },
        { timestamp: 2, type: "ContinuedAs", data: { incident_id: "older" } },
        { timestamp: 4, type: "RecurrenceOf", data: { incident_id: "closed" } },
        { timestamp: 5, type: "Comment", data: { comment: "x" } },
        { timestamp: 6, type: "PromotedFrom", data: { incident_id: "detection" } },
        { timestamp: 8, type: "PromotedTo", data: { incident_id: "ip-2" } },
        { timestamp: 7, type: "PromotedTo", data: { incident_id: "ip-1" } },
        {
          timestamp: 9,
          type: "PromotedTo",
          data: { incident_id: "ip-1", entity: { kind: "ip", value: "203.0.113.4" } },
        },
      ]),
    ).toEqual({
      continues: "old",
      continuedIn: "new",
      recurrenceOf: "closed",
      recurredAs: null,
      promotedFrom: "detection",
      promotedTo: [
        { id: "ip-1", entity: "203.0.113.4" },
        { id: "ip-2", entity: null },
      ],
    });
  });
});

describe("collapseRuns", () => {
  const at = (minutes: number) => us(NOW + minutes * 60_000);
  const alert = (minutes: number, count = 1) => ({
    timestamp: at(minutes),
    type: "Alert",
    data: { alert_name: "Scan", count },
  });
  const digest = (minutes: number) => ({
    timestamp: at(minutes),
    type: "EntitiesDigest",
    data: { entities: [{ kind: "ip", value: "1.1.1.1" }] },
  });

  it("folds alerts and digests under an hour apart into one line counting both", () => {
    const lines = collapseRuns(toTimeline([alert(0, 2), digest(30), alert(80, 3)]));
    expect(lines.map((e) => [e.key, e.params.n, e.params.digests])).toEqual([
      ["alertRunDigests", 5, 1],
    ]);
  });

  it("splits a run at an hour's gap and at a status change, and leaves a lone alert as it is", () => {
    const lines = collapseRuns(
      toTimeline([
        alert(0),
        alert(10),
        { timestamp: at(20), type: "Acknowledged", data: { user_id: "u" } },
        alert(30),
        alert(200),
      ]),
    );
    expect(lines.map((e) => e.key)).toEqual(["alert", "alert", "acknowledged", "alertRun"]);
  });
});

describe("caseOptionsOf", () => {
  it.each([
    [
      "nothing stored",
      {},
      { grouping: null, reopen: false, span_minutes: null, notify_new_entities: null },
    ],
    [
      "every option stored",
      {
        siem_case_grouping: "Detection",
        siem_case_reopen: "true",
        siem_case_span_minutes: "1440",
        siem_notify_new_entities: "off",
      },
      { grouping: "detection", reopen: true, span_minutes: 1440, notify_new_entities: "off" },
    ],
    [
      "hand-edited values out of range or unknown",
      {
        siem_case_grouping: "fields",
        siem_case_span_minutes: "5",
        siem_notify_new_entities: "daily",
      },
      { grouping: null, reopen: false, span_minutes: 60, notify_new_entities: null },
    ],
  ])("%s", (_name, attributes, options) => {
    expect(caseOptionsOf(attributes)).toEqual(options);
  });
});

describe("span", () => {
  it.each([
    [null, 7, "days"],
    [1440 * 30, 30, "days"],
    [90, 90, "minutes"],
    [60 * 36, 36, "hours"],
  ] as const)("%s minutes reads as %s %s and saves back unchanged", (minutes, value, unit) => {
    expect(spanField(minutes)).toEqual({ value, unit });
    expect(spanMinutes(value, unit)).toBe(minutes ?? DEFAULT_SPAN_MINUTES);
  });
});
