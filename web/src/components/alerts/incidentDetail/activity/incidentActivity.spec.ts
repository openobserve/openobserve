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
import i18n, { loadSecurityMessages } from "@/locales";
import type { IncidentAlert } from "@/services/incidents";
import type { IncidentEvent } from "@/services/incidents.queries";
import { raw, type TranslateFn } from "@/types/i18n";
import { incidentUntil } from "@/utils/incidents/incidentOverview";
import { incidentTime } from "@/utils/incidents/incidentUnfold";
import { hasCaseEvents, incidentActivity, type IncidentActivityInput } from "./incidentActivity";

const t = i18n.global.t as unknown as TranslateFn;
const MINUTE = 60_000_000;
const T0 = Date.parse("2026-12-09T16:03:00Z") * 1000;

const event = (type: string, minute: number, data: IncidentEvent["data"] = {}): IncidentEvent => ({
  type,
  timestamp: T0 + minute * MINUTE,
  data,
});
const firing = (over: Partial<IncidentAlert> = {}): IncidentAlert => ({
  incident_id: "i",
  alert_id: "oom",
  alert_name: "pod_oom_killed",
  alert_fired_at: T0,
  correlation_reason: "alert_id",
  created_at: T0,
  labels: { pod: "a" },
  ...over,
});
const activity = (events: IncidentEvent[], over: Partial<IncidentActivityInput> = {}) =>
  incidentActivity({
    t,
    incident: { first_alert_at: T0, group_values: { k8s_namespace: "ledger", empty: "" } },
    events,
    triggers: [],
    nameOf: (email) => (email === "ana@x.io" ? "Ana Lee" : email),
    untilOf: (us) => String(incidentUntil(t, "UTC", us, T0)),
    ...over,
  });
const only = (events: IncidentEvent[], over?: Partial<IncidentActivityInput>) => {
  const entries = activity(events, over);
  expect(entries).toHaveLength(1);
  return entries[0];
};

