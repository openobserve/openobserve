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
import type { Incident, RcaSummary } from "@/services/incidents";
import { rcaSummary } from "@/test/unit/fixtures/rcaThread";
import type { TranslateFn } from "@/types/i18n";
import { incidentTime } from "@/utils/incidents/incidentUnfold";
import { emptyListText } from "./emptyListText";
import { changeListState, defaultListState, type IncidentView } from "./incidentListState";
import {
  aiHeadline,
  incidentTitle,
  lastCauseText,
  noisyAlertOf,
  ownerText,
  reasonText,
  resolvedText,
  seenBefore,
} from "./incidentRowText";
import { labelsFromKeys, labelsToKeys } from "./labelKeys";

const t = i18n.global.t as TranslateFn;
const DAY_MS = 86_400_000;
const now = Date.UTC(2026, 11, 20);
const at = now * 1000;
const people = { me: "me@x.io", nameOf: (email: string) => (email === "p@x.io" ? "Priya" : email) };

describe("seenBefore", () => {
  const repeat = (position: number) => ({
    count: 12,
    position,
    since: (now - 30 * DAY_MS) * 1000,
    last_cause: null,
  });

  it.each([
    [1, "First time on this node in 30 days"],
    [2, "2nd time on this node"],
    [3, "3rd time on this node"],
    [11, "11th time on this node"],
    [21, "21st time on this node"],
  ])("place %i reads %s", (position, text) => {
    expect(seenBefore(t, repeat(position), "node", now)?.text).toBe(text);
  });

  it("explains the count and says nothing when the server did not count", () => {
    expect(seenBefore(t, repeat(3), "other", now)?.tooltip).toBe(
      "The same alert opened 12 incidents on this target in the last 30 days",
    );
    expect(seenBefore(t, null, "node", now)).toBeNull();
    expect(seenBefore(t, undefined, "node", now)).toBeNull();
  });
});

describe("incidentTitle", () => {
  it("falls back to the labels, then to Unknown", () => {
    expect(incidentTitle(t, { title: "Disk full" })).toBe("Disk full");
    expect(incidentTitle(t, { group_values: { a: "1", b: "2" } })).toBe("a=1, b=2");
    expect(incidentTitle(t, {})).toBe("Unknown");
  });
});

describe("ownerText", () => {
  it.each([
    [{ assigned_to: "p@x.io", status: "open" }, "Priya", "Not acknowledged"],
    [{ assigned_to: "p@x.io", status: "acknowledged" }, "Priya", "Acknowledged"],
    [{ assigned_to: "p@x.io", status: "resolved" }, "Priya", undefined],
    [{ status: "open" }, "No owner", undefined],
    [{ status: "acknowledged", acknowledged_by: "me@x.io" }, "No owner", "Acknowledged by you"],
    [{ status: "acknowledged", acknowledged_by: "p@x.io" }, "No owner", "Acknowledged by Priya"],
  ] as const)("%o", (incident, primary, secondary) => {
    const cell = ownerText(t, incident, people);
    expect(cell.primary).toBe(primary);
    expect(cell.secondary).toBe(secondary);
  });
});

describe("how an incident was closed", () => {
  const closed = (fields: Partial<Incident>) => ({ status: "resolved" as const, ...fields });

  it("separates automatic, a person, and not recorded", () => {
    const system = "system@openobserve.ai";

    expect(reasonText(t, closed({ resolved_by: system }))).toMatchObject({
      primary: "Resolved automatically",
      secondary: "No cause recorded",
    });
    expect(
      reasonText(
        t,
        closed({ resolved_by: "p@x.io", resolve_cause: "genuine_defect", resolve_note: "Bad map" }),
      ),
    ).toMatchObject({ primary: "Resolved by a person", secondary: "Genuine defect · Bad map" });
    expect(reasonText(t, closed({ resolved_by: null }))).toMatchObject({
      primary: "Not recorded",
      muted: true,
    });
  });

  it("names who and when, and never guesses either", () => {
    const by = (resolved_by: string | null, resolved_at?: number) =>
      resolvedText(t, { resolved_by, resolved_at }, "UTC", people);

    expect(by("p@x.io", at)).toMatchObject({
      primary: incidentTime("UTC", at),
      secondary: "by Priya",
    });
    expect(by("me@x.io", at).secondary).toBe("by you");
    expect(by("system@openobserve.ai", at).secondary).toBe("Automatically");
    expect(by(null, at).secondary).toBe("Not recorded");
    expect(by(null)).toMatchObject({ primary: "Not recorded", secondary: undefined, muted: true });
  });

  it("shows the last recorded cause of a recurring incident", () => {
    const last = {
      incident_id: "i",
      cause: "capacity_or_load" as const,
      note: null,
      by: "p@x.io",
      at,
    };

    expect(lastCauseText(t, last, "UTC", people)).toEqual({
      primary: "Capacity or load",
      secondary: `Priya · ${incidentTime("UTC", at)}`,
    });
    expect(lastCauseText(t, null, "UTC", people)).toEqual({
      primary: "No cause recorded",
      muted: true,
    });
  });
});

