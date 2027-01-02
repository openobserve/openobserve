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

import { afterEach, describe, expect, it } from "vitest";
import config from "@/aws-exports";
import "@/locales";
import { gt } from "@/types/i18n";
import type {
  AutoObserveIncidentItem,
  AutoObserveIncidentList,
  AutoObserveIssueContext,
  AutoObserveStepView,
  AutoObservePage,
  AutoObservePageContact,
  AutoObserveRaiseState,
} from "@/services/autoobserve";
import type { Incident, RcaSummary } from "@/services/incidents";
import { rcaCellModel } from "@/utils/incidents/rcaCell";
import fixture from "./__fixtures__/autoobserveIncidents.json";
import {
  analysisLine,
  sharedAnalysis,
  analysisLink,
  CONTEXT_GRACE_MS,
  failedDetail,
  findingLogs,
  findingSentence,
  incidentLink,
  itemPolls,
  listPolls,
  newFindingsText,
  openedLaterText,
  openedText,
  pageOutcomeCopy,
  moreText,
  pagingNote,
  statusLabel,
} from "./incidentsCopy";
import { liveFailureOf, liveNotice, refreshFailedText, type LiveFailure } from "./liveCopy";
import en from "@/locales/languages/en-US.json";

const FIXTURE = fixture as unknown as AutoObserveIncidentList;
const item = (i: number) => FIXTURE.items[i];

const summary = (fields: Partial<RcaSummary["summary"]>): RcaSummary["summary"] => ({
  stage: null,
  stage_index: null,
  stage_count: 7,
  steps: 0,
  tool_calls: 0,
  steered_by: [],
  unblocked_by: null,
  detail: null,
  deadline_at: null,
  previous: null,
  ...fields,
});

const withRun = (
  i: number,
  run: Partial<AutoObserveIncidentItem["investigation"]>,
): AutoObserveIncidentItem => ({ ...item(i), investigation: { ...item(i).investigation, ...run } });

describe("findingSentence", () => {
  it("the finding sentence uses the server title's words and never a kind", () => {
    for (const i of [0, 1, 2]) expect(findingSentence(gt, item(i))).toBe(item(i).incident.title);
    expect(findingSentence(gt, item(5))).toBe(item(5).incident.title);
    const gap = { ...item(0), finding: { ...item(0).finding, kind: "stream_gap" } };
    expect(findingSentence(gt, gap)).toBe(item(0).incident.title);
    const nameless = { ...item(0), finding: { ...item(0).finding, stream_name: null } };
    expect(findingSentence(gt, nameless)).toBe(item(0).incident.title);
    for (const it of [...FIXTURE.items, gap])
      expect(findingSentence(gt, it)).not.toContain("stream_");
  });
});

