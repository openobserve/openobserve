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

const mockRows = vi.fn();
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: async (request: any, on: any) => {
      try {
        const results = { hits: await mockRows(request.queryReq.query.sql) };
        const metadata = { total: results.hits.length, hits: [] };
        on.data(request, { type: "search_response_metadata", content: { results: metadata } });
        on.data(request, { type: "search_response_hits", content: { results } });
        on.complete(request, { type: "end", partial: false });
      } catch (content) {
        on.error(request, { type: "error", content });
      }
    },
    cancelStreamQueryBasedOnRequestId: () => {},
  }),
}));

const mockConfigs = vi.fn();
vi.mock("@/services/online-evals.service", () => ({
  default: { scoreConfigs: { list: () => mockConfigs() } },
}));

import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "@/composables/query/queryClient";
import { scoreConfigsQuery } from "@/services/online-evals.service.queries";
import StepJudgeScores from "./StepJudgeScores.vue";
import TraceScoreChips from "./TraceScoreChips.vue";

vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => ({ state: { selectedOrganization: { identifier: "acme" } } }),
}));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ resolve: () => ({ href: "" }) }),
}));

const START_US = 1_700_000_000_000_000;
const lookups = () =>
  mockRows.mock.calls.filter(([sql]) => sql.startsWith("SELECT evaluation_key")).length;

let value: number;

describe("one trace open", () => {
  beforeEach(() => {
    queryClient.clear();
    mockRows.mockReset();
    mockConfigs.mockReset().mockResolvedValue([]);
    value = 1;
    mockRows.mockImplementation(async (sql: string) => {
      const trace = /trace_id AS VARCHAR\) = '([^']+)'/.exec(sql)![1];
      return [
        {
          evaluation_key: `key-${trace}`,
          scorer_id: `judge-${trace}`,
          value_numeric: value,
          _target_scope: "trace",
          output_span_id: "step-1",
          _timestamp: START_US,
        },
      ];
    });
  });

  const stubs = { TraceScoreDetail: true, OTooltip: { template: "<span><slot /></span>" } };
  function openTrace() {
    const header = mount(TraceScoreChips, {
      props: { scope: "trace", targetId: "t1", startTimeUs: START_US, run: true },
      global: { stubs },
    });
    const step = mount(StepJudgeScores, {
      props: { traceId: "t1", spanId: "step-1", startTimeUs: START_US },
      global: { stubs },
    });
    return { header, step };
  }

  it("shows the same value in the header and the step panel after an annotation and after Retry", async () => {
    const { header, step } = openTrace();
    const bothShow = (text: string) =>
      vi.waitFor(() => {
        for (const view of [header, step]) expect(view.text()).toContain(text);
      });
    await bothShow("1.00");

    value = 2;
    (step.vm as unknown as { refresh: () => void }).refresh();
    await bothShow("2.00");
    expect(header.text() + step.text()).not.toContain("1.00");

    mockRows.mockRejectedValueOnce(new Error("503"));
    (step.vm as unknown as { refresh: () => void }).refresh();
    await bothShow("Couldn't load scores");
    expect(header.text() + step.text()).not.toContain("2.00");

    value = 3;
    await header.get('[data-test="trace-score-chips-retry"]').trigger("click");
    await bothShow("3.00");
    expect(header.text() + step.text()).not.toContain("Couldn't load scores");
  });

  it("shows a score that landed after the header's empty answer once the step is opened", async () => {
    const landed = mockRows.getMockImplementation()!;
    mockRows.mockResolvedValue([]);
    const header = mount(TraceScoreChips, {
      props: { scope: "trace", targetId: "t1", startTimeUs: START_US, run: true },
      slots: { empty: "Not scored" },
      global: { stubs },
    });
    await vi.waitFor(() => expect(header.text()).toBe("Not scored"));
    const onOpening = lookups();

    const answer = Promise.withResolvers<void>();
    mockRows.mockImplementation((sql: string) => answer.promise.then(() => landed(sql)));
    const step = mount(StepJudgeScores, {
      props: { traceId: "t1", spanId: "step-1", startTimeUs: START_US, showNotScored: true },
      global: { stubs },
    });
    await vi.waitFor(() => expect(lookups()).toBe(onOpening + 1));
    expect(header.text()).toBe("Not scored");
    expect(step.find('[data-test="step-judge-scores-empty"]').exists()).toBe(true);

    answer.resolve();
    await vi.waitFor(() => {
      for (const view of [header, step]) expect(view.text()).toContain("1.00");
    });
    expect(step.find('[data-test="step-judge-scores-empty"]').exists()).toBe(false);
    expect([onOpening, lookups()]).toEqual([1, 2]);
  });

  it("shows a failing score as neutral with a Retry in both once its config cannot be read, and as failing again after Retry", async () => {
    mockConfigs.mockResolvedValue([
      { id: "judge-t1", name: "Judge", healthyThreshold: { direction: "gte", value: 5 } },
    ]);
    const { header, step } = openTrace();
    const isFailing = () => {
      expect(header.find("[data-failing]").exists()).toBe(true);
      expect(step.find('[data-test^="step-judge-score-failing-"]').exists()).toBe(true);
      expect(header.text() + step.text()).not.toContain("Failed to load score configs");
    };
    await vi.waitFor(isFailing);

    mockConfigs.mockRejectedValueOnce(new Error("503"));
    await queryClient.refetchQueries({ queryKey: scoreConfigsQuery("acme").queryKey });
    await flushPromises();
    for (const view of [header, step]) {
      expect(view.text()).toContain("Failed to load score configs");
      expect(view.text()).toContain("1.00");
      expect(view.html()).not.toMatch(/data-failing|score-(failing|passing)|badge-(success|amber)/);
    }

    await header.get('[data-test="trace-score-chips-retry"]').trigger("click");
    await vi.waitFor(isFailing);
  });

  it("asks for the trace's scores once for the header and the step panel, and again per annotation or trace", async () => {
    const { header, step } = openTrace();
    await flushPromises();
    expect(lookups()).toBe(1);
    expect(header.text()).toContain("judge-t1");
    expect(step.text()).toContain("judge-t1");

    (step.vm as unknown as { refresh: () => void }).refresh();
    await flushPromises();
    expect(lookups()).toBe(2);

    await header.setProps({ targetId: "t2" });
    await step.setProps({ traceId: "t2" });
    await flushPromises();
    expect(lookups()).toBe(3);
    for (const view of [header, step]) {
      expect(view.text()).toContain("judge-t2");
      expect(view.text()).not.toContain("judge-t1");
    }
  });
});
