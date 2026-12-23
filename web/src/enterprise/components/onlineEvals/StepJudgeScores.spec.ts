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
const loadingRef = ref(false);
const failedRef = ref(false);
const rangeLimitedRef = ref(false);
const configsFailedRef = ref(false);
vi.mock("./composables/useTraceScoreChips", () => ({
  useTraceScoreChips: () => ({
    chips: chipsRef,
    loading: loadingRef,
    failed: failedRef,
    rangeLimited: rangeLimitedRef,
    configsFailed: configsFailedRef,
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

const mountFor = (spanId: string, showNotScored = false) =>
  mount(StepJudgeScores, {
    props: { traceId: "trace-1", spanId, startTimeUs: 1, showNotScored },
    global: { stubs },
  });

describe("StepJudgeScores", () => {
  beforeEach(() => {
    mockLoad.mockReset();
    loadingRef.value = false;
    failedRef.value = rangeLimitedRef.value = configsFailedRef.value = false;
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

  it("says a failed lookup failed, with a Retry that reloads the trace", async () => {
    chipsRef.value = [];
    failedRef.value = true;
    const wrapper = mountFor("answer");
    expect(wrapper.get('[data-test="step-judge-scores-failed"]').text()).toContain(
      "Couldn't load scores",
    );
    expect(wrapper.find('[data-test="step-judge-scores-empty"]').exists()).toBe(false);
    mockLoad.mockClear();
    await wrapper.get('[data-test="step-judge-scores-retry"]').trigger("click");
    expect(mockLoad).toHaveBeenCalledWith("trace", "trace-1", 1, true);
  });

  it("shows a score without a verdict as neutral, neither passing nor failing", () => {
    chipsRef.value = [chip({ key: "raw", outputSpanId: "answer", failing: null })];
    const neutral = mountFor("answer").get('[data-test="step-judge-score-neutral-raw"]');
    expect(neutral.classes()).toContain("border-s-badge-default-ol-border");
    expect(neutral.classes().join()).not.toContain("success");
  });

  it("says the score configs could not be read next to the scores, but not on a step without any", async () => {
    chipsRef.value = [chip({ key: "raw", outputSpanId: "answer", failing: null })];
    configsFailedRef.value = true;
    const wrapper = mountFor("answer", true);
    expect(wrapper.get('[data-test="step-judge-scores-failed"]').text()).toContain(
      "Failed to load score configs",
    );
    expect(wrapper.find('[data-test="step-judge-score-neutral-raw"]').exists()).toBe(true);
    mockLoad.mockClear();
    await wrapper.get('[data-test="step-judge-scores-retry"]').trigger("click");
    expect(mockLoad).toHaveBeenCalledWith("trace", "trace-1", 1, true);

    await wrapper.setProps({ spanId: "other" });
    expect(wrapper.find('[data-test="step-judge-scores-failed"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="step-judge-scores-empty"]').exists()).toBe(true);
  });

  it("explains the maximum query range instead of offering a Retry that cannot help", () => {
    chipsRef.value = [];
    failedRef.value = rangeLimitedRef.value = true;
    const wrapper = mountFor("answer", true);
    expect(wrapper.get('[data-test="step-judge-scores-range-limited"]').text()).toBe(
      "Couldn't load scores: this trace is older than the maximum query range",
    );
    expect(wrapper.find('[data-test="step-judge-scores-retry"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="step-judge-scores-empty"]').exists()).toBe(false);
  });

  it("says not scored yet on an ungraded step only where the user can annotate it", () => {
    expect(
      mountFor("other-step", true).find('[data-test="step-judge-scores-empty"]').exists(),
    ).toBe(true);
    expect(mountFor("other-step").find('[data-test="step-judge-scores"]').exists()).toBe(false);
  });

  it("shows nothing while the scores are still loading", () => {
    chipsRef.value = [];
    loadingRef.value = true;
    expect(mountFor("answer", true).find('[data-test="step-judge-scores"]').exists()).toBe(false);
  });
});
