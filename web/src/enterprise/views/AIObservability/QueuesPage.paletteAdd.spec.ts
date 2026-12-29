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
// A Command K pick opens the new annotation queue drawer the page's own button opens.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { route, mockReplace } = vi.hoisted(() => ({
  route: { name: "aiQueues", query: {} as Record<string, string> },
  mockReplace: vi.fn(),
}));

vi.mock("@/services/llm-queues.service", () => ({
  default: { list: vi.fn(() => Promise.resolve([])) },
}));
vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({ state: { selectedOrganization: { identifier: "test-org" } } })),
}));
vi.mock("vue-router", async () => {
  const { reactive } = await import("vue");
  route.query = reactive(route.query);
  return {
    useRoute: () => route,
    useRouter: () => ({ push: vi.fn(), replace: mockReplace }),
  };
});
vi.mock("@/types/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/types/i18n")>();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});
vi.mock("@/lib/core/PageLayout/OPageLayout.vue", () => ({
  default: { name: "OPageLayout", template: "<div><slot name='actions' /><slot /></div>" },
}));
vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: { name: "OTable", props: ["data", "columns"], template: "<div />" },
}));

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import QueuesPage from "./QueuesPage.vue";

let wrapper: VueWrapper;
const mountPage = async () => {
  wrapper = mount(QueuesPage, {
    global: { plugins: [withQueryClient()], stubs: { ODrawer: true } },
  });
  await flushPromises();
};
const open = () => (wrapper.vm as unknown as { createOpen: boolean }).createOpen;

beforeEach(() => {
  for (const key of Object.keys(route.query)) delete route.query[key];
  mockReplace.mockReset();
});
afterEach(() => wrapper?.unmount());

describe("QueuesPage Command K pick", () => {
  it("opens the new queue drawer for a pick that arrives with the page, and drops the params", async () => {
    Object.assign(route.query, { org_identifier: "o", action: "add", palette_intent: "a" });
    await mountPage();
    expect(open()).toBe(true);
    expect(mockReplace).toHaveBeenCalledWith({ query: { org_identifier: "o" } });
  });

  it("opens the drawer again on a repeat pick after it was closed", async () => {
    await mountPage();
    Object.assign(route.query, { action: "add", palette_intent: "a" });
    await nextTick();
    expect(open()).toBe(true);
    (wrapper.vm as unknown as { createOpen: boolean }).createOpen = false;
    Object.assign(route.query, { action: "add", palette_intent: "b" });
    await nextTick();
    expect(open()).toBe(true);
  });

  it("opens nothing for a link without a nonce", async () => {
    Object.assign(route.query, { action: "add" });
    await mountPage();
    expect(open()).toBe(false);
  });
});
