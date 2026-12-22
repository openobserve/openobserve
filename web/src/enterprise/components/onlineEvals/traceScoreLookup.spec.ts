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

const mockExecuteQueryOnce = vi.fn();
vi.mock("@/plugins/traces/composables/useLLMStreamQuery", () => ({
  isCancelledRequest: () => false,
  useLLMStreamQuery: () => ({ executeQueryOnce: mockExecuteQueryOnce }),
}));

vi.mock("@/services/online-evals.service", () => ({
  default: { scoreConfigs: { list: async () => [] } },
}));

import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "@/composables/query/queryClient";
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
  mockExecuteQueryOnce.mock.calls.filter(([sql]) => sql.startsWith("SELECT evaluation_key")).length;

describe("one trace open", () => {
  beforeEach(() => {
    queryClient.clear();
    mockExecuteQueryOnce.mockReset();
    mockExecuteQueryOnce.mockImplementation(async (sql: string) => {
      const trace = /trace_id AS VARCHAR\) = '([^']+)'/.exec(sql)![1];
      return [
        {
          evaluation_key: `key-${trace}`,
          scorer_id: `judge-${trace}`,
          value_numeric: 0.5,
          _target_scope: "trace",
          output_span_id: "step-1",
          _timestamp: START_US,
        },
      ];
    });
  });

  it("asks for the trace's scores once for the header and the step panel, and again per annotation or trace", async () => {
    const stubs = { TraceScoreDetail: true, OTooltip: { template: "<span><slot /></span>" } };
    const header = mount(TraceScoreChips, {
      props: { scope: "trace", targetId: "t1", startTimeUs: START_US, run: true },
      global: { stubs },
    });
    const step = mount(StepJudgeScores, {
      props: { traceId: "t1", spanId: "step-1", startTimeUs: START_US + 1 },
      global: { stubs },
    });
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
