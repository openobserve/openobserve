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
import type {
  AutoResolvePlanTarget,
  AutoResolveResponseEntity,
  AutoResolveResponseRun,
  AutoResolveRunState,
} from "@/services/autoresolve";
import { autoresolveOption, autoresolveStep } from "@/test/unit/fixtures/autoresolveRun";
import {
  caseStateChip,
  changeStarted,
  entityStatus,
  heldBlocked,
  keepBlockingText,
  responseEvent,
  responseState,
  targetNote,
  withoutUnranApprovals,
  type CaseStateChip,
  type EntityTone,
  type ResponseState,
} from "./responseText";

const run = (state: AutoResolveRunState, live: boolean) =>
  ({ run_id: state, state, live }) as AutoResolveResponseRun;

describe("responseState", () => {
  it.each<[string, AutoResolveResponseRun[], ResponseState | null]>([
    ["no runs", [], null],
    [
      "a live run waiting outranks a running one",
      [run("running", true), run("waiting_approval", true)],
      "needs_approval",
    ],
    ["a live run", [run("planning", true)], "running"],
    ["the newest run failed", [run("step_failed", false), run("resolved", false)], "failed"],
    ["an older failure is history", [run("resolved", false), run("failed", false)], null],
  ])("%s", (_name, runs, expected) => {
    expect(responseState(runs)).toBe(expected);
  });
});

describe("caseStateChip", () => {
  it.each<["running" | "failed" | null, ResponseState | null, CaseStateChip | null]>([
    ["failed", "failed", "responseFailed"],
    ["failed", "needs_approval", "analysisFailed"],
    ["running", "needs_approval", "needsApproval"],
    ["running", "running", "responseRunning"],
    ["running", null, "analyzing"],
    [null, null, null],
  ])("analysis %s, response %s → %s", (analysis, response, expected) => {
    expect(caseStateChip(analysis, response)).toBe(expected);
  });
});

describe("keepBlockingText", () => {
  it.each<[string, string | null, string, string | null]>([
    [
      "the plan's verb",
      "ip",
      "Block 203.0.113.7 at the edge firewall",
      "Also block new IPs the same way on any open case, without asking",
    ],
    [
      "a generic verb and noun",
      "process",
      "203.0.113.7: cut off",
      "Also handle new addresses and users the same way on any open case, without asking",
    ],
    ["no checkbox when not offered", null, "Block 203.0.113.7", null],
  ])("%s", (_name, kind, title, expected) => {
    const option = autoresolveOption({
      title,
      keep_blocking: kind,
      steps: [autoresolveStep({ connection: { id: "c1", name: "Edge firewall" } })],
    });
    const text = keepBlockingText(option, gt);
    expect(text?.label ?? null).toBe(expected);
    if (text) expect(text.hint).toBe("Same Edge firewall tool and target · until you stop it");
  });
});

describe("entityStatus for an entity another case holds", () => {
  // Only a confirmed block says blocked; an unfinished run says how far it got.
  it.each<[string | null, string, EntityTone, boolean]>([
    ["blocked", "Blocked in case Path traversal", "neutral", true],
    ["proposed", "Being handled in case Path traversal · waiting for approval", "warning", false],
    ["submitted", "Being handled in case Path traversal · change submitted", "neutral", false],
    ["planning", "Being handled in case Path traversal · planning", "neutral", false],
    [null, "Being handled in case Path traversal", "neutral", false],
  ])("held as %s", (held_status, text, tone, blocked) => {
    const entity = {
      kind: "ip",
      value: "10.0.0.2",
      status: "elsewhere",
      run_id: "r1",
      home_incident_id: "c1",
      home_title: "Path traversal",
      at_us: 0,
      allowlist: null,
      held_status,
    } as AutoResolveResponseEntity;
    const status = entityStatus(entity, gt, 0);
    expect([status.text, status.tone, heldBlocked(entity)]).toEqual([text, tone, blocked]);
  });
});

describe("changeStarted", () => {
  it.each<[string, string[], boolean]>([
    ["no change step", [], false],
    ["change steps that never ran", ["not_run", "superseded", "held", "approved"], false],
    ["a change step that ran and failed", ["failed"], true],
    ["a change whose outcome is unknown", ["outcome_unknown"], true],
  ])("%s", (_name, states, expected) => {
    const steps = [
      { kind: "read", state: "failed" },
      ...states.map((state) => ({ kind: "change", state })),
    ];
    expect(changeStarted(steps)).toBe(expected);
  });
});

