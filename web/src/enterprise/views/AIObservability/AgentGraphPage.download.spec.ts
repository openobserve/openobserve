// Copyright 2026 OpenObserve Inc.
//
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import type { Component } from "vue";

const { chunk, listAgents, getStreams } = vi.hoisted(() => ({
  chunk: {
    downloads: 0,
    failures: 0,
    mounts: 0,
    load: undefined as (() => Promise<Component>) | undefined,
  },
  listAgents: vi.fn(),
  getStreams: vi.fn(),
}));

vi.mock("@/aws-exports", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/aws-exports")>();
  return { default: { ...mod.default, isEnterprise: "true" } };
});
vi.mock("@/services/gen-ai-agent-mapping.service", () => ({ default: { listAgents } }));
vi.mock("@/composables/useStreams", () => ({ default: () => ({ getStreams }) }));
// Keeps the component's own loader, to compare the promises it hands out.
vi.mock("vue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vue")>();
  return {
    ...actual,
    defineAsyncComponent: (load: () => Promise<Component>) => {
      chunk.load = load;
      return actual.defineAsyncComponent(load);
    },
  };
});
vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "test-org" } } }),
}));
vi.mock("@/stores", () => ({
  default: { state: { selectedOrganization: { identifier: "test-org" } } },
}));
vi.mock("vue-router", () => ({
  useRoute: () => ({ query: {} }),
  useRouter: () => ({ replace: () => Promise.resolve(), resolve: () => ({ href: "" }) }),
}));
vi.mock("vue-i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-i18n")>()),
  useI18n: () => ({ t: (key: string) => key }),
}));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/enterprise/components/AIObservability/AiPageShell.vue", () => ({
  default: { name: "AiPageShell", template: `<div><slot /></div>` },
}));
vi.mock("@/enterprise/components/AIObservability/AiScopeBar.vue", () => ({
  default: { name: "AiScopeBar", template: `<div />` },
}));

const AGENT = {
  name: "sre_agent",
  id: null,
  source_stream: "agent_traces",
  source_stream_type: "traces",
};
const GRAPH = '[data-test="graph"]';

const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await flushPromises();
    await vi.dynamicImportSettled();
  }
};

async function openPage() {
  vi.resetModules();
  vi.doMock("@/plugins/traces/ServiceGraph.vue", () => {
    chunk.downloads++;
    if (chunk.failures > 0) {
      chunk.failures--;
      throw new Error("Failed to fetch dynamically imported module");
    }
    return {
      __esModule: true,
      default: {
        name: "ServiceGraph",
        props: ["streamFilter"],
        template: `<div data-test="graph" :data-stream="streamFilter" />`,
        mounted: () => void chunk.mounts++,
      },
    };
  });
  let answerAgents!: (list: unknown[]) => void;
  listAgents.mockReturnValue(
    new Promise((resolve) => {
      answerAgents = (agents) => resolve({ agents });
    }),
  );
  const { default: AgentGraphPage } = await import("./AgentGraphPage.vue");
  const errorHandler = vi.fn();
  const wrapper = mount(AgentGraphPage, { global: { config: { errorHandler } } });
  await settle();
  return { wrapper, answerAgents, errorHandler };
}

beforeEach(() => {
  Object.assign(chunk, { downloads: 0, failures: 0, mounts: 0 });
  localStorage.clear();
  getStreams.mockResolvedValue({ list: [{ name: "llm_traces", settings: {} }] });
});

describe("AgentGraphPage graph download", () => {
  it("downloads the graph while the agents are read, and mounts it only once the scope is known", async () => {
    const { wrapper, answerAgents } = await openPage();
    expect(chunk.downloads).toBe(1);
    expect(chunk.mounts).toBe(0);

    answerAgents([AGENT]);
    await settle();
    expect(wrapper.find(GRAPH).attributes("data-stream")).toBe("agent_traces");
    expect(chunk).toMatchObject({ downloads: 1, mounts: 1 });
  });

  it("imports the graph again when it mounts after a failed early download", async () => {
    chunk.failures = 1;
    const { wrapper, answerAgents, errorHandler } = await openPage();
    expect(chunk.downloads).toBe(1);
    expect(errorHandler).not.toHaveBeenCalled();

    answerAgents([AGENT]);
    await settle();
    expect(chunk.downloads).toBe(2);
    expect(wrapper.find(GRAPH).exists()).toBe(true);
  });

  it("reports the failure once, from the mounted graph, when the download keeps failing", async () => {
    chunk.failures = 9;
    const { wrapper, answerAgents, errorHandler } = await openPage();
    answerAgents([AGENT]);
    await settle();
    expect(errorHandler).toHaveBeenCalledTimes(1);
    expect(wrapper.find(GRAPH).exists()).toBe(false);
  });

  it("starts nothing more when the user leaves before the scope is known", async () => {
    const { wrapper, answerAgents } = await openPage();
    wrapper.unmount();
    answerAgents([AGENT]);
    await settle();
    expect(chunk).toMatchObject({ downloads: 1, mounts: 0 });
  });

  it("shares one pending import, and starts a new one after a failure", async () => {
    chunk.failures = 1;
    const { answerAgents } = await openPage();
    // The early download has failed by now, so this is a new import.
    const second = chunk.load!();
    expect(chunk.load!()).toBe(second);
    answerAgents([AGENT]);
    await settle();
    expect(chunk).toMatchObject({ downloads: 2, mounts: 1 });
    expect(chunk.load!()).toBe(second);

    chunk.failures = 9;
    await openPage();
    const failed = chunk.load!();
    await expect(failed).rejects.toThrow();
    const retried = chunk.load!();
    expect(retried).not.toBe(failed);
    await expect(retried).rejects.toThrow();
  });
});
