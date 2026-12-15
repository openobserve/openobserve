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

// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { ref } from "vue";
import type { TraceScoreChip } from "./composables/useTraceScoreChips";

const mockLoad = vi.fn();
const chipsRef = ref<TraceScoreChip[]>([]);
vi.mock("./composables/useTraceScoreChips", () => ({
  useTraceScoreChips: () => ({
    chips: chipsRef,
    loading: ref(false),
    failed: ref(false),
    load: mockLoad,
  }),
}));
vi.mock("vue-router", () => ({
  useRouter: () => ({ resolve: () => ({ href: "/web/traces/trace-details?x=1" }) }),
}));
vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "acme" } } }),
}));

import StepJudgeScores from "./StepJudgeScores.vue";

const chip = (overrides: Partial<TraceScoreChip>): TraceScoreChip => ({
  key: "k",
  label: "score",
  value: "1.00",
  description: null,
  reasoning: null,
  scoredAtMs: null,
  failing: false,
  threshold: "",
  scope: "trace",
  spanId: null,
  outputSpanId: null,
  evaluatorTraceId: null,
  scoredAtUs: null,
  ...overrides,
});

const stubs = {
  OTooltip: { template: "<span><slot /></span>" },
  TraceScoreDetail: { template: "<span />" },
};

const mountFor = (spanId: string) =>
  mount(StepJudgeScores, {
    props: { traceId: "trace-1", spanId, startTimeUs: 1 },
    global: { stubs },
  });

describe("StepJudgeScores", () => {
  beforeEach(() => {
    mockLoad.mockReset();
    chipsRef.value = [
      chip({ key: "help", label: "helpfulness", outputSpanId: "answer", failing: false }),
      chip({
        key: "hall",
        label: "hallucination",
        outputSpanId: "answer",
        failing: true,
        reasoning: "Invents a pod name.",
        evaluatorTraceId: "eval-1",
        scoredAtUs: 5,
      }),
    ];
  });

  it("lists the run's scores on the step the judges graded, failing first with its reason", () => {
    const wrapper = mountFor("answer");
    expect(mockLoad).toHaveBeenCalledWith("trace", "trace-1", 1);
    expect(wrapper.find('[data-test="step-judge-score-failing-hall"]').text()).toContain(
      "Invents a pod name.",
    );
    expect(wrapper.find('[data-test="step-judge-score-evaluator-hall"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="step-judge-score-passing-help"]').exists()).toBe(true);
  });

  it("shows nothing on a step the judges did not grade", () => {
    expect(mountFor("other-step").find('[data-test="step-judge-scores"]').exists()).toBe(false);
  });

  it("lists a run score and a step score of the same config as two rows", () => {
    chipsRef.value = [
      chip({ key: "help", label: "helpfulness", scope: "trace", outputSpanId: "answer" }),
      chip({ key: "help", label: "helpfulness", scope: "span", spanId: "answer", value: "0.40" }),
    ];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const wrapper = mountFor("answer");
    expect(wrapper.findAll('[data-test="step-judge-score-passing-help"]')).toHaveLength(2);
    expect(warn.mock.calls.flat().join(" ")).not.toContain("Duplicate keys");
    warn.mockRestore();
  });
});
