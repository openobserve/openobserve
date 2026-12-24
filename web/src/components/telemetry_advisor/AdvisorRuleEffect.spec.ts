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

import { ref } from "vue";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import type { DropsView, RuleView } from "@/services/telemetry_advisor";
import type { AdvisorSearch } from "@/composables/telemetryAdvisor/useAdvisorLiveSearch";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import AdvisorMergeDrops from "./AdvisorMergeDrops.vue";
import AdvisorRuleEffect from "./AdvisorRuleEffect.vue";

const { ruleEffect, answers, cutShort } = vi.hoisted(() => ({
  cutShort: { sql: "" },
  ruleEffect: vi.fn(),
  /** What each SQL text answers: its rows, or an error message. */
  answers: {} as Record<string, Record<string, unknown>[] | string>,
}));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/services/telemetry_advisor.queries", () => ({
  advisorRuleEffectQuery: () => ({ queryKey: ["effect"], queryFn: ruleEffect }),
}));
vi.mock("@/composables/telemetryAdvisor/useAdvisorLiveSearch", async () => {
  const { ref } = await import("vue");
  return {
    useAdvisorSearch: () => {
      const search = { hits: ref<unknown[]>([]), state: ref("idle"), partial: ref(false) };
      const error = ref("");
      const run = ({ sql, startTime, endTime }: AdvisorSearch) => {
        const span = endTime - startTime === 3_600_000_000 ? `${sql} last hour` : sql;
        const answer = answers[span] ?? answers[sql] ?? [];
        search.partial.value = sql === cutShort.sql;
        search.state.value = typeof answer === "string" ? "error" : "done";
        if (typeof answer === "string") error.value = answer;
        else search.hits.value = answer;
      };
      return { ...search, error, run, cancel: vi.fn() };
    },
  };
});

const DAY = 86_400_000_000;
const NOW = 1_797_900_000_000_000;
const STARTED = String(BigInt(NOW - DAY) * 1000n);
const PROCESSOR = "cumulativetodelta/o2_advisor_r1";
const query = (sql: string, start: number, end: number) => ({
  sql,
  start_time: start,
  end_time: end,
});
const counted: DropsView = {
  state: "query",
  processors: query("processors", NOW - DAY, NOW),
  points: query("points", NOW - DAY, NOW),
  processor: PROCESSOR,
};
const slot = { template: "<div><slot /></div>" };
const at = (name: string) => `[data-test="telemetry-advisor-${name}"]`;

