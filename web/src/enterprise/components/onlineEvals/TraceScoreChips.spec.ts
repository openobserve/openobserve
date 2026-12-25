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

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { ref } from "vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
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

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    useI18nTyped: () => ({
      t: (key: string, params?: Record<string, unknown>) =>
        params ? `${key} ${Object.values(params).join(" ")}` : key,
    }),
  };
});

const stubs = {
  OTag: {
    props: ["clickable"],
    template: `<span v-bind="$attrs"><slot name="icon" /><slot /></span>`,
  },
  OIcon: { template: `<i />` },
  OTooltip: { template: `<span><slot /><slot name="content" /></span>` },
  // A real toggle, not a passthrough: the overflow behaviour hinges on the panel opening on click.
  ODropdown: {
    data() {
      return { isOpen: false };
    },
    template: `<div>
      <span data-test="overflow-trigger-wrap" @click="isOpen = !isOpen"><slot name="trigger" /></span>
      <div v-if="isOpen" data-test="overflow-panel-wrap"><slot /></div>
    </div>`,
  },
  OSeparator: { template: `<hr />` },
  OSkeleton: { template: `<span v-bind="$attrs" />` },
  OButton: { template: `<button v-bind="$attrs"><slot /></button>` },
};

function makeChip(overrides: Partial<TraceScoreChip> = {}): TraceScoreChip {
  return {
    key: "chip",
    label: "score",
    value: "1.00",
    description: null,
    reasoning: null,
    scoredAtMs: null,
    failing: null,
    threshold: "",
    scope: "span",
    spanId: null,
    outputSpanId: null,
    evaluatorTraceId: null,
    scoredAtUs: null,
    ...overrides,
  };
}

async function mountChips(slots?: Record<string, string>) {
  const TraceScoreChips = (await import("./TraceScoreChips.vue")).default;
  return mount(TraceScoreChips, {
    props: { scope: "span", targetId: "span-1", startTimeUs: 1_000 },
    global: { stubs },
    slots,
  });
}

