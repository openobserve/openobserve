// Copyright 2026 OpenObserve Inc.
// @vitest-environment jsdom

import { ref } from "vue";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn((location: { query: Record<string, string> }) => ({
    href: `/web/traces/trace-details?trace_id=${location.query.trace_id}`,
  })),
  getStreams: vi.fn().mockResolvedValue(undefined),
  traces: { name: "traces", list: [{ name: "default" }], schema: false },
  busiest: null as null | Promise<string>,
  lastRunAt: null as number | null,
  calls: 0,
}));

vi.mock("vuex", () => ({
  useStore: () => ({ state: { streams: { traces: mocks.traces }, timezone: "UTC" } }),
}));
vi.mock("vue-router", () => ({ useRouter: () => ({ resolve: mocks.resolve }) }));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams: mocks.getStreams }),
}));
vi.mock("@/types/i18n", () => ({
  useI18nTyped: () => ({ t: (key: string) => key }),
  raw: (value: string) => value,
}));
vi.mock("@/utils/timezone", () => ({
  timestampToTimezoneDate: (ms: number, zone: string) => `formatted:${ms}:${zone}`,
}));
vi.mock("@/enterprise/composables/useLlmTraceStreams", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/enterprise/composables/useLlmTraceStreams")>();
  return {
    ...actual,
    busiestAgentStream: (...args: Parameters<typeof actual.busiestAgentStream>) =>
      mocks.busiest ?? actual.busiestAgentStream(...args),
  };
});
vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: { listAgents: vi.fn(async () => Promise.reject(new Error("no agents"))) },
}));
vi.mock("./usePromptAnalytics", () => ({
  usePromptAnalytics: () => ({
    kpis: ref({
      calls: mocks.calls,
      errorRate: null,
      p50LatencyMs: null,
      p95LatencyMs: null,
      cost: null,
    }),
    breakdown: ref([]),
    recent: ref([]),
    evidence: ref([]),
    loading: ref(false),
    lastRunAt: ref(mocks.lastRunAt),
    error: ref(null),
    loadTraffic: vi.fn().mockResolvedValue(undefined),
    loadExperimentEvidence: vi.fn().mockResolvedValue(undefined),
  }),
}));

import PromptTrafficPanel from "./PromptTrafficPanel.vue";
import type { Prompt, PromptVersion } from "@/services/llm-prompts.service";

// The Cancel rule wraps the whole panel, so it renders for real.
const cancelRule = { AiCancelView: false, AiCancelGate: false };