describe("analysisLine", () => {
  it("each run state reads as the incident list reads it", () => {
    expect(analysisLine(gt, item(0), true)).toMatchObject({
      label: "Investigating",
      tone: "muted",
      spinner: true,
      hasRun: true,
      detail: "",
    });
    const failed = analysisLine(gt, item(1), true);
    expect(failed).toMatchObject({ label: "Failed", tone: "err", spinner: false, hasRun: true });
    expect(failed.detail).toBe("The analysis stopped before it finished. View it for details.");
    expect(failed.detail).not.toContain("agent unreachable");
    expect(analysisLine(gt, item(2), true)).toMatchObject({
      label: "Root cause identified",
      tone: "ok",
      hasRun: true,
    });
    const blocked = withRun(0, {
      state: "waiting_input",
      summary: { ...item(0).investigation.summary!, detail: "Needs change history" },
    });
    expect(analysisLine(gt, blocked, true)).toMatchObject({
      label: "Blocked",
      tone: "warn-strong",
      detail: "Needs change history",
      hasRun: true,
    });
    expect(analysisLine(gt, withRun(1, { state: "cancelled" }), true)).toMatchObject({
      label: "Cancelled",
      tone: "err",
      detail: "",
      hasRun: true,
    });
    expect(analysisLine(gt, withRun(2, { state: "completed", outcome: null }), true)).toMatchObject(
      { label: "Analyzed", tone: "ok", hasRun: true },
    );
  });

  it("a completed blocked run names what it needs, as the list does", () => {
    const blocked = withRun(2, {
      state: "completed",
      outcome: "blocked",
      summary: { ...item(2).investigation.summary!, detail: "Needs change history" },
    });
    expect(analysisLine(gt, blocked, true)).toMatchObject({
      label: "Blocked",
      tone: "warn-strong",
      detail: "Needs change history",
      hasRun: true,
    });
    const bare = withRun(2, { state: "completed", outcome: "blocked" });
    expect(analysisLine(gt, bare, true).detail).toBe("");
    expect(analysisLine(gt, item(2), true).detail).toBe("");
  });

  it("a run that did not start says why in words", () => {
    const lines = [
      [
        analysisLine(gt, item(3), true),
        `${en.brand.autoInvestigate} off`,
        `No ${en.brand.autoInvestigate} for P2`,
      ],
      [
        analysisLine(gt, item(4), false),
        `${en.brand.autoInvestigate} disabled`,
        "AI analysis is turned off for this deployment.",
      ],
      [
        analysisLine(gt, item(4), true),
        "Not analyzed",
        "No analysis has started. Open the incident to start one.",
      ],
      [
        analysisLine(gt, withRun(4, { not_run_reason: "budget_x" }), true),
        `${en.brand.autoInvestigate} off`,
        "Automatic analysis did not run for this incident.",
      ],
    ] as const;
    for (const [line, label, detail] of lines) {
      expect(line).toMatchObject({ label, detail, hasRun: false, spinner: false, tone: "muted" });
      expect(`${line.label} ${line.detail}`).not.toMatch(/l0_off|budget_x/);
    }
  });

  it("each stored not-run reason reads in plain words", () => {
    const reasons = [
      ["rca_disabled", "Not analyzed", "muted", "AI analysis was off when this incident opened."],
      [
        "ai_unavailable",
        "Not analyzed",
        "muted",
        "AI analysis wasn't available when this incident opened.",
      ],
      [
        "quota_exceeded",
        "Not analyzed",
        "warn",
        "The organization had reached its AI analysis limit.",
      ],
      [
        "cooling_down",
        "Not analyzed",
        "muted",
        "An analysis had just run, so a new one did not start.",
      ],
      ["start_failed", "Failed", "err", "The analysis couldn't start."],
    ] as const;
    for (const [reason, label, tone, detail] of reasons) {
      for (const rcaEnabled of [true, false]) {
        const line = analysisLine(gt, withRun(4, { not_run_reason: reason }), rcaEnabled);
        expect(line).toMatchObject({ label, tone, detail, hasRun: false, spinner: false });
        expect(`${line.label} ${line.detail}`).not.toMatch(
          /rca_disabled|ai_unavailable|quota_exceeded|cooling_down|start_failed/,
        );
      }
    }
  });

  it("labels match rcaCellModel for the same run", () => {
    for (const i of [0, 2]) {
      const run = item(i).investigation;
      const rca = {
        run_id: run.run_id,
        state: run.state,
        outcome: run.outcome,
        stale: false,
        started_at: 0,
        updated_at: 0,
        confidence: null,
        summary: run.summary,
      } as unknown as RcaSummary;
      const incident: Pick<Incident, "rca" | "rca_off_reason" | "severity"> = {
        rca,
        severity: item(i).incident.severity,
      };
      expect(analysisLine(gt, item(i), true).label).toBe(
        rcaCellModel(incident, { rcaEnabled: true, now: 0 }).label,
      );
    }
    const blocked = withRun(0, { state: "waiting_input" });
    const rca = { ...blocked.investigation, stale: false, started_at: 0, updated_at: 0 };
    expect(analysisLine(gt, blocked, true).label).toBe(
      rcaCellModel(
        { rca: rca as unknown as RcaSummary, severity: "P2" },
        { rcaEnabled: true, now: 0 },
      ).label,
    );
  });
});