describe("TraceScoreChips overflow", () => {
  // The first import compiles the component; on a busy machine that alone outlasts a test's 5 s.
  beforeAll(() => import("./TraceScoreChips.vue"), 30_000);

  beforeEach(() => {
    loadingRef.value = false;
    failedRef.value = rangeLimitedRef.value = configsFailedRef.value = false;
    chipsRef.value = [];
  });

  it("shows a skeleton while loading and no chips have resolved yet", async () => {
    loadingRef.value = true;
    const wrapper = await mountChips();

    expect(wrapper.findAll('[data-test^="trace-score-chips-skeleton-"]')).toHaveLength(2);
    expect(wrapper.find('[data-test^="trace-score-chip-"]').exists()).toBe(false);
  });

  it("hides the skeleton once real chips have resolved, even if still loading", async () => {
    loadingRef.value = true;
    chipsRef.value = [makeChip({ key: "a" })];
    const wrapper = await mountChips();

    expect(wrapper.findAll('[data-test^="trace-score-chips-skeleton-"]')).toHaveLength(0);
    expect(wrapper.findAll('[data-test^="trace-score-chip-"]')).toHaveLength(1);
  });

  it("renders the empty slot once the query settles with no scores", async () => {
    const wrapper = await mountChips({
      empty: `<button data-test="annotate-cta">Annotate</button>`,
    });

    expect(wrapper.find('[data-test="annotate-cta"]').exists()).toBe(true);
  });

  it("does not render the empty slot while still loading", async () => {
    loadingRef.value = true;
    const wrapper = await mountChips({
      empty: `<button data-test="annotate-cta">Annotate</button>`,
    });

    expect(wrapper.find('[data-test="annotate-cta"]').exists()).toBe(false);
  });

  it("does not render the empty slot once real chips have resolved", async () => {
    chipsRef.value = [makeChip({ key: "a" })];
    const wrapper = await mountChips({
      empty: `<button data-test="annotate-cta">Annotate</button>`,
    });

    expect(wrapper.find('[data-test="annotate-cta"]').exists()).toBe(false);
  });

  it("says a failed lookup failed, with Retry, instead of the not-scored empty state", async () => {
    failedRef.value = true;
    const wrapper = await mountChips({
      empty: `<button data-test="annotate-cta">Annotate</button>`,
    });

    expect(wrapper.get('[data-test="trace-score-chips-failed"]').text()).toContain(
      "onlineEvals.traceScoreChip.loadFailed",
    );
    expect(wrapper.find('[data-test="annotate-cta"]').exists()).toBe(false);
    mockLoad.mockClear();
    await wrapper.get('[data-test="trace-score-chips-retry"]').trigger("click");
    expect(mockLoad).toHaveBeenCalledWith("span", "span-1", 1_000, true);
  });

  it("says the score configs could not be read, next to scores that are neither green nor amber", async () => {
    configsFailedRef.value = true;
    chipsRef.value = [makeChip({ key: "raw", failing: null })];
    const wrapper = await mountChips();

    expect(wrapper.get('[data-test="trace-score-chips-failed"]').text()).toContain(
      "aiObservability.annotate.loadError",
    );
    const classes = wrapper.get('[data-test="trace-score-chip-raw"]').attributes("class");
    expect(classes).toContain("border-s-badge-default-ol-border");
    expect(wrapper.html()).not.toMatch(/success|amber/);
    mockLoad.mockClear();
    await wrapper.get('[data-test="trace-score-chips-retry"]').trigger("click");
    expect(mockLoad).toHaveBeenCalledWith("span", "span-1", 1_000, true);
  });

  it("keeps a target without scores on its empty state when only the score configs failed", async () => {
    configsFailedRef.value = true;
    const wrapper = await mountChips({ empty: `<button data-test="annotate-cta" />` });
    expect(wrapper.find('[data-test="annotate-cta"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="trace-score-chips-failed"]').exists()).toBe(false);
  });

  it("explains the maximum query range instead of offering a Retry that cannot help", async () => {
    failedRef.value = rangeLimitedRef.value = true;
    const wrapper = await mountChips({
      empty: `<button data-test="annotate-cta">Annotate</button>`,
    });

    expect(wrapper.get('[data-test="trace-score-chips-range-limited"]').text()).toBe(
      "onlineEvals.traceScoreChip.rangeLimited",
    );
    // An ellipsis would keep the reason behind a hover, out of reach of a keyboard.
    expect(wrapper.findComponent(OTruncatedText).exists()).toBe(false);
    for (const absent of ["trace-score-chips-retry", "trace-score-chips-failed", "annotate-cta"]) {
      expect(wrapper.find(`[data-test="${absent}"]`).exists()).toBe(false);
    }
  });

  it("exposes refresh() so a caller can re-run the query after recording a new score", async () => {
    const wrapper = await mountChips();

    (wrapper.vm as unknown as { refresh: () => void }).refresh();

    expect(mockLoad).toHaveBeenCalledWith("span", "span-1", 1_000, true);
  });

  it("renders every chip directly when there are only a couple", async () => {
    chipsRef.value = [
      makeChip({ key: "a", label: "safety" }),
      makeChip({ key: "b", label: "quality" }),
    ];
    const wrapper = await mountChips();

    expect(wrapper.findAll('[data-test^="trace-score-chip-"]')).toHaveLength(2);
    expect(wrapper.find('[data-test="trace-score-chips-overflow"]').exists()).toBe(false);
  });

  it("caps visible chips at 2 and folds the rest behind a +N more trigger", async () => {
    chipsRef.value = Array.from({ length: 7 }, (_, i) =>
      makeChip({ key: `s${i}`, label: `scorer-${i}` }),
    );
    const wrapper = await mountChips();

    expect(wrapper.findAll('[data-test^="trace-score-chip-"]')).toHaveLength(2);
    const overflow = wrapper.get('[data-test="trace-score-chips-overflow"]');
    expect(overflow.text()).toContain("onlineEvals.traceScoreChip.moreCount 5");
  });

  it("opens the full list, including the already-visible chips, on click", async () => {
    chipsRef.value = Array.from({ length: 5 }, (_, i) =>
      makeChip({ key: `s${i}`, label: `scorer-${i}` }),
    );
    const wrapper = await mountChips();

    expect(wrapper.find('[data-test="trace-score-chips-overflow-panel"]').exists()).toBe(false);

    await wrapper.get('[data-test="overflow-trigger-wrap"]').trigger("click");

    const panel = wrapper.get('[data-test="trace-score-chips-overflow-panel"]');
    expect(panel.text()).toContain("scorer-0");
    expect(panel.text()).toContain("scorer-4");
    expect(panel.text()).toContain("onlineEvals.traceScoreChip.allScores 5");
  });
});

