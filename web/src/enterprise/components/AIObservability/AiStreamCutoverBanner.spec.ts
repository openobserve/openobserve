// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { ref } from "vue";
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { purgeAllQueries, queryClient as appQueryClient } from "@/composables/query/queryClient";
import AiStreamCutoverBanner from "./AiStreamCutoverBanner.vue";
import { buildSplitPipelinePayload } from "@/components/telemetry_advisor/advisorSplitPipeline";

const { getPipelines, nameList } = vi.hoisted(() => ({
  getPipelines: vi.fn(),
  nameList: vi.fn(),
}));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/services/pipelines", () => ({
  default: {
    getPipelines,
  },
}));
vi.mock("@/services/stream", () => ({
  default: {
    nameList,
  },
}));

const DOC_TIME_MIN_US = 1_760_000_000_000_000;
const HOUR_US = 3_600_000_000;

function splitPipeline(overrides: Record<string, unknown> = {}) {
  return {
    pipeline_id: "split-1",
    // Intentionally far from doc_time_min to verify created_at / updated_at are never used.
    created_at: DOC_TIME_MIN_US + 100 * HOUR_US,
    updated_at: DOC_TIME_MIN_US + 200 * HOUR_US,
    ...buildSplitPipelinePayload({
      orgId: "acme",
      sourceStream: "default",
      targetStream: "ai_traces",
    }),
    ...overrides,
  };
}

function mountBanner(props: { stream?: string; startTime?: number; dataTest?: string } = {}) {
  appQueryClient.clear();
  const wrapper = mount(AiStreamCutoverBanner, {
    props: {
      stream: "ai_traces",
      startTime: DOC_TIME_MIN_US - HOUR_US,
      dataTest: "sessions-list",
      ...props,
    },
    global: {
      stubs: {
        OIcon: true,
      },
    },
  });
  return { wrapper, queryClient: appQueryClient };
}