async function mountEffect(
  drops: DropsView | null,
  path: RuleView["path"] = "collector_manual",
  stored = { rows_per_day: 1000, bytes_per_day: 1000, field_avg_value_bytes: null },
) {
  answers.before = [{ total: 7000, quantity: 7000 }];
  answers.after = [{ total: 100, quantity: 0 }];
  const rule = {
    id: "r1",
    kind: "aggregation",
    stream_type: "metrics",
    stream_name: "requests_total",
    labels: ["pod"],
    path,
  } as RuleView;
  ruleEffect.mockResolvedValue({
    rule,
    fleet: null,
    measure: {
      before: query("before", NOW - 8 * DAY, NOW - DAY),
      after: query("after", NOW - DAY, NOW),
      daily: query("daily", NOW - 8 * DAY, NOW),
      stored,
      drops,
    },
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = shallowMount(AdvisorRuleEffect, {
    props: { open: true, rule },
    global: {
      plugins: [i18n, [VueQueryPlugin, { queryClient }]],
      stubs: {
        ODrawer: slot,
        OBanner: slot,
        OText: slot,
        OTag: slot,
        AdvisorSectionTitle: slot,
        AdvisorMergeDrops,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

describe("AdvisorRuleEffect of a label merge", () => {
  afterEach(() => {
    cutShort.sql = "";
    for (const key of Object.keys(answers)) delete answers[key];
  });

  it("judges the merge by the last hour and shows the figures of the day", async () => {
    answers["after last hour"] = [{ total: 5, quantity: 5 }];
    const wrapper = await mountEffect(null);
    expect(wrapper.find(at("effect-card-state")).text()).toContain("Not in effect");
    expect(wrapper.find(at("effect-card-state")).text()).toContain("100 a day since");
  });

  it("shows why the count of the last hour failed", async () => {
    answers["after last hour"] = "boom";
    const wrapper = await mountEffect(null);
    expect(wrapper.find(at("effect-error")).text()).toContain("boom");
  });

  it("shows the Collector's drops beside the state, which they do not change", async () => {
    answers.processors = [{ instance: "a", started: STARTED, processor: PROCESSOR }];
    answers.points = [
      { instance: "a", started: STARTED, error: "", points: 98, seen: NOW },
      { instance: "a", started: STARTED, error: "delta.ErrOutOfOrder", points: 2, seen: NOW },
    ];
    const wrapper = await mountEffect(counted);
    expect(wrapper.find(at("effect-card-state")).text()).toContain("In effect");
    expect(wrapper.find(at("effect-card-drops")).text()).toContain("2 of 100");
    expect(wrapper.find(at("merge-drops-reasons")).text()).toContain("2 arrived too late");
    expect(wrapper.find(at("effect-card-others")).exists()).toBe(false);
  });

  it.each([
    [0, "Not measured yet"],
    [1000, "900 B a day"],
  ])("tells an unknown row size from a rule yet to work, at %i rows", async (rows, saved) => {
    const stored = { rows_per_day: rows, bytes_per_day: rows, field_avg_value_bytes: null };
    const wrapper = await mountEffect(null, "collector_manual", stored);
    expect(wrapper.find(at("effect-card-state")).text()).toContain("In effect");
    expect(wrapper.find(at("effect-card-saved")).text()).toContain(saved);
  });

  it("does not show missing telemetry as no drops", async () => {
    for (const drops of [counted, { state: "not_sent" } as const]) {
      const wrapper = await mountEffect(drops);
      expect(wrapper.find(at("effect-card-drops")).text()).toContain("Not measured");
      expect(wrapper.find(at("merge-drops-result")).exists()).toBe(false);
      expect(wrapper.findComponent(OCodeBlock).props("code")).toContain("/api/acme/v1/metrics");
    }
  });

  it("asks for no telemetry block when the Collector already reports", async () => {
    answers.processors = [{ instance: "a", started: STARTED, processor: PROCESSOR }];
    const wrapper = await mountEffect({ ...counted, points: null });
    expect(wrapper.find(at("merge-drops-no-points")).exists()).toBe(true);
    expect(wrapper.find(at("merge-drops-yaml")).exists()).toBe(false);
  });

  it("offers a Fleet rule no telemetry block, because Fleet sets it", async () => {
    const wrapper = await mountEffect({ state: "not_sent" }, "fleet");
    expect(wrapper.find(at("merge-drops-not-sent")).exists()).toBe(true);
    expect(wrapper.find(at("merge-drops-yaml")).exists()).toBe(false);
  });

  it("names the streams the caller cannot read", async () => {
    const wrapper = await mountEffect({ state: "not_readable", streams: ["otelcol_a"] });
    expect(wrapper.find(at("merge-drops-not-readable")).text()).toContain("otelcol_a");
  });

  it("does not call a count that was cut short no drops", async () => {
    answers.processors = [{ instance: "a", started: STARTED, processor: PROCESSOR }];
    answers.points = [{ instance: "a", started: STARTED, error: "", points: 98, seen: NOW }];
    cutShort.sql = "points";
    const wrapper = await mountEffect(counted);
    expect(wrapper.find(at("merge-drops-cut-short")).exists()).toBe(true);
    expect(wrapper.find(at("effect-card-drops")).text()).toContain("Not measured");
  });

  it("keeps the effect when only the drop count fails", async () => {
    answers.points = "boom";
    const wrapper = await mountEffect(counted);
    expect(wrapper.find(at("merge-drops-failed")).text()).toContain("boom");
    expect(wrapper.find(at("effect-error")).exists()).toBe(false);
    expect(wrapper.find(at("effect-card-state")).text()).toContain("In effect");
  });
});