describe("incidentActivity", () => {
  it("merges the first firing into the opening and tells joins from repeats", () => {
    const entries = activity(
      [
        event("Created", 0),
        event("Alert", 0, { alert_id: "oom", alert_name: "pod_oom_killed", count: 3 }),
      ],
      {
        triggers: [
          firing({ alert_id: "loop", alert_name: "crashloop", alert_fired_at: T0 + 9 * MINUTE }),
          firing({ alert_fired_at: T0 + 5 * MINUTE }),
          firing(),
        ],
      },
    );
    expect(entries.map(({ look, sentence }) => [look, sentence?.key, sentence?.parts])).toEqual([
      [
        "card",
        "alerts.incidents.v8.activity.openedBy",
        { alert: { kind: "alert", value: "pod_oom_killed" } },
      ],
      [
        "firing",
        "alerts.incidents.v8.activity.firedAgain",
        { alert: { kind: "alert", value: "pod_oom_killed" } },
      ],
      [
        "firing",
        "alerts.incidents.v8.activity.joined",
        { alert: { kind: "alert", value: "crashloop" } },
      ],
    ]);
    expect(entries[0].labels).toEqual([["k8s_namespace", "ledger"]]);
    expect(entries[2].labels).toEqual([["pod", "a"]]);
  });

  it("keeps an alert event whose firings are not in the incident", () => {
    const entry = only([event("Alert", 0, { alert_id: "x", alert_name: "cpu", count: 4 })]);
    expect(entry).toMatchObject({
      category: "firings",
      sentence: { parts: { alert: { value: "cpu" }, count: { value: "4" } }, plural: 4 },
    });
  });

  it("counts one evaluation once, however many rows it wrote", () => {
    const entries = activity([], {
      triggers: [firing({ labels: { pod: "a" } }), firing({ labels: { pod: "b" } })],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0].labels).toBeUndefined();
  });

  it("shows a status update with who sent it and when the next one comes", () => {
    const entry = only([
      event("status_update", 1, {
        user_id: "ana@x.io",
        message: " Rolling back.\nMore soon. ",
        next_update_at: T0 + 60 * MINUTE,
      }),
    ]);
    expect(entry).toMatchObject({
      category: "notes",
      look: "card",
      tone: "accent",
      title: "Status update",
      text: "By Ana Lee",
      message: "Rolling back.\nMore soon.",
      details: [`Next update: ${incidentTime("UTC", T0 + 60 * MINUTE)} · in 1h`],
      actor: "Ana Lee",
    });
  });

  it("shows a status update without a next time", () => {
    expect(only([event("status_update", 1, { message: "Fixed" })]).details).toEqual([]);
  });

  it("shows how an incident was resolved", () => {
    const byHand = only([
      event("Resolved", 1, {
        user_id: "ana@x.io",
        cause: "config_change_or_deploy",
        note: "Limit raised",
      }),
    ]);
    expect(byHand).toMatchObject({ look: "card", text: "By Ana Lee", message: "Limit raised" });
    expect(byHand.details?.[0]).toMatch(/^Cause: /);

    expect(only([event("Resolved", 1, { user_id: "ana@x.io" })]).details).toEqual([
      "Cause not recorded",
    ]);
    const bySystem = only([event("Resolved", 1, { user_id: null, reason: "Alerts recovered" })]);
    expect(bySystem).toMatchObject({ text: "Automatically", details: ["Alerts recovered"] });
    expect(bySystem.actor).toBeUndefined();
  });

  it.each<[string, IncidentEvent["data"], string]>([
    ["Comment", { user_id: "ana@x.io", comment: "Looking" }, "Ana Lee"],
    ["Acknowledged", { user_id: "ana@x.io" }, "By Ana Lee"],
    ["Reopened", { user_id: "ana@x.io" }, "By Ana Lee"],
    ["AssignmentChanged", { user_id: "ana@x.io", to: "bo@x.io" }, "Ana Lee assigned it to bo@x.io"],
    ["AssignmentChanged", { user_id: "ana@x.io", to: null }, "Ana Lee removed the owner"],
    ["AssignmentChanged", { to: "bo@x.io" }, "Assigned to bo@x.io"],
    ["SeverityUpgrade", { from: "P3", to: "P1" }, "From P3 to P1"],
    [
      "SeverityOverride",
      { user_id: "ana@x.io", from: "P3", to: "P1" },
      "Ana Lee changed it from P3 to P1",
    ],
    ["TitleChanged", { user_id: "ana@x.io", from: "a", to: "b" }, "Ana Lee renamed it from a to b"],
  ])("words %s %o", (type, data, text) => {
    expect(only([event(type, 1, data)]).text).toBe(text);
  });

  it("links the incident an alert was split from", () => {
    const entry = only([
      event("SplitFrom", 1, {
        from_incident_id: "p1",
        from_title: "Parent",
        alert_name: "cpu",
        inferred_by: "ai",
      }),
    ]);
    expect(entry.sentence?.parts.incident).toEqual({ kind: "incident", value: "Parent", id: "p1" });
    expect(entry.details).toHaveLength(1);
  });

  it("lists an event type it does not know, and survives a broken one", () => {
    const broken = [{ type: "Comment" }, null, { timestamp: T0 }] as unknown as IncidentEvent[];
    const entry = only([event("something_new", 1, { reason: "why" }), ...broken]);
    expect(entry).toMatchObject({ category: "status", title: "something_new", details: ["why"] });
  });

  it.each(["AckEndedByPageResolve", "DimensionsUpgraded", "EscalatedFrom", "autoresolve_ended"])(
    "gives %s a name and a text",
    (type) => {
      const entry = only([event(type, 1)]);
      expect(entry.title).not.toBe(type);
      expect(entry.text).toBeTruthy();
    },
  );
});

