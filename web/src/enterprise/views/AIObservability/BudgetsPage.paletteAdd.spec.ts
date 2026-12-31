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
//
// @vitest-environment jsdom
//
// A Command K pick opens the new cost alert dialog, once the page knows it can: a stream to budget on and a readable folder.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, shallowMount, type VueWrapper } from "@vue/test-utils";
import { nextTick, ref } from "vue";

const { route, mockReplace, streams, listFolders, schema } = vi.hoisted(() => ({
  route: { name: "aiBudgets", query: {} as Record<string, string> },
  mockReplace: vi.fn(),
  streams: { value: [] as string[] },
  listFolders: vi.fn(),
  schema: vi.fn(),
}));

vi.mock("@/plugins/traces/composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery: vi.fn(async () => []), cancelAll: vi.fn() }),
}));
vi.mock("@/enterprise/composables/useLlmPageScope", () => ({
  useLlmPageScope: () => ({
    stream: ref("llm"),
    availableStreams: ref(streams.value),
    load: vi.fn(),
  }),
}));
vi.mock("@/enterprise/composables/useAgentScope", () => ({
  storedScope: () => ({ stream: "llm" }),
}));
vi.mock("@/enterprise/composables/useAiDateController", () => ({
  useAiDateController: () => ({ timeRange: ref({ startTime: 100, endTime: 200 }) }),
}));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStream: () => schema() }),
}));
vi.mock("@/utils/commons", () => ({
  getFoldersListByType: () => listFolders(),
  createFolderByType: vi.fn(),
}));
vi.mock("@/services/alerts", () => ({
  default: { listByFolderId: async () => ({ data: { list: [] } }), get_by_alert_id: vi.fn() },
}));
vi.mock("@/services/alert_destination", () => ({
  default: { list: vi.fn(async () => ({ data: [] })) },
}));
vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "o" }, timezone: "UTC" } }),
}));
vi.mock("vue-router", async () => {
  const { reactive } = await import("vue");
  route.query = reactive(route.query);
  return {
    useRoute: () => route,
    useRouter: () => ({ push: vi.fn(), replace: mockReplace }),
  };
});

import BudgetsPage from "./BudgetsPage.vue";

let wrapper: VueWrapper;
const dialogOpen = () => (wrapper.vm as unknown as { dialogOpen: boolean }).dialogOpen;
const mountPage = async () => {
  wrapper = shallowMount(BudgetsPage, {
    global: { stubs: { AiPageShell: { template: "<div><slot name='actions' /><slot /></div>" } } },
  });
  await flushPromises();
};

beforeEach(() => {
  for (const key of Object.keys(route.query)) delete route.query[key];
  mockReplace.mockReset();
  streams.value = ["llm"];
  listFolders.mockReset().mockResolvedValue([{ folderId: "f1", name: "AI budgets" }]);
  schema.mockReset().mockResolvedValue({ schema: [] });
});
afterEach(() => wrapper?.unmount());

describe("BudgetsPage Command K pick", () => {
  it("opens the new cost alert dialog for a pick that arrives with the page, and drops the params", async () => {
    Object.assign(route.query, { org_identifier: "o", action: "add", palette_intent: "a" });
    await mountPage();
    expect(dialogOpen()).toBe(true);
    expect(mockReplace).toHaveBeenCalledWith({ query: { org_identifier: "o" } });
  });

  it("opens the dialog again on a repeat pick after it was closed", async () => {
    await mountPage();
    Object.assign(route.query, { action: "add", palette_intent: "a" });
    await nextTick();
    await flushPromises();
    expect(dialogOpen()).toBe(true);
    (wrapper.vm as unknown as { dialogOpen: boolean }).dialogOpen = false;
    Object.assign(route.query, { action: "add", palette_intent: "b" });
    await nextTick();
    await flushPromises();
    expect(dialogOpen()).toBe(true);
  });

  it("does not wait for the spend and unpriced reads, only for the folder", async () => {
    schema.mockReturnValue(new Promise(() => {}));
    Object.assign(route.query, { action: "add", palette_intent: "a" });
    await mountPage();
    expect(dialogOpen()).toBe(true);
  });

  it("waits for the folder read before it decides", async () => {
    let answer: (folders: unknown[]) => void = () => {};
    listFolders.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    Object.assign(route.query, { action: "add", palette_intent: "a" });
    await mountPage();
    expect(dialogOpen()).toBe(false);
    answer([{ folderId: "f1", name: "AI budgets" }]);
    await flushPromises();
    expect(dialogOpen()).toBe(true);
  });

  it("opens nothing while no LLM stream exists, as the disabled button does", async () => {
    streams.value = [];
    Object.assign(route.query, { action: "add", palette_intent: "a" });
    await mountPage();
    expect(dialogOpen()).toBe(false);
  });

  it("opens nothing when the budgets folder is not readable", async () => {
    listFolders.mockRejectedValue({ response: { status: 403 } });
    Object.assign(route.query, { action: "add", palette_intent: "a" });
    await mountPage();
    expect(dialogOpen()).toBe(false);
  });

  it("opens nothing for a link without a nonce", async () => {
    Object.assign(route.query, { action: "add" });
    await mountPage();
    expect(dialogOpen()).toBe(false);
  });
});