describe("responseEvent", () => {
  const ips = [{ kind: "ip", value: "203.0.113.7" }];
  it.each<[string, { type: string; data: unknown }, string, string, string?]>([
    ["proposed", { type: "autoresolve_proposed", data: { entities: ips } }, "proposed", "warning"],
    [
      "approved by hand",
      { type: "autoresolve_decided", data: { approved: true, by: "ana" } },
      "approved",
      "success",
    ],
    [
      "approved under a standing approval",
      {
        type: "autoresolve_decided",
        data: { approved: true, by: "ana", reason: "standing_approval" },
      },
      "autoApproved",
      "success",
    ],
    [
      "declined on close",
      { type: "autoresolve_decided", data: { approved: false, reason: "case_closed" } },
      "caseClosed",
      "neutral",
    ],
    [
      "lapsed",
      { type: "autoresolve_decided", data: { approved: false, reason: "lapsed" } },
      "lapsed",
      "neutral",
    ],
    [
      "declined by hand",
      { type: "autoresolve_decided", data: { approved: false, by: "ben" } },
      "declined",
      "neutral",
    ],
    [
      "declined by hand with a reason",
      {
        type: "autoresolve_decided",
        data: { approved: false, by: "ben", reason: " Partner scan " },
      },
      "declined",
      "neutral",
      "Partner scan",
    ],
    [
      "automatic blocking stopped",
      {
        type: "autoresolve_decided",
        data: { approved: false, by: "ana", reason: "standing_stopped" },
      },
      "stopped",
      "neutral",
    ],
    [
      "skipped on an allowlist",
      {
        type: "autoresolve_ended",
        data: { verdict: "skipped", entities: ips, allowlist: "Office" },
      },
      "skipped",
      "neutral",
    ],
    [
      "failed",
      { type: "autoresolve_ended", data: { verdict: "step_failed", entities: ips } },
      "failed",
      "error",
    ],
    [
      "failed without entities",
      { type: "autoresolve_ended", data: { verdict: "failed" } },
      "failedNone",
      "error",
    ],
    [
      "worked",
      { type: "autoresolve_ended", data: { verdict: "worked", entities: ips } },
      "worked",
      "success",
    ],
  ])("%s", (_name, event, leaf, tone, reason) => {
    const out = responseEvent(event);
    expect([out.key, out.tone, out.reason]).toEqual([
      `autoresolve.response.event.${leaf}`,
      tone,
      reason,
    ]);
  });

  it("leaves out a standing approval only when its run's end says no change step started", () => {
    const decided = (run_id: string) => ({
      type: "autoresolve_decided",
      data: { run_id, approved: true, by: "ana", reason: "standing_approval" },
    });
    const ended = (run_id: string, verdict: string, change_started?: boolean) => ({
      type: "autoresolve_ended",
      data: { run_id, verdict, change_started },
    });
    const events = [
      decided("unran"),
      ended("unran", "failed", false),
      decided("ran"),
      ended("ran", "failed", true),
      decided("older"),
      ended("older", "failed"),
    ];
    expect(withoutUnranApprovals(events)).toEqual(events.slice(1));
  });

  it("carries the run id and entities a timeline's second line names", () => {
    const out = responseEvent({
      type: "autoresolve_proposed",
      data: { run_id: "r1", entities: [{ kind: "ip", value: "10.0.0.1" }] },
    });
    expect([out.runId, out.entities]).toEqual(["r1", [{ kind: "ip", value: "10.0.0.1" }]]);
  });
});

describe("targetNote", () => {
  const target = (state: AutoResolvePlanTarget["state"]): AutoResolvePlanTarget => ({
    kind: "ip",
    value: "203.0.113.31",
    state,
    allowlist: state === "allowlisted" ? "Office" : null,
    incident_id: "c2",
    incident_title: "Web attack",
  });
  it.each<[AutoResolvePlanTarget["state"], string | null, EntityTone | null]>([
    ["own", null, null],
    ["declined", "Declined by a person", "warning"],
    ["unblocked", "Unblocked by a person", "warning"],
    ["allowlisted", "On allowlist Office", "warning"],
    ["elsewhere", "Held in case Web attack", "warning"],
    ["blocked", "Already blocked in case Web attack", "neutral"],
    ["other", "Not one this run was given", "neutral"],
  ])("%s", (state, text, tone) => {
    const note = targetNote(target(state), gt);
    expect(note && [note.text, note.tone]).toEqual(text && [text, tone]);
  });
});
