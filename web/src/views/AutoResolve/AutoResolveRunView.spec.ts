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

import { afterEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { axiosReply } from "@/test/unit/helpers/mockService";
import type { AutoResolveOutcome, AutoResolveRun } from "@/services/autoresolve";
import type { RcaToolCall } from "@/services/incidents";
import {
  autoresolveOption,
  autoresolveRun,
  autoresolveStep,
} from "@/test/unit/fixtures/autoresolveRun";
import {
  RCA_T0,
  rcaEvidenceEntry,
  rcaHypothesis,
  rcaStep,
  rcaThread,
  rcaToolCall,
  sec,
} from "@/test/unit/fixtures/rcaThread";

for (const [name, path] of [
  ["autoresolve", "/autoresolve"],
  ["aiToolsets", "/ai_toolsets"],
]) {
  if (!router.hasRoute(name)) {
    router.addRoute({ name, path, component: { render: () => null } });
  }
}

const shown = ref<AutoResolveRun | null>(null);
// What the server answers when the page reads the run again after an action.
const nextRead = ref<AutoResolveRun | null>(null);
vi.mock("@/composables/useAutoResolveRun", () => ({
  useAutoResolveRun: () => ({
    run: shown,
    live: ref(false),
    reconnecting: ref(false),
    error: ref(null),
    errorStatus: ref(null),
    refresh: vi.fn(() => {
      if (nextRead.value) shown.value = nextRead.value;
      return Promise.resolve();
    }),
    retry: vi.fn(),
  }),
}));

// vi.mock is hoisted above the imports, so its factory has to load the helper itself.
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { declineRun: vi.fn() } });
});

import autoresolve from "@/services/autoresolve";
import { autoresolveRefusal } from "@/test/unit/helpers/alertAutoResolve";
import AutoResolveRunView from "./AutoResolveRunView.vue";

const service = vi.mocked(autoresolve);

const PageLayoutStub = {
  props: ["title", "subtitle", "back", "icon"],
  template: "<div><slot name='title-trail' /><slot name='actions' /><slot /></div>",
};

const call = (id: string, at: number) =>
  rcaToolCall({ call_id: id, tool: id, started_at: RCA_T0 + sec(at), duration_ms: 1_000 });
const planned = (revision: number, at: number, titles: [string, "high" | "medium"][]) => ({
  revision,
  planned_at_us: RCA_T0 + sec(at),
  cause: `Cause of plan ${revision}`,
  band: "medium" as const,
  missing_capability: null,
  options: titles.map(([title, band], i) => ({ id: `o${i}`, title, band, partial_fix: null })),
});

// Plan 1, a wrong-cause correction on Revert, then plan 2 from a second investigation.
const corrected = (): AutoResolveRun =>
  autoresolveRun({
    revision: 2,
    planned_at_us: RCA_T0 + sec(300),
    plan: {
      ...autoresolveRun().plan!,
      fingerprint: "fp-2",
      options: [autoresolveOption({ title: "Scale up", band: "high" })],
      cause: "Cause of plan 2",
      band: "medium",
    },
    plan_history: [
      planned(1, 100, [
        ["Revert", "high"],
        ["Patch directly", "medium"],
      ]),
      planned(2, 300, [["Scale up", "high"]]),
    ],
    corrections: [
      {
        id: "cor-1",
        kind: "wrong_cause",
        note: "The timeout is fine.",
        created_by: "lead@example.com",
        created_at_us: RCA_T0 + sec(150),
        remembered: false,
        option_title: "Revert",
        revision: 1,
      },
    ],
    thread: rcaThread({
      active: false,
      steps: [
        rcaStep({ index: 1, tool_calls: [call("read_logs", 2)] }),
        rcaStep({ index: 2, started_at: RCA_T0 + sec(210), tool_calls: [call("read_pods", 210)] }),
      ],
      user_messages: [{ at: RCA_T0 + sec(200), text: "Plan again.", steer_id: null }],
    }),
  });

let wrapper: VueWrapper | undefined;
const mountView = (run: AutoResolveRun) => {
  shown.value = run;
  wrapper = mount(AutoResolveRunView, {
    global: {
      plugins: [i18n, store, router],
      provide: { store },
      stubs: { OPageLayout: PageLayoutStub },
    },
  });
  return wrapper;
};