describe("AiStreamCutoverBanner", () => {
  beforeEach(() => {
    getPipelines.mockResolvedValue({ data: { list: [splitPipeline()] } });
    nameList.mockResolvedValue({
      data: {
        list: [
          { name: "default", stats: { doc_time_min: DOC_TIME_MIN_US - 48 * HOUR_US } },
          { name: "ai_traces", stats: { doc_time_min: DOC_TIME_MIN_US } },
        ],
      },
    });
  });

  afterEach(() => {
    purgeAllQueries();
    vi.resetAllMocks();
  });

  it("shows banner when startTime precedes target doc_time_min and emits switch-stream", async () => {
    const { wrapper, queryClient } = mountBanner({ startTime: DOC_TIME_MIN_US - HOUR_US });
    try {
      await flushPromises();
      const banner = wrapper.find('[data-test="sessions-list-cutover-banner"]');
      expect(banner.exists()).toBe(true);
      expect(banner.text()).toContain("is in default");

      const switchBtn = wrapper.find('[data-test="sessions-list-cutover-switch"]');
      expect(switchBtn.text()).toContain("Switch to default");
      await switchBtn.trigger("click");
      expect(wrapper.emitted("switch-stream")).toEqual([["default"]]);
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("hides banner and skips /pipelines when startTime >= target doc_time_min", async () => {
    const { wrapper, queryClient } = mountBanner({ startTime: DOC_TIME_MIN_US });
    try {
      await flushPromises();
      expect(wrapper.find('[data-test="sessions-list-cutover-banner"]').exists()).toBe(false);
      expect(getPipelines).not.toHaveBeenCalled();

      await wrapper.setProps({ startTime: DOC_TIME_MIN_US + HOUR_US });
      await flushPromises();
      expect(wrapper.find('[data-test="sessions-list-cutover-banner"]').exists()).toBe(false);
      expect(getPipelines).not.toHaveBeenCalled();
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("requires both is_not_null -> target and is_null -> source branches", async () => {
    const oneWay = splitPipeline();
    oneWay.nodes = oneWay.nodes.filter((n) => n.id !== "split-cond-other");
    oneWay.edges = oneWay.edges.filter((e) => e.target !== "split-cond-other");
    getPipelines.mockResolvedValueOnce({ data: { list: [oneWay] } });

    const { wrapper, queryClient } = mountBanner();
    try {
      await flushPromises();
      expect(wrapper.find('[data-test="sessions-list-cutover-banner"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("rejects a single combined is_null OR is_not_null condition node", async () => {
    const combined = {
      pipeline_id: "combined-1",
      enabled: true,
      source: {
        source_type: "realtime",
        stream_type: "traces",
        stream_name: "default",
      },
      nodes: [
        {
          id: "cond-both",
          io_type: "default",
          data: {
            node_type: "condition",
            conditions: {
              logicalOperator: "OR",
              conditions: [
                { column: "gen_ai_operation_name", operator: "is_not_null" },
                { column: "gen_ai_operation_name", operator: "is_null" },
              ],
            },
          },
        },
        {
          id: "out-ai",
          io_type: "output",
          data: { node_type: "stream", stream_type: "traces", stream_name: "ai_traces" },
        },
        {
          id: "out-src",
          io_type: "output",
          data: { node_type: "stream", stream_type: "traces", stream_name: "default" },
        },
      ],
      edges: [
        { source: "cond-both", target: "out-ai" },
        { source: "cond-both", target: "out-src" },
      ],
    };
    getPipelines.mockResolvedValueOnce({ data: { list: [combined] } });

    const { wrapper, queryClient } = mountBanner();
    try {
      await flushPromises();
      expect(wrapper.find('[data-test="sessions-list-cutover-banner"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("hides banner when another enabled direct pipeline also writes into target", async () => {
    const validSplit = splitPipeline({ pipeline_id: "split-a" });
    const directWriter = {
      pipeline_id: "direct-b",
      enabled: true,
      source: {
        source_type: "realtime",
        stream_type: "traces",
        stream_name: "other_traces",
      },
      nodes: [
        {
          id: "direct-out",
          io_type: "output",
          data: { node_type: "stream", stream_type: "traces", stream_name: "ai_traces" },
        },
      ],
      edges: [],
    };
    getPipelines.mockResolvedValueOnce({ data: { list: [validSplit, directWriter] } });

    const { wrapper, queryClient } = mountBanner();
    try {
      await flushPromises();
      expect(wrapper.find('[data-test="sessions-list-cutover-banner"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("hides banner when multiple distinct sources split into the same target", async () => {
    const firstSource = splitPipeline({ pipeline_id: "split-a" });
    const secondSource = {
      pipeline_id: "split-b",
      ...buildSplitPipelinePayload({
        orgId: "acme",
        sourceStream: "other_traces",
        targetStream: "ai_traces",
      }),
    };
    getPipelines.mockResolvedValueOnce({ data: { list: [firstSource, secondSource] } });

    const { wrapper, queryClient } = mountBanner();
    try {
      await flushPromises();
      expect(wrapper.find('[data-test="sessions-list-cutover-banner"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
      queryClient.clear();
    }
  });

  it("caches 403 refusal per org until query purge", async () => {
    getPipelines.mockRejectedValueOnce({ response: { status: 403 } });
    const first = mountBanner();
    try {
      await flushPromises();
      expect(getPipelines).toHaveBeenCalledTimes(1);
      expect(first.wrapper.find('[data-test="sessions-list-cutover-banner"]').exists()).toBe(false);
    } finally {
      first.wrapper.unmount();
      first.queryClient.clear();
    }

    const second = mountBanner();
    try {
      await flushPromises();
      expect(getPipelines).toHaveBeenCalledTimes(1);
    } finally {
      second.wrapper.unmount();
      second.queryClient.clear();
    }

    purgeAllQueries();
    const third = mountBanner();
    try {
      await flushPromises();
      expect(getPipelines).toHaveBeenCalledTimes(2);
      expect(third.wrapper.find('[data-test="sessions-list-cutover-banner"]').exists()).toBe(true);
    } finally {
      third.wrapper.unmount();
      third.queryClient.clear();
    }
  });

  it("ignores disabled pipelines and streams without doc_time_min", async () => {
    getPipelines.mockResolvedValueOnce({
      data: { list: [splitPipeline({ enabled: false })] },
    });
    const first = mountBanner();
    try {
      await flushPromises();
      expect(first.wrapper.find('[data-test="sessions-list-cutover-banner"]').exists()).toBe(false);
    } finally {
      first.wrapper.unmount();
      first.queryClient.clear();
    }

    nameList.mockResolvedValueOnce({
      data: { list: [{ name: "ai_traces", stats: { doc_time_min: 0 } }] },
    });
    const second = mountBanner();
    try {
      await flushPromises();
      expect(second.wrapper.find('[data-test="sessions-list-cutover-banner"]').exists()).toBe(
        false,
      );
    } finally {
      second.wrapper.unmount();
      second.queryClient.clear();
    }
  });
});