describe("links", () => {
  it("the links are the incident page and its Analysis tab", () => {
    expect(incidentLink("demo-org", "inc-0002")).toEqual({
      name: "incidentDetail",
      params: { id: "inc-0002" },
      query: { org_identifier: "demo-org" },
    });
    expect(analysisLink("demo-org", "inc-0002")).toEqual({
      name: "incidentDetail",
      params: { id: "inc-0002" },
      query: { org_identifier: "demo-org", tab: "incidentAnalysis" },
    });
  });
});

describe("incidents notices", () => {
  const http = (status: number) => ({ response: { status } });

  it("incidents notices follow the live severity rules", () => {
    const look = (f: LiveFailure) => liveNotice(gt, "incidents", f);
    expect(liveFailureOf(http(403))).toBe("denied");
    expect(look("denied")).toMatchObject({ severity: "error", retry: false, details: false });
    expect(look("denied").title).toBe("You don't have permission to see incidents");
    expect(look("off")).toMatchObject({ severity: "neutral", retry: false });
    expect(look("off").title).toBe("AutoObserve isn't turned on");
    expect(look("unavailable")).toMatchObject({ severity: "error", retry: true, details: false });
    expect(look("failed")).toMatchObject({ severity: "error", retry: true, details: true });
    expect(look("failed").title).toBe("Couldn't load incidents");
    for (const f of ["denied", "off", "unavailable", "failed"] as const) {
      expect(look(f).title).not.toMatch(/^autoobserveLive\./);
      expect(look(f).description).not.toMatch(/^autoobserveLive\./);
    }
    const stale = { failedAt: Date.UTC(2026, 10, 4, 9, 5), dataAt: Date.UTC(2026, 10, 4, 9, 4) };
    expect(refreshFailedText(gt, "en-GB", "UTC", "incidents", stale, stale.failedAt)).toBe(
      "Refresh failed at 09:05 · showing incidents from 09:04",
    );
  });
});

describe("failedDetail", () => {
  it("a failed load's details name only the status and the time", () => {
    const at = Date.UTC(2026, 10, 4, 9, 5);
    expect(failedDetail(gt, "en-GB", "UTC", 500, at, at)).toBe(
      "The request failed with status 500 at 09:05.",
    );
    expect(failedDetail(gt, "en-GB", "UTC", undefined, at, at)).toBe(
      "The request got no response at 09:05.",
    );
    expect(failedDetail(gt, "en-GB", "UTC", "dial rca-agent.internal:9000", at, at)).toBe(
      "The request got no response at 09:05.",
    );
  });
});

describe("row text", () => {
  it("names the status, the incident's age and the counts in words", () => {
    expect(statusLabel(gt, "open")).toBe("Open");
    expect(statusLabel(gt, "acknowledged")).toBe("Acknowledged");
    expect(statusLabel(gt, "resolved")).toBe("Resolved");
    const now = item(0).incident.created_at / 1000 + 12 * 60_000;
    expect(openedText(gt, "en-US", item(0), now)).toBe("Started 13 minutes ago");
    expect(pagingNote(gt)).toBe(
      "Paging is off for this organization, so AutoObserve opens no incidents.",
    );
    expect(newFindingsText(gt, "en-US", 1)).toBe("1 new finding");
    expect(newFindingsText(gt, "en-US", 3)).toBe("3 new findings");
    expect(moreText(gt, "en-US")).toBe("Showing the 3 newest");
  });
});

