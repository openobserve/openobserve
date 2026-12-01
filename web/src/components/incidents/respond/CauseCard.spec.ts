import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import incidents, {
  type RcaEvidenceEntry,
  type RcaRunFeedback,
  type RcaRunError,
  type RcaRunSummary,
  type RcaSteerResponse,
  type RcaSummary,
} from "@/services/incidents";
import { rcaRun } from "@/test/unit/fixtures/rcaThread";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { causeState, type CauseState } from "@/utils/incidents/respondCause";
import CauseCard from "./CauseCard.vue";

const run: RcaSummary = {
  run_id: "run",
  state: "completed",
  stale: false,
  started_at: 1_000_000,
  updated_at: 2_000_000,
  outcome: "root_cause_identified",
  confidence: "medium",
  report_format: "v2",
  summary: {
    stage: "topology",
    stage_index: 2,
    stage_count: 7,
    steps: 2,
    tool_calls: 1,
    steered_by: [],
    unblocked_by: null,
    detail: null,
    deadline_at: null,
    previous: null,
  },
};
const summary: RcaRunSummary = {
  run_id: "run",
  state: "completed",
  state_version: "1",
  not_modified: false,
  legacy: false,
  card: {
    leading: { id: "h1", statement: "Database saturation" },
    headline: "Database saturation",
  },
  evidence: [],
  timeline: [],
  unverified: [],
  hypotheses: [],
  blind_spots: [],
};
const wrong: RcaRunFeedback = {
  target_kind: "run",
  verdict: "wrong",
  actual_cause: "Pool closed",
  author_email: "Ana",
  updated_at: 3,
};
const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: "/", component: { template: "<div />" } }],
});
const baseProps = { org: "org", incident: "incident", timezone: "UTC" };
const cases: [CauseState, Parameters<typeof causeState>[0], string][] = [
  ["gathering", { run: { ...run, state: "running" } }, "topology (2 of 7)"],
  ["theory", { run: { ...run, state: "running" }, summary }, "Database saturation"],
  ["needs_input", { run: { ...run, state: "waiting_input" } }, "Answer requested"],
  ["verdict", { run, summary }, "Strongest doubt:"],
  ["inconclusive", { run: { ...run, outcome: "inconclusive" } }, "No supported cause found."],
  ["blocked", { run: { ...run, outcome: "blocked" } }, "Blocked"],
  ["busy", { offReason: "turn_limit" }, "Run analysis"],
  ["wrong", { run, summary, wrong }, "Marked wrong by Ana"],
  ["failed", { run: { ...run, state: "failed" } }, "Re-run"],
  ["off", { offReason: "quota_exceeded" }, "Not running"],
];