describe("a security case's own events", () => {
  const joined = event("DetectionJoined", 1, { rule: "Brute force", level: "high" });

  it("reads them as the Security page words them, once its messages are loaded", async () => {
    expect(only([joined]).title).toBe("DetectionJoined");

    await loadSecurityMessages();
    const read = (e: IncidentEvent) => only([e], { caseLocale: "en-us" });
    expect(read(joined).title).toBe("New detection: Brute force (high)");
    expect(
      read(event("Verdict", 1, { verdict: "benign", reason: "Test host", user_id: "ana@x.io" })),
    ).toMatchObject({ title: "Verdict: benign", message: "Test host", actor: "Ana Lee" });
    expect(read(event("AlertsAttached", 1, { alert_names: ["a", "b"] })).title).toBe(
      "Firings added by hand: a and b",
    );
    expect(
      read(event("EntitiesDigest", 1, { entities: [{ kind: "ip" }, { kind: "ip" }] })).title,
    ).toBe("Digest sent: 2 new source IPs joined");
    expect(read(event("PromotedTo", 1, { incident_id: "c2" })).title).not.toContain("siem.");
  });

  it("asks for those messages only when such an event is there, and hides the bookkeeping", () => {
    expect(hasCaseEvents([event("Created", 0)])).toBe(false);
    expect(hasCaseEvents([joined])).toBe(true);
    expect(activity([event("EntitiesJoined", 1), event("EntitiesDigestClaimed", 2)])).toEqual([]);
  });
});

it("does not name the server as a person", () => {
  for (const user_id of ["system", "o2-engine"]) {
    expect(only([event("Comment", 1, { user_id, comment: "x" })]).actor).toBeUndefined();
  }
  expect(only([event("Comment", 1, { user_id: "ana@x.io", comment: "x" })]).actor).toBe("Ana Lee");
});

describe("analysis runs", () => {
  const run = (minute: number) => [
    event("ai_analysis_begin", minute),
    event("ai_analysis_complete", minute + 5),
  ];

  it("folds a run into one card at its end, with its steps and its answer", () => {
    const entries = activity([...run(0), ...run(20)], {
      incident: {
        first_alert_at: T0,
        rca: {
          updated_at: T0 + 25 * MINUTE,
          summary: {
            headline: "A new image uses more memory",
            previous: { ended_at: T0 + 5 * MINUTE, headline: "The limit is too low" },
          },
        } as unknown as IncidentActivityInput["incident"]["rca"],
      },
    });
    expect(entries.map(({ at, text, steps }) => [at, text, steps?.length])).toEqual([
      [T0 + 5 * MINUTE, "The limit is too low", 2],
      [T0 + 25 * MINUTE, "A new image uses more memory", 2],
    ]);
  });

  it("names the outcome of a run without a kept answer", () => {
    const [first, again] = activity([...run(0), ...run(20)]);
    expect(first.text).toBeTruthy();
    expect(again.text).not.toBe(first.text);
  });

  it("says why a run failed, and who steered or stopped one", () => {
    const failed = only([
      event("ai_analysis_begin", 0),
      event("ai_analysis_failed", 1, { reason: "No model", error_details: "404" }),
    ]);
    expect(failed).toMatchObject({ tone: "critical", details: ["No model"] });
    expect(failed.steps?.[1]).toMatchObject({ text: "No model", detail: "404" });

    const stopped = only([
      event("ai_analysis_begin", 0),
      event("ai_analysis_steered", 1, { user_id: "ana@x.io", kind: "note" }),
      event("ai_analysis_needs_input", 2, { need: "Which cluster?" }),
      event("ai_analysis_steered", 3, { user_id: "ana@x.io", kind: "answer" }),
      event("ai_analysis_cancelled", 4, { user_id: "ana@x.io" }),
    ]);
    expect(stopped.steps?.map((step) => step.who)).toEqual([
      undefined,
      "Ana Lee",
      undefined,
      "Ana Lee",
      "Ana Lee",
    ]);
    expect(stopped.steps?.[2].text).toContain("Which cluster?");
  });

  it("marks a run that another one replaced", () => {
    const [replaced, live] = activity([
      event("ai_analysis_begin", 0),
      event("ai_analysis_begin", 1),
    ]);
    expect(replaced.text).toBe(raw(t("alerts.incidents.timeline.runReplaced")));
    expect(live.text).toBe(raw(t("alerts.incidents.timeline.runAnalyzing")));
  });
});