describe("polling", () => {
  const AT = 1_794_309_300_000_000;
  const NOW = AT / 1000 + 5 * 60_000;
  const MIN = 60_000;
  const us = (ms: number) => ms * 1000;
  const working = (untilMs: number) => ({ working: { since: AT, until: us(untilMs) } });
  const view = (state: AutoObserveStepView["state"], runId: string | null = null) =>
    ({ step: { run_id: runId }, state }) as AutoObserveStepView;
  const cx = (over: Partial<AutoObserveIssueContext>) =>
    ({
      asked_at: AT,
      settled: true,
      next_step: view("engine_only"),
      ...over,
    }) as AutoObserveIssueContext;
  const owed = (
    over: Partial<AutoObserveIssueContext> | null,
    run: Partial<AutoObserveIncidentItem["investigation"]> = {},
  ): AutoObserveIncidentItem => ({
    ...withRun(1, run),
    incident: { ...item(1).incident, created_at: AT },
    context: over ? cx(over) : undefined,
  });

  it.each<[string, AutoObserveIncidentItem, number, boolean]>([
    ["a live run", item(0), NOW, true],
    ["a run waiting for input", withRun(1, { state: "waiting_input" }), NOW, true],
    ["no run and no context", item(1), NOW, false],
    ["a context that owes nothing", owed({}), NOW, false],
    [
      "the first ask due a minute ago",
      owed({ asked_at: null, recheck_at: us(NOW - MIN) }),
      NOW,
      true,
    ],
    [
      "the first ask due past the grace",
      owed({ asked_at: null, recheck_at: us(NOW - 3 * MIN) }),
      NOW,
      false,
    ],
    ["the recheck ahead", owed({ settled: false, recheck_at: us(NOW + 5 * MIN) }), NOW, true],
    [
      "the recheck overdue",
      owed({ settled: false, recheck_at: us(NOW + 5 * MIN) }),
      NOW + 8 * MIN,
      false,
    ],
    ["no recheck served", owed({ settled: false }), NOW, false],
    ["the AI working on a step", owed({ next_step: view(working(NOW + MIN)) }), NOW, true],
    ["the AI past its until", owed({ next_step: view(working(NOW + MIN)) }), NOW + 2 * MIN, false],
    [
      "the AI working, no until served",
      owed({ next_step: view({ working: { since: AT } }) }),
      NOW,
      false,
    ],
    ["a failed run owes no step", owed({}, { run_id: "r-failed", state: "failed" }), NOW, false],
    [
      "a re-analysis ended while the last run's step is still shown",
      owed(
        { next_step: view("ready", "r-old") },
        { run_id: "r-new", state: "completed", summary: summary({ ended_at: us(NOW - MIN) }) },
      ),
      NOW,
      true,
    ],
    [
      "a resolved incident whose recheck is ahead",
      { ...owed({ settled: false, recheck_at: us(NOW + 5 * MIN) }), incident: item(2).incident },
      NOW,
      false,
    ],
    [
      "a resolved incident whose re-analysis just ended, the old step still shown",
      {
        ...owed(
          { next_step: view("ready", "r-old") },
          { run_id: "r-new", state: "completed", summary: summary({ ended_at: us(NOW - MIN) }) },
        ),
        incident: item(2).incident,
      },
      NOW,
      true,
    ],
    ["a resolved incident whose analysis runs", withRun(2, { state: "running" }), NOW, true],
    [
      "an ended run whose step is shown",
      owed({ next_step: view("ready", "r-shown") }, { run_id: "r-shown", state: "completed" }),
      NOW,
      false,
    ],
  ])("%s", (_name, row, nowMs, polls) => {
    expect(itemPolls(row, nowMs)).toBe(polls);
  });

  it("keeps polling a short while after a run ends before its step attaches", () => {
    // A completed run with no served end counts as ended long ago.
    const ended = owed({}, { run_id: "r-ended", state: "completed" });
    expect(listPolls({ ...FIXTURE, items: [ended] }, NOW)).toBe(false);
    expect(listPolls(undefined, NOW)).toBe(false);
    const at = (endedMs: number) =>
      owed(
        {},
        { run_id: `r-${endedMs}`, state: "completed", summary: summary({ ended_at: us(endedMs) }) },
      );
    expect(listPolls({ ...FIXTURE, items: [at(NOW - CONTEXT_GRACE_MS + 1)] }, NOW)).toBe(true);
    expect(listPolls({ ...FIXTURE, items: [at(NOW - CONTEXT_GRACE_MS)] }, NOW)).toBe(false);
  });
});