describe("CauseCard", () => {
  it.each(cases)("renders the %s state", (expected, input, text) => {
    const state = causeState(input);
    const wrapper = mount(CauseCard, {
      props: { ...baseProps, ...input, state },
      global: { plugins: [router] },
    });
    expect(wrapper.get('[data-test="incident-cause-card"]').attributes("data-state")).toBe(
      expected,
    );
    expect(wrapper.text()).toContain(text);
    wrapper.unmount();
  });

  it("shows distinct evidence target classes and unavailable capabilities when inconclusive", () => {
    const evidence = (number: number, target: RcaEvidenceEntry["target"]): RcaEvidenceEntry => ({
      number,
      ids: [`e${number}`],
      call_id: `call-${number}`,
      kind: "query",
      target,
      link: { signal: target, streams: [] },
      result_summary: "",
      duration_ms: 0,
      decisive: false,
      citations: [],
    });
    const view: RcaRunSummary = {
      ...summary,
      evidence: [evidence(1, "logs"), evidence(2, "change"), evidence(3, "logs")],
      unavailable_capabilities: ["service_versions", "service_graph_edge_trend"],
    };
    const wrapper = mount(CauseCard, {
      props: { ...baseProps, state: "inconclusive", summary: view },
      global: { plugins: [router] },
    });
    expect(wrapper.text()).toContain("Checked: logs, changes");
    expect(wrapper.text()).not.toContain("logs, changes, logs");
    expect(wrapper.get(".text-badge-warning-soft-text").text()).toContain(
      "Unavailable: service versions, dependency trends",
    );
    wrapper.unmount();
  });

  it("uses the newest event matching the run and revision before the summary timestamp", async () => {
    const minute = 60_000_000;
    const revision = {
      type: "CauseTheoryChanged",
      timestamp: 3 * minute,
      data: {
        run_id: run.run_id,
        was: "Pool exhausted",
        theory: "Database saturation",
        part_id: "part",
        unconfirmed: true,
      },
    };
    const wrapper = mount(CauseCard, {
      props: {
        ...baseProps,
        state: "theory",
        summary: {
          ...summary,
          card: {
            ...summary.card,
            verdict_so_far: { label: "revised", was: "Pool exhausted", changed_at_us: minute },
          },
        },
        events: [
          revision,
          { ...revision, timestamp: 2 * minute },
          { ...revision, timestamp: 4 * minute, data: { ...revision.data, run_id: "other" } },
          {
            ...revision,
            timestamp: 5 * minute,
            data: { ...revision.data, theory: "Another cause" },
          },
        ],
      },
      global: { plugins: [router] },
    });
    expect(wrapper.text()).toContain("Changed 00:03 · was: Pool exhausted");
    await wrapper.setProps({ events: [] });
    expect(wrapper.text()).toContain("Changed 00:01 · was: Pool exhausted");
    wrapper.unmount();
  });

  it.each<[NonNullable<RcaRunError["turn_limit"]>["scope"], string]>([
    ["org", "2 analyses running in this org"],
    ["user", "You have 2 analyses running"],
    ["node", "The analysis service is busy"],
  ])("uses the %s capacity message", (scope, message) => {
    const wrapper = mount(CauseCard, {
      props: {
        ...baseProps,
        state: "busy",
        run: {
          ...run,
          current_run: rcaRun({
            error: {
              code: "turn_limit",
              reason: "",
              details: null,
              trigger_type: null,
              turn_limit: { scope, active: 2, limit: 2 },
            },
          }),
        },
      },
      global: { plugins: [router] },
    });
    expect(wrapper.text()).toContain(message);
    wrapper.unmount();
  });

  it("keeps the answer when steering returns a rejected record", async () => {
    const rejection: RcaSteerResponse = {
      run_state: "waiting_input",
      steer: {
        org_id: "org",
        steer_id: "steer",
        run_id: "run",
        incident_id: "incident",
        author_email: "responder@example.com",
        kind: "answer",
        text: "Pool closed",
        status: "rejected",
        created_at: 1,
      },
    };
    const steer = vi.spyOn(incidents, "steerRca").mockResolvedValue(axiosReply(rejection));
    const wrapper = mount(CauseCard, {
      props: {
        ...baseProps,
        state: "needs_input",
        run: { ...run, state: "waiting_input" },
        question: {
          question_id: "q",
          question: "What changed?",
          need: "Context",
          deadline_at: null,
        },
        canSteer: true,
      },
      global: { plugins: [router] },
    });
    try {
      const input = wrapper.get<HTMLTextAreaElement>("textarea");
      await input.setValue("Pool closed");
      await wrapper.get("form").trigger("submit");
      await flushPromises();
      expect(input.element.value).toBe("Pool closed");
      expect(wrapper.text()).toContain("Could not send feedback");
      expect(wrapper.emitted("steered")).toBeUndefined();
    } finally {
      wrapper.unmount();
      steer.mockRestore();
    }
  });

  it("orders doubt by failed check, contradiction, unchecked check and then none", async () => {
    const first = {
      id: "h1",
      statement: "Pool saturated",
      status: "root_cause" as const,
      reason: "",
      evidence_numbers: [1],
      unverified_ids: [],
      lead_ids: [],
      first_seen_seq: 1,
      history: [],
    };
    const unchecked = { check: "silence" as const, result: "unchecked" as const, evidence_ids: [] };
    const failed = { check: "path" as const, result: "fail" as const, evidence_ids: [] };
    const contradicts: RcaEvidenceEntry = {
      number: 1,
      ids: ["e1"],
      call_id: "call",
      kind: "logs",
      target: "logs",
      link: { signal: "logs", streams: [] },
      result_summary: "Counterexample",
      duration_ms: 0,
      decisive: false,
      citations: [
        {
          hypothesis_id: "h1",
          evidence_id: "e1",
          polarity: "contradicts",
          strength: "supporting",
          observation: "Some calls succeeded",
        },
      ],
    };
    const view = {
      ...summary,
      evidence: [contradicts],
      hypotheses: [{ ...first, checks: [unchecked, failed] }],
    };
    const wrapper = mount(CauseCard, {
      props: { ...baseProps, run, summary: view, state: "verdict" },
      global: { plugins: [router] },
    });
    expect(wrapper.text()).toContain("Path failed");
    await wrapper.setProps({
      summary: { ...view, hypotheses: [{ ...first, checks: [unchecked] }] },
    });
    expect(wrapper.text()).toContain("Some calls succeeded");
    await wrapper.setProps({
      summary: { ...view, evidence: [], hypotheses: [{ ...first, checks: [unchecked] }] },
    });
    expect(wrapper.text()).toContain("Silence not checked");
    await wrapper.setProps({ summary: { ...view, evidence: [], hypotheses: [first] } });
    expect(wrapper.text()).toContain("None found");
    wrapper.unmount();
  });

  it("shows a complete rule-out as a chip and a partial one as muted text", () => {
    const ruled = (id: string, statement: string, number: number) => ({
      id,
      statement,
      status: "ruled_out" as const,
      reason: "",
      evidence_numbers: [number],
      unverified_ids: [],
      lead_ids: [],
      first_seen_seq: number,
      history: [],
    });
    const evidence = (
      number: number,
      coverage: RcaEvidenceEntry["coverage"],
    ): RcaEvidenceEntry => ({
      number,
      ids: [`e${number}`],
      call_id: "call",
      kind: "logs",
      target: "logs",
      link: { signal: "logs", streams: [] },
      result_summary: "",
      duration_ms: 0,
      decisive: true,
      coverage,
      citations: [
        {
          hypothesis_id: `h${number}`,
          evidence_id: `e${number}`,
          polarity: "rules_out",
          strength: "decisive",
          observation: "No errors",
        },
      ],
    });
    const view = {
      ...summary,
      hypotheses: [
        ruled("h2", "Traffic spike", 2),
        ruled("h3", "Host fault", 3),
        ruled("h4", "Gateway fault", 4),
        ruled("h5", "Load spike", 5),
        ruled("h6", "Proxy fault", 6),
      ],
      evidence: [
        evidence(2, { is_partial: false }),
        evidence(3, { is_partial: true }),
        evidence(5, { is_partial: false, next_after: { id: 3 } }),
        evidence(6, { is_partial: false, page_offset: 25 }),
      ],
    };
    const wrapper = mount(CauseCard, {
      props: { ...baseProps, run, summary: view, state: "verdict" },
      global: { plugins: [router] },
    });
    expect(wrapper.text()).toContain("Ruled out:");
    expect(wrapper.text()).toContain("Traffic spike");
    expect(wrapper.findAll(".text-text-secondary").map((item) => item.text())).toContain(
      "not checked fully: Host fault",
    );
    expect(wrapper.text()).toContain("not checked fully: Gateway fault");
    expect(wrapper.text()).toContain("not checked fully: Load spike");
    expect(wrapper.text()).toContain("not checked fully: Proxy fault");
    wrapper.unmount();
  });
});
