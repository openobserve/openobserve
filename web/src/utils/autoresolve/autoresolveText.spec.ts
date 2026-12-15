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
import {
  isTerminalRunState,
  type AutoResolvePlan,
  type AutoResolveRun,
  type AutoResolveRunState,
  type AutoResolveSavedTrigger,
} from "@/services/autoresolve";
import {
  autoresolveOption,
  autoresolveRun,
  autoresolveStep,
} from "@/test/unit/fixtures/autoresolveRun";
import { RCA_T0, rcaStep, rcaThread, rcaToolCall, sec } from "@/test/unit/fixtures/rcaThread";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import {
  AUTORESOLVE_STAGES,
  addableConnection,
  approversSentence,
  asksVerdict,
  autoresolveDuration,
  autoresolveWhen,
  canUseSentence,
  changedSinceText,
  connectionsSentence,
  investigationSummary,
  namesSentence,
  nameFromGoal,
  needsText,
  removedChips,
  runConnections,
  savedImpactText,
  savedRunsWhen,
  shownRunState,
  skippedStages,
  stageIndexFor,
  stepResultView,
  theMcps,
  turnLine,
} from "./autoresolveText";

const NAMES = ["Ana", "Ben", "Cy", "Dee", "Eve", "Fay", "Gus", "Hal", "Ida", "Jo"];
const removedLast = (names: string[], t: typeof gt) =>
  connectionsSentence(
    names.map((name, i) => ({ id: `c${i}`, name, removed: i === names.length - 1 })),
    t,
  );
const LONG_TEXT = Array.from({ length: 7 }, (_, i) => `line ${i + 1}`).join("\n");
const LONG_JSON = JSON.stringify(Array.from({ length: 25 }, (_, i) => i));