describe("sharedAnalysis", () => {
  const off = (reason: string | null, id = "x") =>
    analysisLine(
      gt,
      {
        ...item(4),
        incident: { ...item(4).incident, id },
        investigation: {
          run_id: null,
          state: null,
          outcome: null,
          summary: null,
          not_run_reason: reason,
        },
      } as AutoObserveIncidentItem,
      true,
    );

  it("says nothing for no rows or one row", () => {
    expect(sharedAnalysis(gt, [])).toBeNull();
    expect(sharedAnalysis(gt, [off("rca_disabled")])).toBeNull();
  });

  it("states a reason shared by every row once, in the plural", () => {
    const three = ["a", "b", "c"].map((id) => off("rca_disabled", id));
    expect(String(sharedAnalysis(gt, three)?.text)).toBe(
      "AI analysis was off when these incidents opened.",
    );
    const many = Array.from({ length: 12 }, (_, i) => off("ai_unavailable", `m${i}`));
    expect(String(sharedAnalysis(gt, many)?.text)).toBe(
      "AI analysis wasn't available when these incidents opened.",
    );
  });

  it("says nothing when no two rows share a reason or a reason has no shared form", () => {
    expect(sharedAnalysis(gt, [off("rca_disabled"), off(null)])).toBeNull();
    const blocked = withRun(0, {
      state: "waiting_input",
      summary: { ...item(0).investigation.summary!, detail: "Needs change history" },
    });
    const line = analysisLine(gt, blocked, true);
    expect(sharedAnalysis(gt, [line, line])).toBeNull();
    const running = analysisLine(gt, item(0), true);
    expect(sharedAnalysis(gt, [running, running])).toBeNull();
  });

  it("on mixed states says the most common reason once, naming its state, and leaves the rest on their rows (T1-16)", () => {
    const running = analysisLine(gt, item(0), true);
    const lines = [off("rca_disabled", "a"), running, off("rca_disabled", "b"), off(null, "c")];
    lines.push(off("rca_disabled", "d"));
    const shared = sharedAnalysis(gt, lines);
    expect(String(shared?.text)).toBe(
      "Not analyzed: AI analysis was off when these incidents opened.",
    );
    expect(lines.map((l) => shared?.covers(l))).toEqual([true, false, true, false, true]);
  });
});

describe("findingLogs on a group (T1-17)", () => {
  const HOUR_US = 3_600_000_000;
  const originalBuild = config.isEnterprise;
  afterEach(() => {
    config.isEnterprise = originalBuild;
  });

  const member = (name: string | null, type: string | null, at: number) => ({
    id: `m-${name}`,
    title: `${name} stopped`,
    stream_type: type,
    stream_name: name,
    first_seen_at: at,
    recovered_at: null,
  });

  it("opens every member stream of the lead's type, from an hour before the first stop", () => {
    config.isEnterprise = "true";
    const lead = item(0);
    const at = lead.finding.first_seen_at;
    const group: AutoObserveIncidentItem = {
      ...lead,
      members: [
        member(lead.finding.stream_name, "logs", at),
        member("cart", "logs", at - 60_000_000),
        member("payments", "logs", at + 60_000_000),
        member("checkout-traces", "traces", at - 120_000_000),
        member(null, null, at - 180_000_000),
      ],
    };
    const route = findingLogs(group, 1_800_000_000_000) as { query: Record<string, string> };
    expect(route.query.stream).toBe(`${lead.finding.stream_name},cart,payments`);
    expect(route.query.from).toBe(String(at - 60_000_000 - HOUR_US));
  });

  it("a single finding still opens its one stream", () => {
    config.isEnterprise = "true";
    const route = findingLogs(item(0), 1_800_000_000_000) as { query: Record<string, string> };
    expect(route.query.stream).toBe(item(0).finding.stream_name);
    expect(route.query.from).toBe(String(item(0).finding.first_seen_at - HOUR_US));
  });
});

