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
//
// The detail page is a pointer list: it shows only what the queue-item API
// carries, derives the status counts client-side, and hands a specific item to
// the Workbench. These pin those three things.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "@/composables/query/queryClient";
import { llmQueueKeys } from "@/services/llm-queues.service.querykeys";

const mockGetQueue = vi.fn();
const mockListItems = vi.fn();
const mockRemoveItems = vi.fn();
const mockConfirm = vi.fn();
const mockToast = vi.fn();
const mockPush = vi.fn();
const mockBack = vi.fn();

vi.mock("@/services/llm-queues.service", () => ({
  default: {
    get: (...args: any[]) => mockGetQueue(...args),
    listItems: (...args: any[]) => mockListItems(...args),
    removeItems: (...args: unknown[]) => mockRemoveItems(...args),
  },
}));

vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: (...args: unknown[]) => mockConfirm(...args) }),
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockToast(...args),
}));

vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({ state: { selectedOrganization: { identifier: "test-org" } } })),
}));

vi.mock("vue-router", () => ({
  useRouter: vi.fn(() => ({ push: mockPush, back: mockBack })),
  useRoute: vi.fn(() => ({ params: { id: "q1" }, query: {} })),
}));

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

vi.mock("@/lib/core/PageLayout/OPageLayout.vue", () => ({
  default: {
    name: "OPageLayout",
    props: ["back"],
    template: `<div class="o-page-layout">
      <button v-if="back" data-test="app-page-header-back" @click="back.onClick?.()" />
      <slot name="actions" /><slot name="subnav" /><slot />
    </div>`,
  },
}));

vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: ["data", "columns"],
    emits: ["rowClick"],
    template: `<div class="o-table" :data-rows="(data || []).map(r => r.id).join(',')">
      <slot name="toolbar" />
      <template v-for="row in data" :key="row.id"><slot name="cell-actions" :row="row" /></template>
    </div>`,
  },
}));

vi.mock("@/lib/data/StatStrip/OStatStrip.vue", () => ({
  default: {
    name: "OStatStrip",
    props: ["items", "selectedKeys"],
    emits: ["update:selectedKeys"],
    template: `<div class="o-stat-strip" :data-selected="(selectedKeys || []).join(',')"
      :data-stats="(items || []).map(i => i.key + ':' + i.value).join(',')" />`,
  },
}));

import { mount, flushPromises } from "@vue/test-utils";
import QueueDetailPage from "./QueueDetailPage.vue";

const QUEUE = {
  id: "q1",
  name: "Hallucination triage",
  description: "Faithfulness failures",
  targetDatasetId: "d1",
  targetDatasetName: "Hallucination goldens",
  allowedRefTypes: ["trace"],
  scoreConfigs: [{ scoreConfigId: "s1", name: "faithfulness", version: 2, dataType: "numeric" }],
  reviewedCount: 1,
  totalCount: 3,
};

const ITEMS = [
  { id: "i1", refType: "trace", refId: "trace-1", refTraceId: null, status: "pending" },
  { id: "i2", refType: "span", refId: "span-1", refTraceId: "trace-2", status: "reviewed" },
  { id: "i3", refType: "trace", refId: "trace-3", refTraceId: null, status: "pending" },
];

async function mountPage() {
  const wrapper = mount(QueueDetailPage);
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  mockGetQueue.mockReset().mockResolvedValue(QUEUE);
  mockListItems.mockReset().mockResolvedValue(ITEMS);
  mockToast.mockReset();
  mockRemoveItems.mockReset().mockResolvedValue(1);
  mockConfirm.mockReset().mockResolvedValue(true);
  mockPush.mockReset();
  mockBack.mockReset();
});