describe("noisyAlertOf", () => {
  const noise = { alertId: "b", alertName: "B", patterns: [] };
  const incident = {
    alert_groups: [
      { alert_id: "a", alert_name: "A", count: 1 },
      { alert_id: "b", alert_name: "B", count: 1 },
    ],
  };

  it("finds a noisy alert of the incident, or judges only the opening alert", () => {
    const noisy = new Map([["b", noise]]);
    expect(noisyAlertOf(incident, noisy)).toBe(noise);
    expect(noisyAlertOf(incident, noisy, "a")).toBeNull();
    expect(noisyAlertOf({}, noisy)).toBeNull();
  });
});

describe("aiHeadline", () => {
  const run = (over: Partial<RcaSummary>, summary: Partial<RcaSummary["summary"]>) =>
    rcaSummary({ outcome: "root_cause_identified", confidence: "medium", ...over, summary });

  it("shows the cause of a finished run", () => {
    expect(aiHeadline(run({ state: "completed" }, { headline: "Bad image" }))).toEqual({
      text: "Bad image",
      band: "medium",
    });
  });

  it("keeps the earlier cause when a re-run failed, but not while one is live", () => {
    const previous = {
      run_id: "r0",
      outcome: "root_cause_identified" as const,
      confidence: "high" as const,
      ended_at: 0,
      headline: "Old cause",
    };
    expect(aiHeadline(run({ state: "failed" }, { previous }))).toEqual({
      text: "Old cause",
      band: "high",
    });
    expect(aiHeadline(run({ state: "running" }, { previous }))).toBeNull();
  });

  it("is empty for an inconclusive run, a run without a sentence, and no run", () => {
    expect(
      aiHeadline(run({ state: "completed", outcome: "inconclusive" }, { headline: "Maybe" })),
    ).toBeNull();
    expect(aiHeadline(run({ state: "completed" }, {}))).toBeNull();
    expect(aiHeadline(null)).toBeNull();
  });
});

describe("emptyListText", () => {
  const view = (name: IncidentView) => changeListState(defaultListState(), { view: name });

  it.each([
    ["active", "No active incidents match"],
    ["open", "No open incidents match"],
    ["acknowledged", "No acknowledged incidents match"],
    ["resolved", "No resolved incidents match"],
    ["all", "No incidents match"],
    ["recurring", "No recurring incidents match"],
  ] as const)("a filtered %s view says so and offers to clear", (name, title) => {
    expect(emptyListText(t, { ...view(name), q: "x" }, true)).toMatchObject({
      filtered: true,
      title,
    });
  });

  it("says 'none yet' only when no other view has incidents", () => {
    expect(emptyListText(t, view("active"), false)).toEqual({ filtered: false });
    expect(emptyListText(t, view("active"), true).description).toContain("is resolved");
    expect(emptyListText(t, view("open"), true).title).toBe("No open incidents");
    expect(emptyListText(t, view("acknowledged"), true).title).toBe("No acknowledged incidents");
    expect(emptyListText(t, view("resolved"), true).title).toBe("No resolved incidents");
    expect(emptyListText(t, view("recurring"), true).description).toContain("30 days");
    expect(emptyListText(t, view("all"), true)).toEqual({ filtered: false });
  });
});

describe("label keys", () => {
  it("round-trips keys and values that hold '='", () => {
    const labels = { "a=b": ["c=d", "e"], f: ["g"] };
    expect(labelsFromKeys(labelsToKeys(labels))).toEqual(labels);
  });
});