describe("pageOutcomeCopy", () => {
  it.each([
    ["paged", "Payments", "Paged Payments", "Notification sent", "neutral", "paged"],
    ["unrouted", null, "Nobody paged", "Nobody was paged", "warning", "notified"],
    ["failed", null, "Paging failed", "Paging failed", "error", "fixFailed"],
    ["pending", null, "Not confirmed yet", "Notification sent", "pending", "open"],
    ["budgeted", null, "Not paged: daily page limit reached", "Not paged", "warning", "held"],
  ] as const)("%s reads the same in every surface", (outcome, team, short, title, tone, unfold) => {
    const copy = pageOutcomeCopy(gt, { outcome, team_id: null, team_name: team });
    expect(copy).toMatchObject({ short, title, tone, unfold: { outcome: unfold } });
    expect(String(copy?.sentence)).toContain(outcome === "budgeted" ? "daily page limit" : "");
  });

  const stops = (streams: number, over: Partial<AutoObservePage> = {}) => ({ streams, ...over });
  const raised = (
    state: AutoObserveRaiseState,
    contact: AutoObservePageContact,
  ): Partial<AutoObservePage> => ({
    severity: "P2",
    reason: "streams_stopped",
    streams: 3,
    contact,
    raise: { state, at: 1 },
  });

  it.each<[string, Partial<AutoObservePage>, number, string, string, string]>([
    [
      "the whole deployment",
      { severity: "P1", reason: "whole_deployment", contact: "paged" },
      1,
      "Paged Platform",
      "Paged Platform (P1): no data is arriving from any stream.",
      "On-call paged",
    ],
    [
      "service errors",
      { severity: "P2", reason: "service_errors", contact: "paged" },
      1,
      "Paged Platform",
      "Paged Platform (P2): the error rate rose sharply.",
      "On-call paged",
    ],
    [
      "the whole organization",
      { severity: "P2", reason: "org_stopped", contact: "paged" },
      1,
      "Paged Platform",
      "Paged Platform (P2): every stream in this organization stopped.",
      "On-call paged",
    ],
    [
      "alert use unknown",
      { severity: "P2", reason: "alert_unknown", contact: "paged" },
      1,
      "Paged Platform",
      "Paged Platform (P2): couldn't check whether an alert uses this stream.",
      "On-call paged",
    ],
    [
      "several streams",
      stops(3, { severity: "P2", reason: "streams_stopped", contact: "paged" }),
      1,
      "Paged Platform",
      "Paged Platform (P2): 3 streams stopped within 30 minutes.",
      "On-call paged",
    ],
    [
      "an alert uses it, whatever else stopped",
      stops(2, { severity: "P2", reason: "alert_uses", contact: "paged" }),
      1,
      "Paged Platform",
      "Paged Platform (P2): an enabled alert uses this stream.",
      "On-call paged",
    ],
    [
      "an alert uses one of two",
      stops(2, { severity: "P2", reason: "alert_uses", contact: "paged" }),
      2,
      "Paged Platform",
      "Paged Platform (P2): an enabled alert uses one of these streams.",
      "On-call paged",
    ],
    [
      "P3 on other channels, two streams",
      stops(2, { severity: "P3", reason: "no_alert_uses", contact: "notified" }),
      1,
      "Notified Platform",
      "Notified Platform (P3): 2 streams stopped and no alert uses them.",
      "On-call notified",
    ],
    [
      "P3 with no team name",
      stops(1, {
        severity: "P3",
        reason: "no_alert_uses",
        contact: "emailed",
        team_name: null,
      }),
      1,
      "Emailed the on-call team",
      "Emailed the on-call team (P3): one stream stopped and no alert uses it.",
      "On-call emailed",
    ],
    [
      "a reason this build does not know",
      { severity: "P2", reason: "weird" as never },
      1,
      "Paged Platform",
      "Paged Platform",
      "Notification sent",
    ],
    [
      "covered, with no team name",
      { outcome: "covered", team_name: null },
      1,
      "Already notified",
      "The on-call team was already notified about these stops.",
      "Already notified",
    ],
    [
      "raised after it was acknowledged",
      raised("acknowledged", "emailed"),
      3,
      "Raised to P2: already acknowledged",
      "Raised to P2. Platform had already acknowledged, so nobody was contacted again.",
      "Already acknowledged",
    ],
    [
      "raised, then acknowledged before its page went out",
      raised("acknowledged_later", "paged"),
      3,
      "Raised to P2: acknowledged",
      "Raised to P2. Platform acknowledged after the raise, before its page went out.",
      "Acknowledged",
    ],
    [
      "raised, its page going out",
      raised("sending", "paged"),
      3,
      "Raised to P2: contacting now",
      "Raised to P2. Contacting Platform now.",
      "Contacting now",
    ],
    [
      "raised, its page going out, no team name",
      { ...raised("sending", "paged"), team_name: null },
      3,
      "Raised to P2: contacting now",
      "Raised to P2. Contacting the on-call team now.",
      "Contacting now",
    ],
    [
      "raised while snoozed",
      raised("snoozed", "paged"),
      3,
      "Raised to P2: snoozed",
      "Raised to P2. Platform will be paged when the snooze ends.",
      "Snoozed",
    ],
    [
      "raised while snoozed, on a policy that emails, no team name",
      { ...raised("snoozed", "emailed"), team_name: null },
      3,
      "Raised to P2: snoozed",
      "Raised to P2. The on-call team will be emailed when the snooze ends.",
      "Snoozed",
    ],
    [
      "raised, its page not out",
      raised("waiting", "paged"),
      3,
      "Raised to P2: nobody contacted",
      "Raised to P2. Nobody has been contacted at P2.",
      "Nobody contacted",
    ],
    [
      "raised, its page out",
      raised("sent", "paged"),
      3,
      "Paged Platform",
      "Paged Platform (P2): 3 streams stopped within 30 minutes.",
      "On-call paged",
    ],
    [
      "no steps",
      { outcome: "no_steps", severity: "P3" },
      1,
      "Not notified: Platform has no P3 steps",
      "Not notified: Platform's on-call policy has no steps for P3.",
      "On-call not notified",
    ],
    [
      "no steps, severity unknown",
      { outcome: "no_steps" },
      1,
      "Not notified: no on-call steps",
      "Not notified: the on-call policy has no steps for this severity.",
      "On-call not notified",
    ],
  ])("says who was told and why: %s", (_name, over, members, short, sentence, title) => {
    const page: AutoObservePage = {
      outcome: "paged",
      team_id: "t",
      team_name: "Platform",
      ...over,
    };
    expect(pageOutcomeCopy(gt, page, members)).toMatchObject({ short, sentence, title });
  });

  it("an absent or unknown outcome makes no claim", () => {
    expect(pageOutcomeCopy(gt, null)).toBeNull();
    expect(
      pageOutcomeCopy(gt, { outcome: "weird" as never, team_id: null, team_name: null }),
    ).toBeNull();
  });
});