describe("autoresolveText", () => {
  it.each([
    ["namesSentence", 0, namesSentence, ""],
    ["namesSentence", 1, namesSentence, "Ana"],
    // en-US Intl.ListFormat keeps the serial comma.
    ["namesSentence", 3, namesSentence, "Ana, Ben, and Cy"],
    ["namesSentence", 10, namesSentence, "Ana, Ben, Cy, and 7 more"],
    ["canUseSentence", 1, canUseSentence, "the Ana MCP and OpenObserve data"],
    ["canUseSentence", 3, canUseSentence, "the Ana, Ben, and Cy MCPs, and OpenObserve data"],
    [
      "canUseSentence",
      7,
      canUseSentence,
      "the Ana, Ben, Cy, and 4 more MCPs, and OpenObserve data",
    ],
    ["theMcps", 0, theMcps, ""],
    ["theMcps", 1, theMcps, "the Ana MCP"],
    ["theMcps", 4, theMcps, "the Ana, Ben, Cy, and Dee MCPs"],
    ["theMcps", 10, theMcps, "the Ana, Ben, Cy, and 7 more MCPs"],
    ["connectionsSentence", 3, removedLast, "Cy (removed), Ana, and Ben"],
  ])("%s reads well for %i names", (_name, count, sentence, expected) => {
    expect(sentence(NAMES.slice(0, count), gt)).toBe(expected);
  });

  it.each([
    [1, ["Ana"], null],
    [3, ["Ana", "Ben", "Cy"], null],
    [6, ["Ana", "Ben"], 4],
  ])("removedChips folds %i removed connections into a few chips", (count, shown, folded) => {
    const more = folded
      ? gt("autoresolve.connection.moreRemoved", { count: folded }, folded)
      : null;
    expect(removedChips(NAMES.slice(0, count), gt)).toEqual({ shown, more });
  });

  const K8S = { id: "c-k8s", name: "Cluster" };
  const PLANNED = autoresolveRun({
    plan: {
      fingerprint: "fp",
      options: [autoresolveOption({ steps: [autoresolveStep({ connection: K8S })] })],
      omitted_count: 0,
      omitted_reason: null,
      missing_capability: null,
    },
  });
  it.each([
    ["an older run lists its plan's", PLANNED, [], [{ ...K8S, removed: false }]],
    [
      "a run lists the ones it was started with, a refused approval marking one removed",
      {
        ...PLANNED,
        connections: [
          { id: "c-git", name: "Code host" },
          { ...K8S, removed: true },
        ],
      },
      ["c-git"],
      [
        { id: "c-git", name: "Code host", removed: true },
        { ...K8S, removed: true },
      ],
    ],
  ])("runConnections: %s", (_case, run, removedIds, expected) => {
    expect(runConnections(run, new Set(removedIds))).toEqual(expected);
  });

  const role = (name: string) => ({ kind: "role" as const, name });
  const ADMINS = { kind: "org_admins" as const, name: "Org admins" };
  const ROLES = Array.from({ length: 12 }, (_, i) => role(`r${i + 1}`));
  it.each([
    ["nobody", [], ""],
    ["one role", [role("sre")], "Role sre"],
    ["roles only", [role("sre"), role("platform")], "Roles sre and platform"],
    [
      "roles, a group and org admins",
      [role("sre"), role("platform"), { kind: "group" as const, name: "oncall" }, ADMINS],
      "Roles sre and platform; group oncall; Org admins",
    ],
    ["org admins only", [ADMINS], "Org admins"],
    [
      "the same role from two connections",
      [role("sre"), ADMINS, role("sre"), ADMINS],
      "Role sre; Org admins",
    ],
    ["12 roles", [...ROLES, ADMINS], "Roles r1, r2, r3, and 9 more; Org admins"],
  ])("approversSentence names %s by kind", (_case, approvers, expected) => {
    expect(approversSentence(approvers, gt)).toBe(expected);
  });

  it.each<[AutoResolveRunState, number]>([
    ["waiting_analysis", 0],
    ["investigating", 0],
    ["waiting_approval", 1],
    ["proceeding", 2],
    ["checking", 3],
    ["worked", 4],
    ["no_change", 4],
    ["worse", 4],
    ["declined", 4],
    ["lapsed", 4],
    ["step_failed", 4],
    ["outcome_unknown", 4],
    ["failed", 4],
  ])("stageIndexFor maps every run state to a stage (%s)", (state, index) => {
    expect(stageIndexFor(state)).toBe(index);
    expect(AUTORESOLVE_STAGES[index]).toBeDefined();
  });

  const PODS = "checkout restarted: 3/3 pods ready";
  const CUT = '{"content":[{"type":"te';
  it.each([
    ["text", PODS, ["text", PODS, PODS, false]],
    [
      "a JSON object",
      '{"pods":3, "ready":true}',
      ["json", '{\n  "pods": 3,\n  "ready": true\n}', '{"pods":3,"ready":true}', false],
    ],
    ["empty", "  ", null],
    // A text result's toggle comes from the cut measured on screen, not from a count.
    ["text past the line cap", LONG_TEXT, ["text", LONG_TEXT, "line 1…", false]],
    [
      "JSON past the line cap",
      LONG_JSON,
      ["json", JSON.stringify(JSON.parse(LONG_JSON), null, 2), LONG_JSON, true],
    ],
    [
      "one line past the evidence cap",
      "x".repeat(130),
      ["text", "x".repeat(130), `${"x".repeat(119)}…`, false],
    ],
    ["a cut JSON prefix", CUT, ["text", CUT, CUT, false]],
  ])("stepResultView reads %s", (_case, summary, expected) => {
    const view = stepResultView(summary);
    expect(view && [view.kind, view.text, view.line, view.long]).toEqual(expected);
  });

  const GUARD = "Not run: this call changes something. Add it as a step to submit_plan.";
  const call = (id: string, at: number, extra = {}) =>
    rcaToolCall({
      call_id: id,
      tool: id,
      started_at: RCA_T0 + sec(at),
      duration_ms: 1_000,
      ...extra,
    });
  const prompt = (at: number) => ({ at: RCA_T0 + sec(at), text: "Proceed.", steer_id: null });
  const PLAN = {
    options: [{ steps: [{ tool: "scale_up", connection: { id: "c-k8s", name: "Cluster" } }] }],
  } as unknown as AutoResolvePlan;
  // The header count and the "Investigated" list both read `steps`, so they cannot disagree.
  it.each([
    [
      "the held flag without planned_at_us, not the guard's wording",
      [
        call("read_status", 2),
        call("restart_service", 8, { held: true }),
        call("worded", 9, { error: GUARD }),
        call("exec", 300),
      ],
      [prompt(200)],
      null,
      [
        3,
        sec(10),
        [{ tool: "restart_service", connection: null }],
        ["read_status", "restart_service", "worded"],
      ],
    ],
    [
      "held flags in a replan turn, named with their connection",
      [
        call("read_status", 2),
        call("restart_service", 8, { held: true }),
        call("exec", 250),
        call("o2_scale_up", 320, { held: true }),
        call("worded", 330, { error: GUARD, held: false }),
      ],
      [prompt(200), prompt(300)],
      sec(400),
      // Without the earlier plans the first turn ends at the first prompt; the replan's turn is kept.
      [
        4,
        sec(9) + sec(100),
        [{ tool: "scale_up", connection: "Cluster" }],
        ["read_status", "restart_service", "o2_scale_up", "worded"],
      ],
    ],
    [
      "planned_at_us ending the first turn",
      [call("read_status", 2), call("read_logs", 8)],
      [],
      sec(30),
      [2, sec(30), [], ["read_status", "read_logs"]],
    ],
  ])("investigationSummary reads %s", (_case, calls, prompts, plannedAfter, expected) => {
    const thread = rcaThread({
      active: false,
      steps: [rcaStep({ tool_calls: calls })],
      user_messages: prompts,
    });
    const summary = investigationSummary({
      thread,
      created_at_us: RCA_T0,
      planned_at_us: plannedAfter === null ? null : RCA_T0 + plannedAfter,
      plan: PLAN,
    });
    const listed = summary.passes.flatMap((p) =>
      p.steps.flatMap((s) => s.tool_calls.map((c) => c.call_id)),
    );
    expect([summary.calls, summary.durationUs, summary.held, listed]).toEqual(expected);
  });

  it("investigationSummary keeps every planning turn of the plan history, not the proceeding between", () => {
    const planned = (revision: number, at: number) => ({
      revision,
      planned_at_us: RCA_T0 + sec(at),
      cause: null,
      band: null,
      missing_capability: null,
      options: [],
    });
    const thread = rcaThread({
      active: false,
      steps: [
        rcaStep({ index: 1, tool_calls: [call("read_logs", 2)] }),
        rcaStep({ index: 2, started_at: RCA_T0 + sec(130), tool_calls: [call("apply_fix", 130)] }),
        // The replan's first call lands on the proceeding turn's step.
        rcaStep({ index: 3, started_at: RCA_T0 + sec(140), tool_calls: [call("read_again", 210)] }),
      ],
      user_messages: [prompt(120), prompt(200)],
    });
    const summary = investigationSummary({
      thread,
      created_at_us: RCA_T0,
      planned_at_us: RCA_T0 + sec(300),
      plan: PLAN,
      plan_history: [planned(1, 100), planned(2, 300)],
    });

    expect(
      summary.passes.map((p) => [
        p.startUs - RCA_T0,
        p.steps.map((s) => s.index),
        p.calls,
        p.durationUs,
      ]),
    ).toEqual([
      [0, [1], 1, sec(100)],
      [sec(200), [3], 1, sec(100)],
    ]);
    expect([summary.calls, summary.durationUs]).toEqual([2, sec(200)]);
  });

  it("investigationSummary starts a pass at the correction, never at o2-ai's own re-prompt", () => {
    const planned = (revision: number, at: number) => ({
      revision,
      planned_at_us: RCA_T0 + sec(at),
      cause: null,
      band: null,
      missing_capability: null,
      options: [],
    });
    const thread = rcaThread({
      active: false,
      steps: [
        rcaStep({ index: 1, tool_calls: [call("read_logs", 2), call("read_metrics", 60)] }),
        rcaStep({ index: 2, started_at: RCA_T0 + sec(220), tool_calls: [call("read_again", 220)] }),
      ],
      // 50 and 250: o2-ai asking again inside a turn; 200: the correction's replan.
      user_messages: [prompt(50), prompt(200), prompt(250)],
    });
    const corrected = { created_at_us: RCA_T0 + sec(200) } as AutoResolveRun["corrections"][number];
    const summary = investigationSummary({
      thread,
      created_at_us: RCA_T0,
      planned_at_us: RCA_T0 + sec(300),
      plan: PLAN,
      plan_history: [planned(1, 100), planned(2, 300)],
      corrections: [corrected],
    });

    expect(summary.passes.map((p) => [p.startUs - RCA_T0, p.calls])).toEqual([
      [0, 2],
      [sec(200), 1],
    ]);
  });

  it.each([
    ["needs postgres: end session 4211", "This fix needs the postgres MCP: end session 4211"],
    ["No connected tool can restart the host.", null],
  ])("needsText words %s for people", (text, expected) => {
    expect(needsText(text, gt)).toBe(expected);
  });

  const verdict = (v: "fixed" | "not_fixed", revision: number) => ({
    verdict: v,
    note: null,
    by: "lead@example.com",
    at_us: RCA_T0,
    revision,
  });
  it.each<[string, Partial<AutoResolveRun>, string, boolean]>([
    ["an approver on a worked run", { state: "worked" }, "bob@example.com", true],
    [
      "the requester, typed another way",
      { state: "worked", can_approve: false },
      " Ana@Example.com ",
      true,
    ],
    [
      "someone who may not decide",
      { state: "worked", can_approve: false },
      "bob@example.com",
      false,
    ],
    ["an approver on a run that made it worse", { state: "worse" }, "", true],
    ["an approver on a waiting run", { state: "waiting_approval" }, "", false],
    [
      "this revision's Didn't fix it",
      { state: "worked", person_verdict: verdict("not_fixed", 1) },
      "",
      false,
    ],
    ["this revision's Fixed", { state: "worked", person_verdict: verdict("fixed", 1) }, "", true],
    [
      "an earlier revision's verdict",
      { state: "worked", revision: 2, person_verdict: verdict("not_fixed", 1) },
      "",
      true,
    ],
  ])("asksVerdict for %s", (_case, overrides, email, expected) => {
    expect(asksVerdict(autoresolveRun(overrides), email)).toBe(expected);
  });

  const MISSING = {
    name: "postgres",
    connection_id: "c-pg",
    action: "end session 4211",
    can_add: true,
    cannot_add_reason: null,
  };
  const NEEDS_PLAN = { ...(PLANNED.plan as AutoResolvePlan), missing_connection: MISSING };
  const RAN = autoresolveStep({ state: "done", consumed_at_us: RCA_T0 });
  it.each<[string, Partial<AutoResolveRun>, boolean]>([
    ["a waiting run", { state: "waiting_approval" }, true],
    ["a run a no-option plan ended", { state: "no_change", steps: [] }, true],
    ["a waiting run past its deadline", { approval_deadline_us: RCA_T0 - 1 }, false],
    ["a no-change run whose step ran", { state: "no_change", steps: [RAN] }, false],
    [
      "a no-change run whose step was approved but not yet called",
      { state: "no_change", steps: [autoresolveStep({ state: "approved", consumed_at_us: null })] },
      false,
    ],
    ["a worked run", { state: "worked", steps: [RAN] }, false],
  ])("addableConnection offers the connection on %s", (_case, overrides, offered) => {
    const run = autoresolveRun({ plan: NEEDS_PLAN, ...overrides });
    expect(addableConnection(run, RCA_T0)).toEqual(offered ? MISSING : null);
  });

  it.each<[string, Partial<AutoResolveRun>, string]>([
    ["a run the server marks no MCP can fix", { state: "no_change", cant_fix: true }, "cant_fix"],
    [
      "a run whose change was no longer needed",
      { state: "no_change", no_longer_needed: true },
      "not_needed",
    ],
    ["any other run", { state: "no_change", cant_fix: false }, "no_change"],
  ])("shownRunState for %s", (_case, overrides, expected) => {
    expect(shownRunState(autoresolveRun(overrides))).toBe(expected);
  });

  const changed = (connection: string, run_id: string) => ({ connection, run_id, at_us: RCA_T0 });
  it.each<[string, ReturnType<typeof changed>[], string[]]>([
    ["no other run", [], []],
    ["one run on one MCP", [changed("pg", "r2")], ["Another run changed the pg MCP"]],
    [
      "one run on two MCPs",
      [changed("pg", "r2"), changed("redis", "r2")],
      ["Another run changed the pg and redis MCPs"],
    ],
    [
      "two runs on one MCP",
      [changed("pg", "r3"), changed("pg", "r2")],
      ["2 other runs changed the pg MCP"],
    ],
  ])("changedSinceText for %s", (_case, changes, parts) => {
    const text = changedSinceText(changes, gt);
    expect(text === "").toBe(!parts.length);
    for (const part of parts) expect(text).toContain(part);
  });

  const UNASKED = { approval_deadline_us: null };
  const RAN_ON = { approved_at_us: RCA_T0, approval_deadline_us: null, steps: [RAN] };
  const ALL = ["ask", "proceed", "check"];
  it.each<[string, Partial<AutoResolveRun>, string[]]>([
    ["a worked run", { state: "worked", ...RAN_ON }, []],
    ["a no-change run whose check ran", { state: "no_change", ...RAN_ON }, []],
    ["a run no MCP can fix", { state: "no_change", ...UNASKED }, ALL],
    ["a declined run", { state: "declined", ...UNASKED }, ["proceed", "check"]],
    ["a wait cancelled before any plan", { state: "declined", plan: null, ...UNASKED }, ALL],
    ["a lapsed run", { state: "lapsed" }, ["proceed", "check"]],
    ["a run whose step failed", { state: "step_failed", ...RAN_ON }, ["check"]],
    ["a run that failed before its plan", { state: "failed", ...UNASKED }, ALL],
    ["a waiting run", { state: "waiting_approval" }, []],
  ])("skippedStages for %s", (_case, overrides, expected) => {
    expect(skippedStages(autoresolveRun(overrides))).toEqual(expected);
  });

  const DEC_1_1048 = Date.UTC(2026, 11, 1, 10, 48) * 1000;
  it.each([
    ["today as the time only", DEC_1_1048 - sec(3600), { text: "10:48", today: true }],
    ["another day with its date", DEC_1_1048 - sec(86_400), { text: "Dec 1, 10:48", today: false }],
  ])("autoresolveWhen shows a deadline %s", (_case, nowUs, expected) => {
    expect(autoresolveWhen(DEC_1_1048, nowUs, "en-US", "UTC")).toEqual(expected);
  });

  it.each([
    [sec(40.9), "40 s"],
    [sec(80), "1 min 20 s"],
    [sec(120), "2 min"],
    [sec(3929), "1 h 5 min"],
  ])("autoresolveDuration reads %i µs as %s", (us, expected) => {
    expect(autoresolveDuration(us, gt)).toBe(expected);
  });

  // A slow tool is not a silent model; a call an earlier turn left open does not count.
  it.each([
    ["61 s with no output and no step running", "done", null, 61, true, "1 min"],
    ["150 s, in whole minutes", "done", null, 150, true, "2 min"],
    ["59 s", "done", null, 59, false, "Proceeding for 59 s"],
    ["a running step", "running", null, 150, false, "Proceeding for 2 min 30 s"],
    ["a read call running this turn", "done", sec(10), 150, false, "Proceeding for 2 min 30 s"],
    ["a call left open before this turn", "done", -sec(10), 150, true, "2 min"],
  ] as const)(
    "turnLine says the AI model went quiet after %s",
    (_c, step, callAt, quiet, silent, text) => {
      const call = rcaToolCall({ status: "running", started_at: RCA_T0 + (callAt ?? 0) });
      const run = autoresolveRun({
        state: "proceeding",
        steps: [autoresolveStep({ state: step, consumed_at_us: RCA_T0 })],
        thread: rcaThread({ steps: callAt === null ? [] : [rcaStep({ tool_calls: [call] })] }),
        turn: {
          started_at_us: RCA_T0,
          deadline_us: RCA_T0 + sec(900),
          last_output_us: RCA_T0,
          check_retry: false,
        },
      });
      const line = turnLine(run, RCA_T0 + sec(quiet), gt);
      expect(line.silent).toBe(silent);
      expect(line.text).toContain(text);
    },
  );

  it.each([
    ["a thread step is live", null, false],
    ["every thread step ended", RCA_T0 + sec(20), true],
  ] as const)("turnLine leaves the spinner to the thread when %s", (_c, endedAt, spinner) => {
    const run = autoresolveRun({
      state: "investigating",
      thread: rcaThread({ steps: [rcaStep({ ended_at: endedAt })] }),
      turn: {
        started_at_us: RCA_T0,
        deadline_us: RCA_T0 + sec(900),
        last_output_us: RCA_T0,
        check_retry: false,
      },
    });
    expect(turnLine(run, RCA_T0 + sec(30), gt).spinner).toBe(spinner);
  });

  it.each([
    ["a short goal is the name, on one line", "  Fix the\n checkout  ", [], "Fix the checkout"],
    [
      "a long goal is cut at a word, without the comma it ended on",
      `${"a".repeat(60)}, ${"b".repeat(50)}`,
      [],
      "a".repeat(60),
    ],
    ["one word past the limit is cut to it", "x".repeat(120), [], "x".repeat(100)],
    ["a taken name gets the next free number", "Fix it", ["Fix it", "Fix it 2"], "Fix it 3"],
    ["a name is taken only by the same letters", "Fix it", ["fix it"], "Fix it"],
    [
      "a number makes room for itself at a word",
      `${"a".repeat(48)} ${"b".repeat(51)}`,
      [`${"a".repeat(48)} ${"b".repeat(51)}`],
      `${"a".repeat(48)} 2`,
    ],
    [
      "a number on one long word keeps the name at the limit",
      "x".repeat(120),
      ["x".repeat(100)],
      `${"x".repeat(98)} 2`,
    ],
  ])("nameFromGoal: %s", (_case, goal, taken, name) => {
    expect(nameFromGoal(goal, taken)).toBe(name);
    expect(name.length).toBeLessThanOrEqual(100);
  });

  it("a run that waits for the incident's analysis is live and has skipped no stage", () => {
    const run = autoresolveRun({ state: "waiting_analysis", plan: null });

    expect(isTerminalRunState(run.state)).toBe(false);
    expect(skippedStages(run)).toEqual([]);
    expect(shownRunState(run)).toBe("waiting_analysis");
  });

  const unseen = (id: string, kind: "alert" | "incident" = "alert") =>
    autoresolveSavedTrigger({
      id: `t-${id}-${kind}`,
      kind,
      alert_id: id,
      alert_name: null,
      alert_enabled: null,
      alert_hidden: true,
    });

  describe("savedImpactText", () => {
    const CLUSTER = { id: "c-k8s", name: "Cluster" };
    const GIT = { id: "c-git", name: "github" };
    const ARGO = { id: "c-argo", name: "argocd-prod" };
    const link = (alert: string | null, id: string, kind: "alert" | "incident" = "alert") =>
      autoresolveSavedTrigger({ id: `t-${id}-${kind}`, kind, alert_id: id, alert_name: alert });
    const TWO = [
      link("payments-5xx-rate", "a1"),
      link("payments-5xx-rate", "a1", "incident"),
      link("payments-latency-p99", "a2"),
    ];
    const saved = (triggers = TWO) =>
      autoresolveSaved({
        name: "Fix payments",
        goal: "Restart the pods",
        connections: [CLUSTER, GIT],
        triggers,
      });
    const SAME = { name: "Fix payments", goal: "Restart the pods", connections: [CLUSTER, GIT] };
    const ON_TWO = "on 2 alerts: payments-5xx-rate and payments-latency-p99. Their next runs";

    it.each<[string, Partial<typeof SAME>, string]>([
      [
        "a changed goal and an added MCP",
        { goal: "Roll back", connections: [CLUSTER, GIT, ARGO] },
        `Save changes the goal and adds argocd-prod ${ON_TWO} use the new goal and can ask to make changes through argocd-prod.`,
      ],
      [
        "a name changed with the goal, which adds no effect of its own",
        { name: "Fix it", goal: "Roll back" },
        `Save changes the name and changes the goal ${ON_TWO} use the new goal.`,
      ],
      [
        "every kind of change, in one order",
        { name: "Fix it", goal: "Roll back", connections: [ARGO] },
        `Save changes the name, changes the goal, adds argocd-prod and removes Cluster and github ${ON_TWO} use the new goal, can ask to make changes through argocd-prod and can no longer use Cluster and github.`,
      ],
    ])("says %s", (_case, edit, sentence) => {
      expect(savedImpactText(saved(), { ...SAME, ...edit }, gt)).toBe(sentence);
    });

    it.each([
      [1, "1 alert: a. Its next runs"],
      [3, "3 alerts: a, b and c. Their next runs"],
    ])("names %i alerts, leaving out a deleted one", (count, alerts) => {
      const triggers = [
        link(null, "gone"),
        ...["a", "b", "c"].slice(0, count).map((n) => link(n, n)),
      ];

      expect(savedImpactText(saved(triggers), { ...SAME, name: "Fix it" }, gt)).toBe(
        `Save changes the name on ${alerts} show the new name.`,
      );
    });

    it.each<[string, AutoResolveSavedTrigger[], string]>([
      [
        "after the names",
        [...TWO, unseen("h1")],
        "3 alerts: payments-5xx-rate, payments-latency-p99 and 1 alert you cannot see. Their next runs",
      ],
      ["alone when it is the only alert", [unseen("h1")], "1 alert you cannot see. Its next runs"],
      [
        "alone when there are several, each once",
        [unseen("h1"), unseen("h1", "incident"), unseen("h2"), link(null, "gone")],
        "2 alerts you cannot see. Their next runs",
      ],
    ])("counts the alerts the person cannot see %s", (_case, triggers, alerts) => {
      expect(savedImpactText(saved(triggers), { ...SAME, name: "Fix it" }, gt)).toBe(
        `Save changes the name on ${alerts} show the new name.`,
      );
    });

    it.each<[string, Partial<typeof SAME>, AutoResolveSavedTrigger[]]>([
      ["nothing changed", {}, TWO],
      [
        "only spaces were typed around the name and goal",
        { name: " Fix payments ", goal: "Restart the pods\n" },
        TWO,
      ],
      ["the same MCPs are in another order", { connections: [GIT, CLUSTER] }, TWO],
      ["no alert starts it", { goal: "Roll back" }, []],
      ["its only alert was deleted", { goal: "Roll back" }, [link(null, "gone")]],
    ])("says nothing when %s", (_case, edit, triggers) => {
      expect(savedImpactText(saved(triggers), { ...SAME, ...edit }, gt)).toBeNull();
    });
  });

  it.each<[string, AutoResolveSavedTrigger[], string]>([
    ["fires", [unseen("h1")], "An alert you cannot see fires"],
    ["fires, twice", [unseen("h1"), unseen("h2")], "2 alerts you cannot see fire"],
    [
      "fires beside a named one",
      [autoresolveSavedTrigger(), unseen("h1")],
      "Alerts fire: Gateway 5xx and 1 alert you cannot see",
    ],
    [
      "opens an incident",
      [unseen("h1", "incident")],
      "An incident opens from an alert you cannot see",
    ],
    [
      "fires beside a deleted one",
      [unseen("h1"), autoresolveSavedTrigger({ id: "t-gone", alert_name: null })],
      "An alert you cannot see fires; An alert fires, but its alert was deleted",
    ],
  ])("savedRunsWhen: an alert the person cannot see %s", (_case, triggers, said) => {
    expect(savedRunsWhen(triggers, gt)).toBe(said);
  });
});
