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
// The item navigator has to let a reviewer tell items apart before opening
// them. A bare target id cannot do that, so each entry leads with the stored
// first-user-turn preview and demotes the id to secondary text; an item whose
// trace carried no recognizable input keeps the id as its only label.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { toast } from "@/lib/feedback/Toast/useToast";
import { purgeAllQueries, purgeOrgQueries } from "@/composables/query/queryClient";

const mockGetQueue = vi.fn();
const mockListItems = vi.fn();
const mockListScoreConfigs = vi.fn();
const mockGetItemDetail = vi.fn();
const mockPushToDataset = vi.fn();
const mockSubmitReview = vi.fn();
const mockListReviews = vi.fn();

vi.mock("@/services/llm-queues.service", () => ({
  default: {
    get: (...args: any[]) => mockGetQueue(...args),
    listItems: (...args: any[]) => mockListItems(...args),
    listScoreConfigOptions: (...args: any[]) => mockListScoreConfigs(...args),
    getItemDetail: (...args: any[]) => mockGetItemDetail(...args),
    listReviews: (...args: any[]) => mockListReviews(...args),
    pushToDataset: (...args: any[]) => mockPushToDataset(...args),
    submitReview: (...args: any[]) => mockSubmitReview(...args),
  },
}));

const mobile = vi.hoisted(() => ({ value: false }));
vi.mock("@/composables/useBreakpoint", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useBreakpoint")>();
  return { default: () => ({ ...actual.default(), isMobile: mobile }) };
});