describe("QueueDetailPage", () => {
  it("uses real browser back when there's history to pop, instead of the bare Queues list", async () => {
    window.history.pushState({ back: "/previous" }, "", "/previous-fake-url");
    const wrapper = await mountPage();
    mockPush.mockClear();

    await wrapper.get('[data-test="app-page-header-back"]').trigger("click");

    expect(mockBack).toHaveBeenCalledTimes(1);
    expect(mockPush).not.toHaveBeenCalled();
    window.history.replaceState(null, "");
  });

  it("loads the queue and its items, and derives the status counts", async () => {
    const wrapper = await mountPage();

    expect(mockGetQueue).toHaveBeenCalledWith("test-org", "q1");
    expect(mockListItems).toHaveBeenCalledWith("test-org", "q1");
    expect(wrapper.find(".o-stat-strip").attributes("data-stats")).toBe(
      "pending:2,reviewed:1,all:3",
    );
  });

  it("filters the table to the picked statuses, ORing them, and back", async () => {
    const wrapper = await mountPage();
    const strip = wrapper.findComponent({ name: "OStatStrip" });
    const rows = () => wrapper.find(".o-table").attributes("data-rows");

    strip.vm.$emit("update:selectedKeys", ["reviewed"]);
    await wrapper.vm.$nextTick();
    expect(rows()).toBe("i2");

    strip.vm.$emit("update:selectedKeys", ["reviewed", "pending"]);
    await wrapper.vm.$nextTick();
    expect(rows()).toBe("i1,i2,i3");

    strip.vm.$emit("update:selectedKeys", ["pending"]);
    await wrapper.vm.$nextTick();
    expect(rows()).toBe("i1,i3");

    strip.vm.$emit("update:selectedKeys", []);
    await wrapper.vm.$nextTick();
    expect(rows()).toBe("i1,i2,i3");
  });

  it("shows Review as an icon named by aria-label and tooltip, Review again once reviewed", async () => {
    const wrapper = await mountPage();
    for (const [id, label, icon] of [
      ["i1", "aiObservability.queues.review", "play-arrow"],
      ["i2", "aiObservability.queues.detail.reviewAgain", "replay"],
    ]) {
      const button = wrapper.findComponent(`[data-test="ai-queue-detail-review-${id}"]`);
      expect(button.props("size")).toBe("icon-sm");
      expect(button.props("iconLeft")).toBe(icon);
      expect(button.text()).toBe("");
      expect(button.attributes("aria-label")).toBe(label);
      expect(button.findComponent({ name: "OTooltip" }).props("content")).toBe(label);
    }
  });

  it("opens the Workbench on the clicked item, and without one from the header action", async () => {
    const wrapper = await mountPage();

    await wrapper.find('[data-test="ai-queue-detail-review-i3"]').trigger("click");
    expect(mockPush).toHaveBeenCalledWith({
      name: "aiQueueWorkbench",
      params: { id: "q1" },
      query: { org_identifier: "test-org", item: "i3" },
    });

    mockPush.mockReset();
    await wrapper.find('[data-test="ai-queue-detail-start-review"]').trigger("click");
    expect(mockPush).toHaveBeenCalledWith({
      name: "aiQueueWorkbench",
      params: { id: "q1" },
      query: { org_identifier: "test-org" },
    });
  });

  it("removes an item from the queue after confirmation and reloads the list", async () => {
    const wrapper = await mountPage();
    mockListItems.mockResolvedValue(ITEMS.filter((i) => i.id !== "i2"));

    await wrapper.find('[data-test="ai-queue-detail-remove-i2"]').trigger("click");
    await flushPromises();

    expect(mockConfirm).toHaveBeenCalledWith(expect.objectContaining({ messageName: "span-1" }));
    expect(mockRemoveItems).toHaveBeenCalledWith("test-org", "q1", ["i2"]);
    expect(mockPush).not.toHaveBeenCalled();
    expect(wrapper.find(".o-table").attributes("data-rows")).toBe("i1,i3");
  });

  it("marks the cached queue progress stale once an item is removed", async () => {
    const key = llmQueueKeys.list("test-org");
    queryClient.setQueryData(key, []);
    const wrapper = await mountPage();
    await wrapper.find('[data-test="ai-queue-detail-remove-i2"]').trigger("click");
    await flushPromises();
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it("keeps the item when the removal is cancelled", async () => {
    mockConfirm.mockResolvedValue(false);
    const wrapper = await mountPage();

    await wrapper.find('[data-test="ai-queue-detail-remove-i1"]').trigger("click");
    await flushPromises();

    expect(mockRemoveItems).not.toHaveBeenCalled();
  });

  it("reports a failed load", async () => {
    mockGetQueue.mockRejectedValueOnce(new Error("nope"));
    await mountPage();

    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
  });
});