describe("TraceScoreChips in the trace header", () => {
  beforeEach(() => {
    loadingRef.value = false;
    failedRef.value = rangeLimitedRef.value = configsFailedRef.value = false;
  });

  it("shows only the run's own scores, failing ones first and marked", async () => {
    chipsRef.value = [
      makeChip({ key: "pass", label: "helpfulness", scope: "trace", failing: false }),
      makeChip({ key: "step", scope: "span", failing: true }),
      makeChip({ key: "fail", label: "hallucination", scope: "trace", failing: true }),
    ];
    const TraceScoreChips = (await import("./TraceScoreChips.vue")).default;
    const wrapper = mount(TraceScoreChips, {
      props: { scope: "trace", targetId: "trace-1", startTimeUs: 1_000, run: true },
      global: { stubs },
    });
    const keys = wrapper
      .findAll('[data-test^="trace-score-chip-"]')
      .map((c) => c.attributes("data-test"));
    expect(keys).toEqual(["trace-score-chip-fail", "trace-score-chip-pass"]);
    expect(wrapper.find('[data-test="trace-score-chip-fail"]').attributes()).toHaveProperty(
      "data-failing",
    );
    expect(wrapper.text()).toContain("hallucination");
  });

  it("shows three run scores and folds the rest behind +N more", async () => {
    chipsRef.value = Array.from({ length: 5 }, (_, i) =>
      makeChip({ key: `c${i}`, scope: "trace", failing: i === 4 }),
    );
    const TraceScoreChips = (await import("./TraceScoreChips.vue")).default;
    const wrapper = mount(TraceScoreChips, {
      props: { scope: "trace", targetId: "trace-1", startTimeUs: 1_000, run: true },
      global: { stubs },
    });
    const keys = wrapper
      .findAll('[data-test^="trace-score-chip-c"]')
      .map((c) => c.attributes("data-test"));
    expect(keys).toEqual(["trace-score-chip-c4", "trace-score-chip-c0", "trace-score-chip-c1"]);
    expect(wrapper.find('[data-test="trace-score-chips-overflow"]').text()).toContain("2");
  });

  it("honours a smaller cap and the dense height for a fixed-height subtitle", async () => {
    chipsRef.value = Array.from({ length: 3 }, (_, i) =>
      makeChip({ key: `d${i}`, scope: "trace", failing: i === 2 }),
    );
    const TraceScoreChips = (await import("./TraceScoreChips.vue")).default;
    const wrapper = mount(TraceScoreChips, {
      props: {
        scope: "trace",
        targetId: "trace-1",
        startTimeUs: 1_000,
        run: true,
        dense: true,
        maxVisible: 1,
      },
      global: { stubs },
    });
    const chips = wrapper.findAll('[data-test^="trace-score-chip-d"]');
    expect(chips.map((c) => c.attributes("data-test"))).toEqual(["trace-score-chip-d2"]);
    expect(chips[0].classes()).toContain("h-4.75");
    expect(wrapper.find('[data-test="trace-score-chips-overflow"]').text()).toContain("2");
  });
});