vi.mock("@/services/llm-datasets.service", () => ({
  default: { list: vi.fn().mockResolvedValue([]) },
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));

vi.mock("vuex", () => ({
  useStore: vi.fn(() => ({ state: { selectedOrganization: { identifier: "test-org" } } })),
}));

const mockPush = vi.hoisted(() => vi.fn());

vi.mock("vue-router", () => ({
  useRouter: vi.fn(() => ({ push: mockPush })),
  useRoute: vi.fn(() => ({ params: { id: "q1" }, query: {} })),
}));

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

vi.mock("vue-i18n", () => ({
  useI18n: vi.fn(() => ({ t: (key: string) => key })),
}));

vi.mock("@/lib/core/PageLayout/OPageLayout.vue", () => ({
  default: { name: "OPageLayout", template: `<div><slot name="actions" /><slot /></div>` },
}));

import QueueWorkbenchPage from "./QueueWorkbenchPage.vue";
import { reviewWrites } from "./reviewWrites";

function item(overrides: Record<string, unknown>) {
  return {
    id: "item",
    queueId: "q1",
    queueName: "Helpfulness review",
    refType: "trace",
    refId: "01a0af9a082773719d708c1a8f000000",
    refTraceId: null,
    refTraceStartTime: 1_700_000_000_000_000,
    inputPreview: null,
    status: "pending",
    reviewedAt: null,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

// The lock composable loads before this file's vuex mock, so it reads the real injected store.
async function mountPage(
  features: Record<string, string> = {},
  stubs: Record<string, unknown> = {},
) {
  const wrapper = mount(QueueWorkbenchPage, {
    attachTo: document.body,
    global: {
      provide: { store: { state: { zoConfig: { features } } } },
      stubs: {
        OTabs: { template: `<div><slot /></div>` },
        OTab: { template: `<div class="o-tab"><slot /></div>` },
        OButton: true,
        OIcon: true,
        OTag: true,
        OSpinner: true,
        OProgressBar: true,
        OSlider: true,
        ORadioGroup: true,
        ORadio: true,
        OTextarea: true,
        OTagInput: true,
        OSelect: true,
        OTooltip: true,
        ODrawer: {
          name: "ODrawer",
          props: ["open", "primaryButtonLoading", "primaryButtonDisabled"],
          emits: ["update:open", "click:primary", "click:secondary"],
          template: `<div><slot /></div>`,
        },
        ReviewContentBox: true,
        "i18n-t": true,
        ...stubs,
      },
    },
  });
  await flushPromises();
  return wrapper;
}

// Mounted pages share the review writes and the window key handler.
enableAutoUnmount(afterEach);

beforeEach(() => {
  mockGetQueue.mockReset().mockResolvedValue({
    id: "q1",
    name: "Helpfulness review",
    scoreConfigs: [],
    targetDatasetId: null,
  });
  mockListScoreConfigs.mockReset().mockResolvedValue([]);
  mockListItems.mockReset();
  mockGetItemDetail.mockReset().mockRejectedValue(new Error("no detail"));
  mockPushToDataset.mockReset();
  mockSubmitReview.mockReset();
  mockListReviews.mockReset().mockResolvedValue([]);
  purgeAllQueries();
  // A purge keeps the lock of a write that never settles.
  reviewWrites.clear();
});

describe("QueueWorkbenchPage item navigator", () => {
  it("starts closed on a phone, where it would cover the item under review", async () => {
    mockListItems.mockResolvedValue([item({ id: "a", refId: "trace-a" })]);
    mobile.value = true;
    const phone = await mountPage();
    mobile.value = false;
    expect(phone.find('[data-test="ai-queue-workbench-nav-item-0"]').exists()).toBe(false);
    const desktop = await mountPage();
    expect(desktop.find('[data-test="ai-queue-workbench-nav-item-0"]').exists()).toBe(true);
  });

  it("closes on a phone once an item is picked, and stays open on a desktop", async () => {
    mockListItems.mockResolvedValue([item({ id: "a" }), item({ id: "b" })]);
    const pickSecond = async (phone: boolean) => {
      mobile.value = phone;
      const wrapper = await mountPage();
      (wrapper.vm as any).$.setupState.navCollapsed = false;
      await flushPromises();
      await wrapper.find('[data-test="ai-queue-workbench-nav-item-1"]').trigger("click");
      await flushPromises();
      mobile.value = false;
      return wrapper.find('[data-test="ai-queue-workbench-nav-item-1"]').exists();
    };
    expect(await pickSecond(true)).toBe(false);
    expect(await pickSecond(false)).toBe(true);
  });

  it("starts item detail concurrently with scoped bound score configuration history", async () => {
    mockGetQueue.mockResolvedValueOnce({
      id: "q1",
      name: "Helpfulness review",
      scoreConfigs: [{ rowId: "r1", scoreConfigId: "sc1", version: 1, name: "Helpfulness" }],
      targetDatasetId: null,
    });
    let resolveConfigs!: (rows: never[]) => void;
    mockListScoreConfigs.mockReturnValueOnce(
      new Promise<never[]>((resolve) => {
        resolveConfigs = resolve;
      }),
    );
    const current = item({ id: "pending-item" });
    mockListItems.mockResolvedValue([current]);
    mockGetItemDetail.mockResolvedValue({
      item: current,
      reviews: [],
      content: {},
      machineScores: [],
    });
    const wrapper = await mountPage();
    expect(mockGetItemDetail).toHaveBeenCalledWith("test-org", "q1", "pending-item");
    expect(mockListScoreConfigs).toHaveBeenCalledWith("test-org", {
      entityIds: ["sc1"],
      versionsByEntity: { sc1: [1] },
    });
    expect(wrapper.find('[data-test="ai-queue-workbench-loading"]').exists()).toBe(true);
    resolveConfigs([]);
    await flushPromises();
    expect(wrapper.find('[data-test="ai-queue-workbench-loading"]').exists()).toBe(false);
  });

  it("skips score configuration requests when the queue has no bound configs", async () => {
    mockListItems.mockResolvedValue([]);
    await mountPage();
    expect(mockListScoreConfigs).not.toHaveBeenCalled();
  });

  it("ignores history failures after leaving the workbench", async () => {
    mockGetQueue.mockResolvedValueOnce({
      id: "q1",
      name: "Helpfulness review",
      scoreConfigs: [{ rowId: "r1", scoreConfigId: "sc1", version: 1, name: "Helpfulness" }],
      targetDatasetId: null,
    });
    let rejectConfigs!: (error: Error) => void;
    mockListScoreConfigs.mockReturnValueOnce(
      new Promise<never>((_resolve, reject) => {
        rejectConfigs = reject;
      }),
    );
    mockListItems.mockResolvedValue([]);
    const wrapper = await mountPage();
    wrapper.unmount();
    vi.mocked(toast).mockClear();
    rejectConfigs(new Error("stale history"));
    await flushPromises();
    expect(toast).not.toHaveBeenCalled();
  });

  it("clears distilling state when dismissed mid-request and reopened before settlement", async () => {
    mockGetQueue.mockResolvedValueOnce({
      id: "q1",
      name: "Helpfulness review",
      scoreConfigs: [],
      targetDatasetId: "ds-1",
    });
    const reviewed = item({ id: "a", refId: "trace-a", status: "reviewed", reviewedAt: 10 });
    mockListItems.mockResolvedValue([reviewed]);
    mockGetItemDetail.mockResolvedValue({
      item: reviewed,
      sourceStream: "traces",
      content: { input: null, output: null, trace: [] },
      machineScores: [],
      reviews: [{ submissionId: "sub-1", scores: [], comments: null, createdAt: 10 }],
    });
    let resolveFirst!: (value: { created: boolean }) => void;
    mockPushToDataset
      .mockReturnValueOnce(
        new Promise<{ created: boolean }>((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockResolvedValueOnce({ created: true });

    const wrapper = await mountPage();
    await wrapper.find('[data-test="ai-queue-workbench-nav-item-0"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-test="ai-queue-workbench-distill-btn"]').trigger("click");
    await flushPromises();

    const drawer = wrapper.getComponent({ name: "ODrawer" });
    expect(drawer.props("open")).toBe(true);
    expect(drawer.props("primaryButtonLoading")).toBe(false);

    wrapper
      .findComponent('[data-test="ai-queue-workbench-distill-expected"]')
      .vm.$emit("update:modelValue", "golden answer");
    await wrapper.vm.$nextTick();

    drawer.vm.$emit("click:primary");
    await wrapper.vm.$nextTick();
    expect(drawer.props("primaryButtonLoading")).toBe(true);

    // Dismiss via Escape/X/backdrop while request is in flight, then reopen.
    drawer.vm.$emit("update:open", false);
    await wrapper.vm.$nextTick();
    expect(drawer.props("open")).toBe(false);
    expect(drawer.props("primaryButtonLoading")).toBe(false);

    await wrapper.find('[data-test="ai-queue-workbench-distill-btn"]').trigger("click");
    await wrapper.vm.$nextTick();
    expect(drawer.props("open")).toBe(true);
    expect(drawer.props("primaryButtonLoading")).toBe(false);

    // Late resolution of the superseded request must not close or wedge the reopened drawer.
    vi.mocked(toast).mockClear();
    resolveFirst({ created: true });
    await flushPromises();
    expect(drawer.props("open")).toBe(true);
    expect(drawer.props("primaryButtonLoading")).toBe(false);
    expect(toast).not.toHaveBeenCalled();

    wrapper
      .findComponent('[data-test="ai-queue-workbench-distill-expected"]')
      .vm.$emit("update:modelValue", "updated golden answer");
    await wrapper.vm.$nextTick();
    drawer.vm.$emit("click:primary");
    await flushPromises();
    expect(mockPushToDataset).toHaveBeenCalledTimes(2);
    expect(drawer.props("open")).toBe(false);
    expect(drawer.props("primaryButtonLoading")).toBe(false);
  });

  it("leads with the input preview and demotes the target id", async () => {
    mockListItems.mockResolvedValue([
      item({ id: "a", refId: "trace-a", inputPreview: "How do I rotate keys?" }),
      item({ id: "b", refId: "trace-b", inputPreview: "Why is the chart flat?" }),
    ]);
    const wrapper = await mountPage();

    const first = wrapper.find('[data-test="ai-queue-workbench-nav-item-0"]');
    expect(first.find('[data-test="ai-queue-workbench-nav-preview-0"]').text()).toBe(
      "How do I rotate keys?",
    );
    expect(first.text()).toContain("trace-a");
    expect(wrapper.find('[data-test="ai-queue-workbench-nav-preview-1"]').text()).toBe(
      "Why is the chart flat?",
    );
  });

  it("falls back to the target id when no preview was captured", async () => {
    mockListItems.mockResolvedValue([item({ id: "a", refId: "trace-a", inputPreview: null })]);
    const wrapper = await mountPage();

    const first = wrapper.find('[data-test="ai-queue-workbench-nav-item-0"]');
    expect(first.find('[data-test="ai-queue-workbench-nav-preview-0"]').exists()).toBe(false);
    expect(first.text()).toContain("trace-a");
  });

  it("adopts the preview the detail endpoint backfills for an older item", async () => {
    const older = item({ id: "a", refId: "trace-a", inputPreview: null });
    mockListItems.mockResolvedValue([older]);
    mockGetItemDetail.mockResolvedValue({
      item: { ...older, inputPreview: "Why is the chart flat?" },
      sourceStream: "traces",
      content: { input: null, output: null, trace: [] },
      machineScores: [],
      reviews: [],
    });
    const wrapper = await mountPage();

    expect(wrapper.find('[data-test="ai-queue-workbench-nav-preview-0"]').text()).toBe(
      "Why is the chart flat?",
    );
  });
});

describe("QueueWorkbenchPage writes that settle late", () => {
  const detailOf = (id: string) => ({
    item: item({ id }),
    sourceStream: "traces",
    content: { input: null, output: null, trace: [] },
    machineScores: [],
    reviews: [{ submissionId: `sub-${id}`, scores: [], comments: null, createdAt: 10 }],
  });

  const BINDING = { rowId: "r1", scoreConfigId: "sc1", version: 1, name: "Helpfulness" };

  async function mountScored(
    items: ReturnType<typeof item>[],
    {
      scoreConfigs = [BINDING],
      stubs = {},
    }: { scoreConfigs?: (typeof BINDING)[]; stubs?: Record<string, unknown> } = {},
  ) {
    mockGetQueue.mockResolvedValue({
      id: "q1",
      name: "Helpfulness review",
      scoreConfigs,
      targetDatasetId: "ds-1",
    });
    mockListItems.mockResolvedValue(items);
    mockGetItemDetail.mockImplementation(async (_org, _queue, id: string) => detailOf(id));
    const wrapper = await mountPage({}, stubs);
    vi.mocked(toast).mockClear();
    return { wrapper, state: (wrapper.vm as any).$.setupState };
  }

  const submitError = expect.objectContaining({
    variant: "error",
    message: "aiObservability.queues.workbench.submitError",
  });

  it("reports a failed review after the reviewer moved to another item, and keeps that item's draft", async () => {
    const write = Promise.withResolvers<void>();
    mockSubmitReview.mockReturnValueOnce(write.promise);
    const { state } = await mountScored([item({ id: "a" }), item({ id: "b" })]);
    state.setDraftValue("sc1", 1);
    void state.submit();
    state.selectItem(1);
    await flushPromises();
    state.setDraftValue("sc1", 0.5);

    write.reject(new Error("500"));
    await flushPromises();

    expect(toast).toHaveBeenCalledExactlyOnceWith(submitError);
    expect(state.currentItem.id).toBe("b");
    expect(state.draft.sc1).toBe(0.5);
    expect(state.items[0].status).toBe("pending");
  });

  it("reports a failed review after the workbench closed", async () => {
    const write = Promise.withResolvers<void>();
    mockSubmitReview.mockReturnValueOnce(write.promise);
    const { wrapper, state } = await mountScored([item({ id: "a" })]);
    state.setDraftValue("sc1", 1);
    void state.submit();
    await flushPromises();
    wrapper.unmount();

    write.reject(new Error("500"));
    await flushPromises();
    expect(toast).toHaveBeenCalledExactlyOnceWith(submitError);
  });

  it("retries a failed review under the same submission id", async () => {
    mockSubmitReview.mockRejectedValueOnce(new Error("500")).mockResolvedValueOnce(undefined);
    const { state } = await mountScored([item({ id: "a" })]);
    state.setDraftValue("sc1", 1);
    await state.submit();
    expect(state.submitting).toBe(false);
    await state.submit();

    const ids = mockSubmitReview.mock.calls.map((call) => call[3].submissionId);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(state.items[0].status).toBe("reviewed");
  });

  it("marks only the submitted item when its review lands after the reviewer moved on", async () => {
    const write = Promise.withResolvers<void>();
    mockSubmitReview.mockReturnValueOnce(write.promise);
    const { state } = await mountScored([item({ id: "a" }), item({ id: "b" }), item({ id: "c" })]);
    state.setDraftValue("sc1", 1);
    void state.submit();
    state.selectItem(1);
    await flushPromises();
    state.setDraftValue("sc1", 0.5);

    write.resolve();
    await flushPromises();

    expect(state.items.map((row: { status: string }) => row.status)).toEqual([
      "reviewed",
      "pending",
      "pending",
    ]);
    expect(state.currentItem.id).toBe("b");
    expect(state.draft.sc1).toBe(0.5);
  });

  const STATUS = '[data-test="ai-queue-workbench-review-status"]';
  const payloads = () => mockSubmitReview.mock.calls.map((call) => ({ item: call[2], ...call[3] }));

  /** Submits item a with a score and comment, then opens item b while the write is in flight. */
  async function submitAndLeave(items = [item({ id: "a" }), item({ id: "b" })]) {
    const write = Promise.withResolvers<void>();
    mockSubmitReview.mockReturnValueOnce(write.promise);
    const mounted = await mountScored(items);
    const { state } = mounted;
    state.setDraftValue("sc1", 1);
    state.comment = "too long";
    void state.submit();
    state.selectItem(1);
    await flushPromises();
    return { ...mounted, write };
  }

  it.each(["button", "keyboard"])(
    "sends one review when the reviewer comes back by %s before the save settles",
    async (how) => {
      const write = Promise.withResolvers<void>();
      mockSubmitReview.mockReturnValueOnce(write.promise);
      const { wrapper, state } = await mountScored([item({ id: "a" }), item({ id: "b" })]);
      const go = async (direction: "next" | "prev") => {
        if (how === "button") {
          await wrapper.find(`[data-test="ai-queue-workbench-${direction}"]`).trigger("click");
        } else {
          const key = direction === "next" ? "ArrowRight" : "ArrowLeft";
          window.dispatchEvent(new KeyboardEvent("keydown", { key }));
        }
        await flushPromises();
      };
      state.setDraftValue("sc1", 1);
      void state.submit();
      await go("next");
      expect(state.currentItem.id).toBe("b");
      expect(wrapper.find(STATUS).exists()).toBe(false);
      await go("prev");
      expect(state.currentItem.id).toBe("a");

      state.setDraftValue("sc1", 0.2);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      void state.submit();
      await flushPromises();
      expect(mockSubmitReview).toHaveBeenCalledOnce();
      expect(wrapper.find(STATUS).text()).toBe("aiObservability.queues.workbench.submitting");

      write.resolve();
      await flushPromises();
      expect(state.items[0].status).toBe("reviewed");
      expect(state.submitting).toBe(false);
    },
  );

  it("sends one review when automatic advance returns to an item that is still saving", async () => {
    const { state, write } = await submitAndLeave();
    mockSubmitReview.mockResolvedValueOnce(undefined);
    state.setDraftValue("sc1", 0.5);
    await state.submit();
    await flushPromises();
    expect(state.items[1].status).toBe("reviewed");
    expect(state.currentItem.id).toBe("a");

    state.setDraftValue("sc1", 0.2);
    void state.submit();
    await flushPromises();
    expect(payloads().map((sent) => sent.item)).toEqual(["a", "b"]);
    write.resolve();
    await flushPromises();
  });

  it("restores a failed review on return and retries it under the same submission id", async () => {
    const { wrapper, state, write } = await submitAndLeave();
    expect(state.comment).toBe("");
    write.reject(new Error("500"));
    await flushPromises();
    expect(state.draft.sc1).toBeUndefined();

    state.selectItem(0);
    await flushPromises();
    expect(state.draft.sc1).toBe(1);
    expect(state.comment).toBe("too long");
    expect(wrapper.find(STATUS).text()).toBe("aiObservability.queues.workbench.submitError");
    mockSubmitReview.mockResolvedValueOnce(undefined);
    await state.submit();

    const [first, retry] = payloads();
    expect(retry).toEqual(first);
    expect(state.items[0].status).toBe("reviewed");
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain("too long");
  });

  it("keeps edits made after the submit when that submit fails", async () => {
    const { state, write } = await submitAndLeave();
    state.selectItem(0);
    await flushPromises();
    state.setDraftValue("sc1", 0.2);
    state.comment = "newer";
    state.selectItem(1);
    await flushPromises();
    write.reject(new Error("500"));
    await flushPromises();

    state.selectItem(0);
    await flushPromises();
    expect(state.draft.sc1).toBe(0.2);
    expect(state.comment).toBe("newer");
    mockSubmitReview.mockResolvedValueOnce(undefined);
    await state.submit();
    const [first, second] = payloads();
    expect(second.submissionId).not.toBe(first.submissionId);
  });

  it("drops the draft once its review is saved", async () => {
    const { state, write } = await submitAndLeave();
    write.resolve();
    await flushPromises();
    state.selectItem(0);
    await flushPromises();
    expect(state.draft.sc1).toBeUndefined();
    expect(state.comment).toBe("");
  });

  it("still blocks a second review, and marks the first, after the workbench reopens", async () => {
    const { wrapper, write } = await submitAndLeave();
    wrapper.unmount();
    const { state } = await mountScored([item({ id: "a" }), item({ id: "b" })]);
    expect(state.currentItem.id).toBe("a");
    expect(state.comment).toBe("too long");
    void state.submit();
    await flushPromises();
    expect(mockSubmitReview).toHaveBeenCalledOnce();

    write.resolve();
    await flushPromises();
    expect(state.items[0].status).toBe("reviewed");
    expect(state.currentItem.id).toBe("b");
  });

  it("does not offer an item again when its save lands while the item list reloads", async () => {
    const { wrapper, write } = await submitAndLeave();
    wrapper.unmount();
    const list = Promise.withResolvers<ReturnType<typeof item>[]>();
    mockListItems.mockReturnValueOnce(list.promise);
    const reopened = await mountPage();
    write.resolve();
    await flushPromises();
    list.resolve([item({ id: "a" }), item({ id: "b" })]);
    await flushPromises();
    const state = (reopened.vm as any).$.setupState;
    expect(state.items[0].status).toBe("reviewed");
    expect(state.currentItem.id).toBe("b");
  });

  it.each([
    ["an organisation switch", () => purgeOrgQueries("test-org", "other-org")],
    ["logout", () => purgeAllQueries()],
  ])("forgets failed and saving drafts on %s", async (_name, purge) => {
    const { wrapper, state, write } = await submitAndLeave();
    mockSubmitReview.mockRejectedValueOnce(new Error("500"));
    state.setDraftValue("sc1", 0.5);
    state.comment = "b draft";
    await state.submit();
    wrapper.unmount();
    purge();
    write.reject(new Error("500"));
    await flushPromises();

    const reopened = await mountScored([item({ id: "a" }), item({ id: "b" })]);
    expect(reopened.state.comment).toBe("");
    expect(reopened.state.draft.sc1).toBeUndefined();
    reopened.state.selectItem(1);
    await flushPromises();
    expect(reopened.state.comment).toBe("");
  });

  // Real buttons, so a key press starts at the element that has focus.
  const REAL_CONTROLS = {
    OButton: false,
    OTab: { template: `<button type="button" role="tab"><slot /></button>` },
    ORadio: { template: `<button type="button" role="radio" />` },
    ORadioGroup: { template: `<div><slot /></div>` },
  };
  const press = (target: EventTarget, key: string) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

  it("leaves Enter to the focused button or link, and submits from anywhere else", async () => {
    mockSubmitReview.mockRejectedValueOnce(new Error("500"));
    const { wrapper, state } = await mountScored([item({ id: "a" }), item({ id: "b" })], {
      stubs: REAL_CONTROLS,
    });
    state.setDraftValue("sc1", 1);
    await state.submit();
    await flushPromises();
    mockSubmitReview.mockClear();

    const outside = document.createElement("div");
    outside.innerHTML = `<a href="#x"><span>link</span></a><div role="menuitem"></div>`;
    document.body.append(outside);
    const names: string[] = [];
    for (const control of [
      ...wrapper.element.querySelectorAll("button, a[href]"),
      ...outside.querySelectorAll("a span, [role='menuitem']"),
    ]) {
      press(control, "Enter");
      names.push(control.getAttribute("data-test") ?? control.tagName);
    }
    outside.remove();
    await flushPromises();
    expect(names).toEqual(
      expect.arrayContaining([
        "ai-queue-workbench-skip",
        "ai-queue-workbench-submit",
        "ai-queue-workbench-next",
        "ai-queue-workbench-open-trace",
        "ai-queue-workbench-nav-item-1",
        "SPAN",
      ]),
    );
    expect(mockSubmitReview).not.toHaveBeenCalled();

    mockSubmitReview.mockReturnValue(new Promise(() => {}));
    press(document.body, "Enter");
    await flushPromises();
    expect(mockSubmitReview).toHaveBeenCalledOnce();
  });

  it("submits on Enter from a radio, which has no action of its own for it", async () => {
    const { wrapper, state } = await mountScored([item({ id: "a" })], {
      scoreConfigs: [{ ...BINDING, dataType: "boolean" } as typeof BINDING],
      stubs: REAL_CONTROLS,
    });
    state.setDraftValue("sc1", "true");
    mockSubmitReview.mockReturnValue(new Promise(() => {}));
    press(wrapper.get('[role="radio"]').element, "Enter");
    await flushPromises();
    expect(mockSubmitReview).toHaveBeenCalledOnce();
  });

  it("stays on the item when a control already used the arrow key", async () => {
    const { wrapper, state } = await mountScored([item({ id: "a" }), item({ id: "b" })]);
    wrapper.element.addEventListener("keydown", (event: Event) => event.preventDefault());
    press(wrapper.element, "ArrowRight");
    expect(state.currentItem.id).toBe("a");
    press(document.body, "ArrowRight");
    expect(state.currentItem.id).toBe("b");
  });

  /** Submits item a, edits it again before the save settles, then lets the save succeed. */
  async function saveUnderNewerEdits(earlier: { submissionId: string }[]) {
    const write = Promise.withResolvers<void>();
    mockSubmitReview.mockReturnValueOnce(write.promise);
    const mounted = await mountScored([
      item({ id: "a", status: earlier.length ? "reviewed" : "pending" }),
      item({ id: "b" }),
    ]);
    const { state } = mounted;
    mockGetItemDetail.mockResolvedValue({ ...detailOf("a"), reviews: earlier });
    state.selectItem(0);
    await flushPromises();
    state.setDraftValue("sc1", 1);
    void state.submit();
    await flushPromises();
    state.setDraftValue("sc1", 0.2);
    const { submissionId } = mockSubmitReview.mock.calls[0][3];
    return { ...mounted, write, submissionId };
  }

  const pushedReview = () => mockPushToDataset.mock.calls.at(-1)?.[3].reviewSubmissionId;

  it.each([
    ["a first review", []],
    ["a repeated review", [{ submissionId: "older", scores: [], comments: null, submittedAt: 1 }]],
  ])("distills %s that was saved under newer edits", async (_name, earlier) => {
    const { state, write, submissionId } = await saveUnderNewerEdits(earlier);
    const saved = { submissionId, reviewer: "me", scores: [], comments: null, submittedAt: 2 };
    mockListReviews.mockResolvedValueOnce([...earlier, saved]);
    write.resolve();
    await flushPromises();
    expect(state.currentItem.id).toBe("a");
    expect(state.draft.sc1).toBe(0.2);
    expect(state.currentReviews).toEqual([...earlier, saved]);

    mockPushToDataset.mockResolvedValueOnce({ created: true });
    state.openDistill();
    state.distillExpected = "golden";
    await state.confirmDistill();
    expect(pushedReview()).toBe(submissionId);
  });

  it("distills the saved review when the review list cannot be read again", async () => {
    const { state, write, submissionId } = await saveUnderNewerEdits([]);
    mockListReviews.mockRejectedValueOnce(new Error("500"));
    write.resolve();
    await flushPromises();
    mockPushToDataset.mockResolvedValueOnce({ created: true });
    state.openDistill();
    state.distillExpected = "golden";
    await state.confirmDistill();
    expect(pushedReview()).toBe(submissionId);
  });

  it("shows the saved review when an item read before the save answers after it", async () => {
    const { state, write, submissionId } = await saveUnderNewerEdits([]);
    state.selectItem(1);
    await flushPromises();
    const early = Promise.withResolvers<object>();
    mockGetItemDetail.mockReturnValueOnce(early.promise);
    const reviews = [{ submissionId, scores: [], comments: null, submittedAt: 2 }];
    mockGetItemDetail.mockResolvedValueOnce({ ...detailOf("a"), reviews });
    state.selectItem(0);
    write.resolve();
    await flushPromises();
    early.resolve({ ...detailOf("a"), reviews: [] });
    await flushPromises();
    expect(state.currentReviews).toEqual(reviews);
    expect(state.canDistill).toBe(true);
  });

  it("keeps the newest review listed when the refresh of an earlier save answers last", async () => {
    const { state, write, submissionId } = await saveUnderNewerEdits([]);
    const listed = (id: string) => ({ submissionId: id, scores: [], comments: null });
    const [early, late] = [Promise.withResolvers<object[]>(), Promise.withResolvers<object[]>()];
    mockListReviews.mockReturnValueOnce(early.promise).mockReturnValueOnce(late.promise);
    write.resolve();
    await flushPromises();

    const second = Promise.withResolvers<void>();
    mockSubmitReview.mockReturnValueOnce(second.promise);
    void state.submit();
    await flushPromises();
    state.setDraftValue("sc1", 0.4);
    second.resolve();
    await flushPromises();
    const secondId = payloads()[1].submissionId;

    late.resolve([listed(submissionId), listed(secondId)]);
    await flushPromises();
    early.resolve([listed(submissionId)]);
    await flushPromises();
    expect(state.currentReviews).toEqual([listed(submissionId), listed(secondId)]);
  });

  it("moves an open distillation to the review that was saved meanwhile", async () => {
    const { state, write, submissionId } = await saveUnderNewerEdits([{ submissionId: "older" }]);
    state.openDistill();
    state.distillExpected = "golden";
    write.resolve();
    await flushPromises();
    mockPushToDataset.mockResolvedValueOnce({ created: true });
    await state.confirmDistill();
    expect(pushedReview()).toBe(submissionId);
  });

  const SECOND = { rowId: "r2", scoreConfigId: "sc2", version: 1, name: "Tone" };

  /** A failed review of item a with two scores, reopened with other bindings on the queue. */
  async function reopenWith(scoreConfigs: (typeof BINDING)[]) {
    mockSubmitReview.mockRejectedValueOnce(new Error("500"));
    const first = await mountScored([item({ id: "a" })], { scoreConfigs: [BINDING, SECOND] });
    first.state.setDraftValue("sc1", 1);
    first.state.setDraftValue("sc2", 0.5);
    first.state.comment = "too long";
    await first.state.submit();
    first.wrapper.unmount();
    return mountScored([item({ id: "a" })], { scoreConfigs });
  }

  const RESCORE = "aiObservability.queues.workbench.rescore";

  it("clears a restored score whose config version changed, and says so", async () => {
    const changed = { ...BINDING, rowId: "r1v2", version: 2 };
    const { wrapper, state } = await reopenWith([changed, SECOND]);
    expect({ ...state.draft }).toEqual({ sc2: 0.5 });
    expect(state.comment).toBe("too long");
    expect(state.canSubmit).toBe(false);
    expect(wrapper.find(STATUS).text()).toBe(RESCORE);

    wrapper.unmount();
    const again = await mountScored([item({ id: "a" })], { scoreConfigs: [changed, SECOND] });
    expect(again.wrapper.find(STATUS).text()).toBe(RESCORE);

    again.state.setDraftValue("sc1", 0.7);
    await flushPromises();
    expect(again.wrapper.find(STATUS).text()).toBe("aiObservability.queues.workbench.submitError");
    mockSubmitReview.mockResolvedValueOnce(undefined);
    await again.state.submit();
    const [first, retry] = payloads();
    expect(retry.scores).toEqual([
      { scoreConfigRowId: "r1v2", value: 0.7 },
      { scoreConfigRowId: "r2", value: 0.5 },
    ]);
    expect(retry.submissionId).not.toBe(first.submissionId);
  });

  it("sends a restored draft as a new submission when a score left the queue", async () => {
    const { wrapper, state } = await reopenWith([BINDING]);
    expect({ ...state.draft }).toEqual({ sc1: 1 });
    expect(wrapper.find(STATUS).text()).toBe("aiObservability.queues.workbench.submitError");
    mockSubmitReview.mockResolvedValueOnce(undefined);
    await state.submit();
    const [first, retry] = payloads();
    expect(retry.submissionId).not.toBe(first.submissionId);
  });

  it("reports a failed dataset push after its drawer was dismissed", async () => {
    const write = Promise.withResolvers<{ created: boolean }>();
    mockPushToDataset.mockReturnValueOnce(write.promise);
    const { wrapper, state } = await mountScored([
      item({ id: "a", status: "reviewed", reviewedAt: 10 }),
    ]);
    state.selectItem(0);
    await flushPromises();
    state.openDistill();
    state.distillExpected = "golden answer";
    void state.confirmDistill();
    await flushPromises();
    expect(mockPushToDataset).toHaveBeenCalledOnce();
    wrapper.getComponent({ name: "ODrawer" }).vm.$emit("update:open", false);
    await flushPromises();

    write.reject(new Error("500"));
    await flushPromises();
    expect(toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        variant: "error",
        message: "aiObservability.queues.workbench.distill.error",
      }),
    );
    expect(state.distilling).toBe(false);
  });
});

describe("QueueWorkbenchPage empty queue", () => {
  it("says the queue is empty instead of claiming every item was reviewed", async () => {
    mockListItems.mockResolvedValue([]);
    const wrapper = await mountPage();

    expect(wrapper.find('[data-test="ai-queue-workbench-empty-queue"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="ai-queue-workbench-empty"]').exists()).toBe(false);
  });

  it("still reports a cleared queue as all reviewed", async () => {
    mockListItems.mockResolvedValue([item({ id: "a", status: "reviewed" })]);
    const wrapper = await mountPage();

    expect(wrapper.find('[data-test="ai-queue-workbench-empty"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="ai-queue-workbench-empty-queue"]').exists()).toBe(false);
  });
});

describe("QueueWorkbenchPage open trace", () => {
  const withDetail = () => {
    const current = item({ id: "a", refId: "trace-a" });
    mockListItems.mockResolvedValue([current]);
    mockGetItemDetail.mockResolvedValue({
      item: current,
      sourceStream: "traces",
      content: { input: null, output: null, trace: [] },
      machineScores: [],
      reviews: [],
    });
  };

  beforeEach(() => mockPush.mockReset());

  it("is a disabled lock that opens nothing while the traces license is locked", async () => {
    withDetail();
    const wrapper = await mountPage({ traces: "locked" });

    // OTooltip is stubbed bare here, so the live button vanishing is what proves the locked branch rendered.
    expect(wrapper.find('[data-test="ai-queue-workbench-open-trace"]').exists()).toBe(false);
    (wrapper.vm as any).$.setupState.openTrace();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("opens the trace when the license enables traces", async () => {
    withDetail();
    const wrapper = await mountPage({ traces: "enabled" });

    expect(wrapper.find('[data-test="ai-queue-workbench-open-trace"]').exists()).toBe(true);
    (wrapper.vm as any).$.setupState.openTrace();
    expect(mockPush).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "traceDetails",
        query: expect.objectContaining({ trace_id: "trace-a" }),
      }),
    );
  });
});

describe("QueueWorkbenchPage system scores", () => {
  it("shows each judge's reasoning beside its score without leaving the item", async () => {
    const current = item({ id: "a", refId: "trace-a" });
    mockListItems.mockResolvedValue([current]);
    mockGetItemDetail.mockResolvedValue({
      item: current,
      sourceStream: "traces",
      content: { input: null, output: null, trace: [] },
      machineScores: [
        {
          id: "s1",
          name: "answer_relevance",
          value: 1,
          sourceType: "online_eval",
          reasoning: "The answer addresses the question directly.",
          timestamp: 0,
        },
        {
          id: "s2",
          name: "bias",
          value: false,
          sourceType: "online_eval",
          reasoning: "",
          timestamp: 0,
        },
      ],
      reviews: [],
    });
    const wrapper = await mountPage();

    const relevance = wrapper.find(
      '[data-test="ai-queue-workbench-system-score-answer_relevance"]',
    );
    expect(relevance.text()).toContain("1");
    expect(relevance.text()).toContain("The answer addresses the question directly.");
    expect(wrapper.find('[data-test="ai-queue-workbench-system-score-bias"]').text()).toContain(
      "onlineEvals.traceScoreChip.noReasoning",
    );
  });

  // A keyboard user reaches the hint by Tab, as a pointer user does by hover.
  it("puts the system-scores hint on a focusable, named info icon", async () => {
    const current = item({ id: "a", refId: "trace-a" });
    mockListItems.mockResolvedValue([current]);
    mockGetItemDetail.mockResolvedValue({
      item: current,
      sourceStream: "traces",
      content: { input: null, output: null, trace: [] },
      machineScores: [
        {
          id: "s1",
          name: "bias",
          value: 1,
          sourceType: "online_eval",
          reasoning: "",
          timestamp: 0,
        },
      ],
      reviews: [],
    });
    const wrapper = await mountPage();

    const hint = wrapper.find('[data-test="ai-queue-workbench-system-scores-hint"]');
    expect(hint.attributes("tabindex")).toBe("0");
    expect(hint.attributes("role")).toBe("img");
    expect(hint.attributes("aria-label")).toBe("aiObservability.queues.workbench.systemScoresHint");
  });
});