describe("a stopped analysis", () => {
  const failed = (failure?: RcaSummary["summary"]["failure"]) =>
    analysisLine(
      gt,
      withRun(0, {
        state: "failed",
        summary: summary({ detail: "turn: provider_error: 402 from llm.internal", failure }),
      }),
      true,
    );

  it.each([
    ["provider_out_of_credit", "account is out of credit"],
    ["provider_unavailable", "didn't respond"],
    ["timed_out", "ran out of time"],
    ["interrupted", "was interrupted"],
    ["other", "stopped before it finished"],
    [undefined, "stopped before it finished"],
  ] as const)("class %s reads as one fixed sentence, never the error text", (failure, words) => {
    expect(String(failed(failure).detail)).toContain(words);
    expect(String(failed(failure).detail)).not.toContain("llm.internal");
  });

  it("the shared line counts only the stopped rows among all of them", () => {
    const running = analysisLine(gt, withRun(0, { state: "running" }), true);
    const stopped = failed("timed_out");
    expect(String(sharedAnalysis(gt, [stopped, running, stopped])?.text)).toBe(
      "2 of 3 analyses stopped before they finished. They ran out of time. Run them again to continue.",
    );
  });
});

describe("openedLaterText", () => {
  it.each([
    [14, null],
    [15, "Incident opened 15 minutes later"],
    [3 * 1440 + 19 * 60, "Incident opened 3 days 19 hr later"],
  ])("a %i-minute gap after the first signal", (gapMin, text) => {
    const created = item(0).incident.created_at;
    const late = {
      ...item(0),
      finding: { ...item(0).finding, first_seen_at: created - gapMin * 60e6 },
    };
    expect(openedLaterText(gt, "en-US", late)).toBe(text);
  });
});
