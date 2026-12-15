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
//
// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const mockListQueues = vi.fn();
const mockAddToQueue = vi.fn();
const mockToast = vi.fn();

vi.mock("@/services/llm-queues.service", () => ({
  default: { list: (...args: unknown[]) => mockListQueues(...args) },
}));

vi.mock("@/services/llm-discovery.service", () => ({
  default: { addToQueue: (...args: unknown[]) => mockAddToQueue(...args) },
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: unknown[]) => mockToast(...args),
}));

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/types/i18n")>();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

vi.mock("vuex", () => ({
  useStore: () => ({ state: { selectedOrganization: { identifier: "test-org" } } }),
}));

vi.mock("@/lib/overlay/Dropdown/ODropdownSub.vue", () => ({
  default: {
    name: "ODropdownSub",
    props: ["textValue"],
    emits: ["update:open"],
    template: `<div class="sub"><button class="sub-trigger" @click="$emit('update:open', true)"><slot name="trigger" /></button><slot /></div>`,
  },
}));

vi.mock("./AddToQueueMenuItems.vue", () => ({
  default: {
    name: "AddToQueueMenuItems",
    props: ["scope", "queues", "loading"],
    emits: ["select"],
    template: `<div class="items" :data-scope="scope" :data-queues="(queues || []).length" />`,
  },
}));

import AddToQueueSubmenu from "./AddToQueueSubmenu.vue";

const TARGET = {
  scope: "span" as const,
  targetId: "span-1",
  traceId: "trace-1",
  refTimestamp: 1_700_000_000_000_000,
};
const QUEUE = { id: "q1", name: "Safety", allowedRefTypes: ["span"], scoreConfigs: [] };

function mountSubmenu() {
  return mount(AddToQueueSubmenu, { props: { target: TARGET, label: "Add span to queue" } });
}

beforeEach(() => {
  mockListQueues.mockReset().mockResolvedValue([QUEUE]);
  mockAddToQueue.mockReset().mockResolvedValue(1);
  mockToast.mockReset();
});

describe("AddToQueueSubmenu", () => {
  it("loads the queues only when the submenu opens, and only once", async () => {
    const wrapper = mountSubmenu();
    await flushPromises();
    expect(mockListQueues).not.toHaveBeenCalled();

    await wrapper.find(".sub-trigger").trigger("click");
    await flushPromises();
    await wrapper.find(".sub-trigger").trigger("click");
    await flushPromises();

    expect(mockListQueues).toHaveBeenCalledTimes(1);
    expect(wrapper.find(".items").attributes("data-queues")).toBe("1");
    expect(wrapper.find(".items").attributes("data-scope")).toBe("span");
  });

  it("adds the span to the picked queue and reports it", async () => {
    const wrapper = mountSubmenu();
    wrapper.findComponent({ name: "AddToQueueMenuItems" }).vm.$emit("select", QUEUE);
    await flushPromises();

    expect(mockAddToQueue).toHaveBeenCalledWith("test-org", "q1", [TARGET]);
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    expect(wrapper.emitted("annotated")?.[0]).toEqual([QUEUE]);
  });

  it("surfaces a failed add without reporting success", async () => {
    mockAddToQueue.mockRejectedValueOnce(new Error("nope"));
    const wrapper = mountSubmenu();
    wrapper.findComponent({ name: "AddToQueueMenuItems" }).vm.$emit("select", QUEUE);
    await flushPromises();

    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    expect(wrapper.emitted("annotated")).toBeUndefined();
  });
});
