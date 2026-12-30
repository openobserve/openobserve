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
    props: ["scope", "queues", "loading", "disabled"],
    emits: ["select"],
    template: `<div class="items" :data-scope="scope" :data-queues="(queues || []).length" />`,
  },
}));

import { defineComponent, ref } from "vue";
import type { LlmQueue } from "@/services/llm-queues.service";
import AddToQueueSubmenu from "./AddToQueueSubmenu.vue";
import { useEnqueueTarget, type EnqueueTarget } from "./useEnqueueTarget";

const TARGET: EnqueueTarget = {
  scope: "span",
  targetId: "span-1",
  traceId: "trace-1",
  refTimestamp: 1_700_000_000_000_000,
};
const QUEUE: LlmQueue = {
  id: "q1",
  name: "Safety",
  description: null,
  targetDatasetId: null,
  targetDatasetName: null,
  allowedRefTypes: ["span"],
  scoreConfigs: [],
  reviewedCount: 0,
  totalCount: 0,
};

// Mirrors the actions-menu host: the menu unmounts the submenu as soon as an item is picked.
const MenuHost = defineComponent({
  components: { AddToQueueSubmenu },
  setup() {
    const menuOpen = ref(true);
    const { queues, loading, loadQueues, enqueue } = useEnqueueTarget(() => TARGET);
    async function onSelect(queue: LlmQueue) {
      menuOpen.value = false;
      await enqueue(queue);
    }
    return { menuOpen, queues, loading, loadQueues, onSelect };
  },
  template: `<AddToQueueSubmenu
    v-if="menuOpen"
    scope="span"
    :queues="queues"
    :loading="loading"
    label="Add span to queue"
    @open="loadQueues"
    @select="onSelect"
  />`,
});

function mountHost() {
  return mount(MenuHost);
}

function pick(wrapper: ReturnType<typeof mountHost>) {
  wrapper.findComponent({ name: "AddToQueueMenuItems" }).vm.$emit("select", QUEUE);
}

beforeEach(() => {
  mockListQueues.mockReset().mockResolvedValue([QUEUE]);
  mockAddToQueue.mockReset().mockResolvedValue({ enqueued: 1, skipped: 0, errors: [] });
  mockToast.mockReset();
});

describe("AddToQueueSubmenu", () => {
  it("asks the host for queues only when it opens", async () => {
    const wrapper = mount(AddToQueueSubmenu, {
      props: { scope: "span", queues: [QUEUE], label: "Add span to queue" },
    });
    expect(wrapper.emitted("open")).toBeUndefined();
    await wrapper.find(".sub-trigger").trigger("click");
    expect(wrapper.emitted("open")).toHaveLength(1);
    expect(wrapper.find(".items").attributes("data-queues")).toBe("1");
    expect(wrapper.find(".items").attributes("data-scope")).toBe("span");
  });

  it("offers no queue while the host adds", () => {
    const wrapper = mount(AddToQueueSubmenu, {
      props: { scope: "span", queues: [QUEUE], label: "Add span to queue", disabled: true },
    });
    expect(wrapper.findComponent({ name: "AddToQueueMenuItems" }).props("disabled")).toBe(true);
  });

  it("hands the picked queue to the host", () => {
    const wrapper = mount(AddToQueueSubmenu, {
      props: { scope: "span", queues: [QUEUE], label: "Add span to queue" },
    });
    wrapper.findComponent({ name: "AddToQueueMenuItems" }).vm.$emit("select", QUEUE);
    expect(wrapper.emitted("select")?.[0]).toEqual([QUEUE]);
  });

  it("finishes the add after the menu closes and keeps the queues across reopens", async () => {
    const wrapper = mountHost();
    await wrapper.find(".sub-trigger").trigger("click");
    await flushPromises();
    pick(wrapper);
    await flushPromises();

    expect(wrapper.findComponent(AddToQueueSubmenu).exists()).toBe(false);
    expect(mockAddToQueue).toHaveBeenCalledWith("test-org", "q1", [TARGET]);
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));

    wrapper.vm.menuOpen = true;
    await flushPromises();
    await wrapper.find(".sub-trigger").trigger("click");
    await flushPromises();
    expect(mockListQueues).toHaveBeenCalledTimes(1);
    expect(wrapper.find(".items").attributes("data-queues")).toBe("1");
  });

  it("surfaces a failed add after the menu closes", async () => {
    mockAddToQueue.mockRejectedValueOnce(new Error("nope"));
    const wrapper = mountHost();
    await wrapper.find(".sub-trigger").trigger("click");
    await flushPromises();
    pick(wrapper);
    await flushPromises();

    expect(wrapper.findComponent(AddToQueueSubmenu).exists()).toBe(false);
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    expect(mockToast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });
});