afterEach(() => {
  wrapper?.unmount();
  shown.value = null;
  nextRead.value = null;
});

describe("AutoResolveRunView", () => {
  it("the This run panel holds the timeline: each investigation, plan and correction in order", () => {
    const w = mountView(corrected());

    expect(w.find('[data-test="autoresolve-run-evidence"]').exists()).toBe(false);
    const goal = w.find('[data-test="autoresolve-run-facts"] [data-test="autoresolve-run-goal"]');
    expect(goal.text()).toBe(corrected().goal);
    const timeline = w
      .find('[data-test="autoresolve-run-facts"]')
      .find('[data-test="autoresolve-run-timeline"]');
    const items = timeline.findAll("li");
    expect(items.map((li) => li.attributes("data-test"))).toEqual([
      "autoresolve-run-timeline-started",
      "autoresolve-run-timeline-investigated",
      "autoresolve-run-timeline-plan",
      "autoresolve-run-timeline-correction",
      "autoresolve-run-timeline-investigated",
      "autoresolve-run-timeline-plan",
    ]);
    const [, firstPass, firstPlan, correction] = items;
    expect(firstPass.text()).toContain("1 call");
    expect(firstPlan.text()).toContain("Cause of plan 1");
    expect(firstPlan.text()).toContain("Revert (High)");
    expect(firstPlan.text()).toContain("Patch directly (Medium)");
    expect(correction.text()).toContain(
      "Correction sent by lead@example.com on Revert: Wrong cause",
    );
  });

  it("a plan with no option reads as no change proposed, not as a proposed plan", () => {
    const run = corrected();
    const w = mountView({
      ...run,
      plan_history: [
        { ...planned(1, 100, []), missing_capability: "needs k8s: raise the memory limit" },
        ...run.plan_history.slice(1),
      ],
    });

    const plans = w.findAll('[data-test="autoresolve-run-timeline-plan"]');
    expect(plans[0].text()).toContain(i18n.global.t("autoresolve.run.timeline.plannedNoOption"));
    expect(plans[0].text()).not.toContain(i18n.global.t("autoresolve.run.timeline.planned"));
    expect(plans[1].text()).toContain(i18n.global.t("autoresolve.run.timeline.planned"));
  });

  it("after a not-fixed replan the timeline keeps the first attempt's approval, step and end", () => {
    const first = {
      ...planned(1, 100, [["Scale up", "high"]]),
      attempt: {
        option_id: "o0",
        approved_by: "dana@example.com",
        approved_at_us: RCA_T0 + sec(120),
        steps: [
          autoresolveStep({
            id: "s-1",
            tool: "scale_service",
            state: "done",
            consumed_at_us: RCA_T0 + sec(121),
            finished_at_us: RCA_T0 + sec(122),
          }),
        ],
        state: "worked" as const,
        verdict: "worked",
        explanation: "Lag back to normal.",
        ended_at_us: RCA_T0 + sec(130),
      },
    };
    const w = mountView({
      ...corrected(),
      plan_history: [first, planned(2, 300, [["Roll back", "medium"]])],
      corrections: [
        {
          id: "cor-1",
          kind: "not_fixed",
          note: "Lag is still up.",
          created_by: "lead@example.com",
          created_at_us: RCA_T0 + sec(150),
          remembered: false,
          option_title: "Scale up",
          revision: 1,
        },
      ],
    });

    const items = w.find('[data-test="autoresolve-run-timeline"]').findAll("li");
    expect(items.map((li) => li.attributes("data-test"))).toEqual([
      "autoresolve-run-timeline-started",
      "autoresolve-run-timeline-investigated",
      "autoresolve-run-timeline-plan",
      "autoresolve-run-timeline-approved",
      "autoresolve-run-timeline-step",
      "autoresolve-run-timeline-attempt-ended",
      "autoresolve-run-timeline-correction",
      "autoresolve-run-timeline-investigated",
      "autoresolve-run-timeline-plan",
    ]);
    const text = (i: number) => items[i].text();
    expect(text(3)).toContain("dana@example.com approved Scale up");
    expect(text(5)).toContain("Ended: Worked");
    expect(text(6)).toContain("Scale up didn't fix it: Lag is still up.");
  });

  it("a declined run names who declined it: in the timeline before the end and in the Approval row", () => {
    const at = RCA_T0 + sec(400);
    const w = mountView(
      autoresolveRun({
        state: "declined",
        ended_at_us: at,
        declined_by: "ada@example.com",
        declined_at_us: at,
      }),
    );

    const kinds = w
      .find('[data-test="autoresolve-run-timeline"]')
      .findAll("li")
      .map((li) => li.attributes("data-test"));
    const declined = kinds.indexOf("autoresolve-run-timeline-declined");
    expect(declined).toBeGreaterThan(0);
    expect(declined).toBeLessThan(kinds.indexOf("autoresolve-run-timeline-ended"));
    const entry = w.find('[data-test="autoresolve-run-timeline-declined"]');
    expect(entry.text()).toContain("Declined by ada@example.com");
    const fact = w.find('[data-test="autoresolve-run-declined-fact"]');
    expect(fact.text()).toContain("Declined by");
    expect(fact.text()).toContain("ada@example.com");
  });

  it("a declined run without a recorded decliner keeps the plain Declined and gets no entry", () => {
    const at = RCA_T0 + sec(400);
    const w = mountView(autoresolveRun({ state: "declined", ended_at_us: at }));

    expect(w.find('[data-test="autoresolve-run-timeline-declined"]').exists()).toBe(false);
    expect(w.find('[data-test="autoresolve-run-declined-fact"]').exists()).toBe(false);
    expect(w.find('[data-test="autoresolve-run-facts"]').text()).toContain("Declined");
  });

  it("a replan sent without a correction shows who asked for a different plan", () => {
    const run = corrected();
    const asked = { by: "lead@example.com", at_us: RCA_T0 + sec(150) };
    const w = mountView({
      ...run,
      corrections: [],
      plan_history: [
        { ...planned(1, 100, [["Revert", "high"]]), replan: asked },
        run.plan_history[1],
      ],
    });

    const entry = w.find('[data-test="autoresolve-run-timeline-replan"]');
    expect(entry.text()).toContain("lead@example.com asked for a different plan");
  });

  it("a replan's live list holds only its own turn; earlier steps stay in Investigated", () => {
    const w = mountView({
      ...corrected(),
      state: "investigating",
      plan_history: [planned(1, 100, [["Scale up", "high"]])],
      turn: {
        started_at_us: RCA_T0 + sec(200),
        deadline_us: RCA_T0 + sec(900),
        last_output_us: RCA_T0 + sec(210),
        check_retry: false,
      },
      thread: rcaThread({
        active: true,
        steps: [
          rcaStep({ index: 1, title: "First look", tool_calls: [call("read_logs", 2)] }),
          rcaStep({
            index: 2,
            title: "Re-check before the change",
            started_at: RCA_T0 + sec(140),
            ended_at: null,
            tool_calls: [call("scale_service", 140)],
          }),
          rcaStep({
            index: 3,
            title: "Look again",
            started_at: RCA_T0 + sec(210),
            tool_calls: [call("read_pods", 210)],
          }),
        ],
      }),
    });

    const live = w.find('[data-test="autoresolve-run-investigating"]');
    expect(live.text()).toContain("Look again");
    expect(live.text()).not.toContain("Re-check before the change");
    expect(live.text()).not.toContain("First look");
    expect(w.find('[data-test="autoresolve-run-investigated"]').exists()).toBe(true);
  });

  it("Ask leads; the investigation below it holds the hypotheses, evidence and steps", async () => {
    const base = corrected();
    const w = mountView({
      ...base,
      state: "waiting_approval",
      plan: {
        ...base.plan!,
        evidence: [rcaEvidenceEntry()],
        unverified: [],
        hypotheses: [rcaHypothesis()],
      },
    });
    const main = w.find('[data-test="autoresolve-run-main"]');
    const request = main.find('[data-test="autoresolve-approval-request"]');
    const investigation = main.find('[data-test="autoresolve-run-investigated"]');
    const after = request.element.compareDocumentPosition(investigation.element);
    expect(after & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(investigation.text()).toContain("1 cited read, 1 decisive");

    await request.find('[data-test="autoresolve-approval-view-evidence"]').trigger("click");
    await flushPromises();
    expect(investigation.find('[data-test="rca-hypotheses"]').exists()).toBe(true);
    expect(investigation.find('[data-test="rca-evidence-list"]').exists()).toBe(true);
    expect(investigation.find('[data-test="autoresolve-run-investigated-steps"]').exists()).toBe(
      true,
    );
  });

  it("a low band opens the investigation on its own", () => {
    const base = corrected();
    const w = mountView({
      ...base,
      state: "waiting_approval",
      plan: {
        ...base.plan!,
        band: "low",
        evidence: [rcaEvidenceEntry({ decisive: false })],
        unverified: [],
        hypotheses: [rcaHypothesis()],
      },
    });
    const investigation = w.find('[data-test="autoresolve-run-investigated"]');
    expect(investigation.find('[data-test="rca-evidence-list"]').exists()).toBe(true);
  });

  it("a run that only started shows no timeline", () => {
    const w = mountView(
      autoresolveRun({ state: "investigating", plan: null, thread: rcaThread({ steps: [] }) }),
    );
    expect(w.find('[data-test="autoresolve-run-timeline"]').exists()).toBe(false);
  });

  it("Investigated keeps every pass up to the current plan, headed by who corrected", async () => {
    const w = mountView(corrected());
    const investigated = w.find('[data-test="autoresolve-run-investigated"]');

    expect(investigated.text()).toContain("2 calls");
    await investigated.find("button").trigger("click");
    await flushPromises();
    const heading = investigated.find('[data-test="autoresolve-run-investigated-pass"]');
    expect(heading.text()).toMatch(/^Corrected by lead@example\.com at /);
    expect(investigated.findAll('[data-test="autoresolve-run-investigated-pass"]')).toHaveLength(1);
  });

  describe("the Investigated row's icon", () => {
    const ICON =
      '[data-test="autoresolve-run-investigated"] [data-test="autoresolve-run-investigated-icon"]';
    const failed = (tool: string) =>
      rcaToolCall({ tool, status: "error", result_summary: null, error: "no session" });
    const investigated = (calls: RcaToolCall[], outcome: Partial<AutoResolveOutcome> = {}) =>
      autoresolveRun({
        state: "failed",
        plan: null,
        ended_at_us: RCA_T0 + sec(900),
        outcome: {
          verdict: null,
          prior_verdict: null,
          system_summary: "",
          explanation: null,
          error: "The run ended without a plan.",
          ...outcome,
        },
        thread: rcaThread({ active: false, steps: [rcaStep({ tool_calls: calls })] }),
      });
    const held = rcaToolCall({ tool: "ar_k8s_restart", status: "error", held: true });

    it.each([
      ["every call failed", investigated([failed("ar_wiki_ask"), failed("ar_wiki_read")]), false],
      ["every call but a held change failed", investigated([failed("ar_wiki_ask"), held]), false],
      [
        "the investigation was stopped at its time limit",
        investigated([rcaToolCall()], { investigation_timed_out: true }),
        false,
      ],
      ["one call answered", investigated([failed("ar_wiki_ask"), rcaToolCall()]), true],
      ["only a held change", investigated([held]), true],
    ] as const)("%s", (_case, run, ok) => {
      const icon = mountView(run).get(ICON);

      expect(icon.attributes("data-status")).toBe(ok ? "ok" : "failed");
      expect(icon.classes()).toContain(ok ? "text-status-positive" : "text-status-negative");
    });
  });

  it("a failed run with no verdict card names the MCP that answered no call in its notice", () => {
    const run = autoresolveRun({
      state: "failed",
      plan: null,
      ended_at_us: RCA_T0 + sec(60),
      outcome: {
        verdict: null,
        prior_verdict: null,
        system_summary: "",
        explanation: null,
        error: "The run ended without a plan",
        mcp_unreachable: true,
        mcp_unreachable_note: "Every call to the deepwiki MCP failed.",
      },
    });
    const w = mountView(run);

    expect(w.get('[data-test="autoresolve-run-notice-failed"]').text()).toContain(
      "The run ended without a plan. Every call to the deepwiki MCP failed.",
    );
    expect(w.findAll('[data-test="autoresolve-unreachable-next"]')).toHaveLength(1);
  });

  describe("an investigation that could not reach its MCP", () => {
    const said = "The hang MCP did not answer when the investigation started.";
    const ended = (state: AutoResolveRun["state"], outcome: Partial<AutoResolveOutcome>) =>
      autoresolveRun({
        state,
        plan: null,
        ended_at_us: RCA_T0 + sec(60),
        outcome: {
          verdict: null,
          prior_verdict: null,
          system_summary: "",
          explanation: null,
          error: said,
          ...outcome,
        },
      });
    const NEXT = '[data-test="autoresolve-unreachable-next"]';

    it.each([
      ["a failed run with no verdict", "failed", null],
      ["a run that ended with no change", "no_change", "no_change"],
    ] as const)("%s links to AI Toolsets and a new run", (_case, state, verdict) => {
      const w = mountView(ended(state, { verdict, mcp_unreachable: true }));

      expect(w.findAll(NEXT)).toHaveLength(1);
      expect(w.text()).toContain(said);
      expect(w.get('[data-test="autoresolve-unreachable-start-new"]').attributes("href")).toContain(
        "goal=",
      );
    });

    it.each([
      ["a failed run with no verdict", "failed", null],
      ["a run that ended with no change", "no_change", "no_change"],
    ] as const)("%s without the flag shows no next steps", (_case, state, verdict) => {
      const w = mountView(ended(state, { verdict, mcp_unreachable: false }));

      expect(w.find(NEXT).exists()).toBe(false);
    });
  });

  const waitingRun = () =>
    autoresolveRun({
      state: "waiting_analysis",
      trigger: {
        kind: "alert",
        label: "Started by the alert Gateway 5xx",
        by: "the alert Gateway 5xx",
        alert_id: "a-5xx",
      },
      plan: null,
      approval_deadline_us: null,
      thread: rcaThread({ active: false, steps: [] }),
      autoresolve: { id: "s1", name: "Restart payments pods" },
    });

  it("a run that waits for the incident's analysis says when it starts and asks for nothing", () => {
    const w = mountView(waitingRun());

    expect(w.get('[data-test="autoresolve-run-state"]').text()).toBe(
      "Waits for the incident analysis",
    );
    expect(w.get('[data-test="autoresolve-run-waiting-analysis"]').text()).toBe(
      "This run starts when the incident's analysis ends.",
    );
    for (const part of [
      "autoresolve-approval-request",
      "autoresolve-verdict-check",
      "autoresolve-run-investigating",
      "autoresolve-run-investigated",
      "autoresolve-run-timeline",
    ]) {
      expect(w.find(`[data-test="${part}"]`).exists()).toBe(false);
    }
  });

  it("someone who may not cancel a waiting run hears why from the server", async () => {
    service.declineRun.mockRejectedValueOnce(
      autoresolveRefusal(403, "Only an approver can cancel this run."),
    );
    const run = waitingRun();
    const w = mountView(run);

    await w.get('[data-test="autoresolve-run-cancel-waiting"]').trigger("click");
    await flushPromises();

    expect(service.declineRun).toHaveBeenCalledWith(expect.any(String), run.id, null, undefined);
    expect(w.get('[data-test="autoresolve-run-cancel-waiting-notice"]').text()).toContain(
      "Only an approver can cancel this run.",
    );
  });

  it("Cancel ends a run that waits for the incident's analysis; the page then says who cancelled it and why", async () => {
    const run = waitingRun();
    const at = RCA_T0 + sec(90);
    const reason = "Cancelled by ada@example.com while it waited for the incident analysis";
    nextRead.value = {
      ...run,
      state: "declined",
      ended_at_us: at,
      declined_by: "ada@example.com",
      declined_at_us: at,
      outcome: {
        verdict: null,
        prior_verdict: null,
        system_summary: "",
        explanation: null,
        error: reason,
      },
    };
    service.declineRun.mockResolvedValueOnce(axiosReply(undefined));
    const w = mountView(run);

    const cancel = w.get('[data-test="autoresolve-run-cancel-waiting"]');
    expect(cancel.text()).toBe("Cancel");
    await cancel.trigger("click");
    await flushPromises();

    expect(service.declineRun).toHaveBeenCalledWith(expect.any(String), run.id, null, undefined);
    expect(w.find('[data-test="autoresolve-run-cancel-waiting"]').exists()).toBe(false);
    expect(w.get('[data-test="autoresolve-run-notice-declined"]').text()).toContain(reason);
    const fact = w.get('[data-test="autoresolve-run-declined-fact"]').text();
    expect(fact).toContain("Cancelled by");
    expect(fact).toContain("ada@example.com");
    expect(fact).not.toContain("Declined by");
    expect(w.get('[data-test="autoresolve-run-timeline-declined"]').text()).toContain(
      "Cancelled by ada@example.com",
    );
  });
});