describe("PromptTrafficPanel", () => {
  it("offers and selects trace streams from the Vuex stream-list payload", async () => {
    const wrapper = shallowMount(PromptTrafficPanel, {
      props: {
        orgId: "team1",
        prompt: { name: "o2-ai-prompt-e2e" } as any,
        version: { version: 3 } as any,
      },
      global: {
        stubs: {
          ...cancelRule,
          OSelect: {
            props: ["options", "modelValue"],
            template:
              '<div :data-options="options.map((option) => option.value).join(\',\')" :data-model="modelValue" />',
          },
          OTable: {
            name: "OTable",
            props: ["columns"],
            template: '<div class="table" />',
          },
        },
      },
    });
    await flushPromises();

    expect(mocks.getStreams).toHaveBeenCalledWith("traces", false, false);
    const selector = wrapper.find('[data-test="prompt-traffic-stream"]');
    expect(selector.attributes("data-options")).toContain("default");
    expect(selector.attributes("data-model")).toBe("default");

    const tables = wrapper.findAllComponents({ name: "OTable" });
    const breakdownColumns = tables[0].props("columns") as any[];
    expect(
      breakdownColumns
        .find((column) => column.id === "p50_latency_ms")
        .accessorFn({ p50_latency_ms: 2725.659 }),
    ).toBe("2726");
    expect(
      breakdownColumns
        .find((column) => column.id === "cost")
        .accessorFn({ cost: 0.0062300920000000004 }),
    ).toBe("$0.0062");
    const recentColumns = tables[1].props("columns") as any[];
    const timeColumn = recentColumns.find((column) => column.id === "timestamp");
    expect(timeColumn.accessorFn({ timestamp: 1790160215949866 })).toBe(
      "formatted:1790160215949.866:UTC",
    );
    expect(
      recentColumns.find((column) => column.id === "latencyMs").accessorFn({ latencyMs: 2725.659 }),
    ).toBe("2726");
    expect(
      recentColumns
        .find((column) => column.id === "cost")
        .accessorFn({ cost: 0.0062300920000000004 }),
    ).toBe("$0.0062");
  });

  it("selects the customer LLM stream with the newest traffic, not the first listed", async () => {
    const original = mocks.traces.list;
    mocks.traces.list = [
      { name: "_evaluator", stats: { doc_time_max: 99 } },
      { name: "older", stats: { doc_time_max: 1 } },
      { name: "newer", stats: { doc_time_max: 9 } },
    ] as typeof original;
    const wrapper = shallowMount(PromptTrafficPanel, {
      props: {
        orgId: "team1",
        prompt: { name: "p" } as Prompt,
        version: { version: 1 } as PromptVersion,
      },
      global: {
        stubs: {
          ...cancelRule,
          OSelect: { props: ["modelValue"], template: '<div :data-model="modelValue" />' },
        },
      },
    });
    await flushPromises();

    expect(wrapper.find('[data-test="prompt-traffic-stream"]').attributes("data-model")).toBe(
      "newer",
    );
    mocks.traces.list = original;
  });

  it("keeps a stream the user picked while the busiest one was still being looked up", async () => {
    const lookup = Promise.withResolvers<string>();
    mocks.busiest = lookup.promise;
    const original = mocks.traces.list;
    mocks.traces.list = [{ name: "default" }, { name: "mine" }];
    const wrapper = shallowMount(PromptTrafficPanel, {
      props: {
        orgId: "team1",
        prompt: { name: "p" } as Prompt,
        version: { version: 1 } as PromptVersion,
      },
      global: {
        stubs: {
          ...cancelRule,
          OSelect: {
            props: ["modelValue"],
            emits: ["update:modelValue"],
            template: '<div :data-model="modelValue" />',
          },
        },
      },
    });
    await flushPromises();
    const select = wrapper.findComponent('[data-test="prompt-traffic-stream"]');
    select.vm.$emit("update:modelValue", "mine");

    lookup.resolve("default");
    await flushPromises();
    expect(wrapper.find('[data-test="prompt-traffic-stream"]').attributes("data-model")).toBe(
      "mine",
    );
    mocks.busiest = null;
    mocks.traces.list = original;
  });

  it("opens an attributed call's trace in a new tab", async () => {
    const open = vi.spyOn(globalThis, "open").mockReturnValue(null);
    const wrapper = shallowMount(PromptTrafficPanel, {
      props: {
        orgId: "team1",
        prompt: { name: "p" } as Prompt,
        version: { version: 1 } as PromptVersion,
      },
      global: {
        stubs: { ...cancelRule, OTable: { name: "OTable", template: '<div class="table" />' } },
      },
    });
    await flushPromises();

    wrapper
      .findAllComponents({ name: "OTable" })[1]
      .vm.$emit("row-click", { traceId: "trace-9", spanId: "span-2", timestamp: 5_000_000_000 });

    expect(mocks.resolve).toHaveBeenCalledWith({
      name: "traceDetails",
      query: {
        org_identifier: "team1",
        stream: "default",
        trace_id: "trace-9",
        span_id: "span-2",
        from: "1400000000",
        to: "8600000000",
      },
    });
    expect(open).toHaveBeenCalledWith(
      "/web/traces/trace-details?trace_id=trace-9",
      "_blank",
      "noopener,noreferrer",
    );
    open.mockRestore();
  });

  it("shows one empty state when a finished read found no calls, and the stats once it did", async () => {
    const mountPanel = () =>
      shallowMount(PromptTrafficPanel, {
        props: {
          orgId: "team1",
          prompt: { name: "p" } as Prompt,
          version: { version: 1 } as PromptVersion,
        },
        global: { stubs: cancelRule },
      });
    mocks.lastRunAt = Date.now();
    const empty = mountPanel();
    await flushPromises();
    expect(empty.find('[data-test="prompt-traffic-empty"]').exists()).toBe(true);
    expect(empty.find('[data-test="prompt-traffic-breakdown"]').exists()).toBe(false);

    mocks.calls = 3;
    const busy = mountPanel();
    await flushPromises();
    expect(busy.find('[data-test="prompt-traffic-empty"]').exists()).toBe(false);
    expect(busy.find('[data-test="prompt-traffic-breakdown"]').exists()).toBe(true);
    mocks.lastRunAt = null;
    mocks.calls = 0;
  });
});
