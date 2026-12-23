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
// Discovery is a stateless triage inbox over a SERVER-paginated endpoint, so the
// behaviours worth pinning are the ones where that shows: what gets sent for a
// scope/filter/page change, that paging resets when the listed set changes, and
// that enqueuing goes through one path for a row and for a bulk selection.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "@/composables/query/queryClient";
import { llmQueueKeys } from "@/services/llm-queues.service.querykeys";

import { reactive, ref } from "vue";
import type * as Vuex from "vuex";
import { useStore } from "vuex";
import {
  AI_SECTION_TABS,
  type AiSectionTabsContext,
} from "@/enterprise/components/AIObservability/aiSectionTabs";

const viewport = { mobile: false };

vi.mock("@/composables/useBreakpoint", () => ({
  default: () => ({
    isMobile: ref(viewport.mobile),
    mdUp: ref(!viewport.mobile),
    lgUp: ref(!viewport.mobile),
    isDesktop: ref(!viewport.mobile),
    isTablet: ref(false),
  }),
}));

const mockSearch = vi.fn();
const mockAddToQueue = vi.fn();
const mockListQueues = vi.fn();
const mockToast = vi.fn();
const mockPush = vi.fn();
const mockEvaluatorQuery = vi.fn();
const mockDateChange = vi.fn();
const mockTimeRange = { value: { startTime: 100, endTime: 200 } };
const mockDateState = {
  value: { valueType: "relative", relativeTimePeriod: "15m" as string | null },
};
// Re-anchoring a relative window moves it to "now".
const mockApplyRelative = vi.fn((_period: string) => {
  mockTimeRange.value = { startTime: 300, endTime: 400 };
});

vi.mock("@/services/llm-discovery.service", () => ({
  default: {
    search: (...args: any[]) => mockSearch(...args),
    addToQueue: (...args: any[]) => mockAddToQueue(...args),
  },
  DISCOVERY_MAX_PAGE_SIZE: 100,
}));

vi.mock("@/plugins/traces/composables/useLLMStreamQuery", () => ({
  useLLMStreamQuery: () => ({ executeQuery: mockEvaluatorQuery, cancelAll: vi.fn() }),
}));

vi.mock("@/services/llm-queues.service", () => ({
  default: { list: (...args: any[]) => mockListQueues(...args) },
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockToast(...args),
}));

const edition = vi.hoisted(() => ({ enterprise: "" }));
vi.mock("@/aws-exports", async (importOriginal) => {
  const actual = (await importOriginal<{ default: Record<string, unknown> }>()).default;
  return {
    default: {
      ...actual,
      get isEnterprise() {
        return edition.enterprise || actual.isEnterprise;
      },
    },
  };
});

vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof Vuex>()),
  useStore: vi.fn(() => ({ state: { selectedOrganization: { identifier: "test-org" } } })),
}));

vi.mock("vue-router", () => ({
  useRouter: vi.fn(() => ({ push: mockPush })),
}));

vi.mock("@/enterprise/composables/useAiDateController", () => ({
  useAiDateController: () => ({
    dateState: mockDateState,
    timeRange: mockTimeRange,
    applyRelative: (period: string) => mockApplyRelative(period),
    DEFAULT_RELATIVE: "15m",
    onDateChange: (...args: unknown[]) => mockDateChange(...args),
  }),
}));

// Shell + table stubs — reduced to the contract these tests read.
vi.mock("@/enterprise/components/AIObservability/AiPageShell.vue", () => ({
  default: {
    name: "AiPageShell",
    template: `<div class="ai-page-shell"><slot name="subnav" /><slot /></div>`,
  },
}));

vi.mock("@/lib/core/Table/OTable.vue", () => ({
  default: {
    name: "OTable",
    props: [
      "data",
      "columns",
      "selectedIds",
      "pagination",
      "currentPage",
      "totalCount",
      "pageSize",
      "tableId",
    ],
    emits: ["update:selectedIds", "update:currentPage", "update:pageSize", "rowClick"],
    template: `<div class="o-table" :data-table-id="tableId" :data-total="totalCount"
      :data-page="currentPage" :data-pagination="pagination"
      :data-columns="(columns || []).map(c => c.id).join(',')">
      <button data-test="o2-table-select-all"
        @click="(data || []).length && $emit('update:selectedIds', data.map(r => r.targetId))" />
      <slot name="toolbar" /><slot name="selection-actions" /><slot name="footer-note" />
      <div v-for="row in data || []" class="o-row" @click="$emit('rowClick', row)">
        <slot name="cell-trace" :row="row" /><slot name="cell-quality" :row="row" />
        <slot name="cell-actions" :row="row" /></div></div>`,
  },
}));

vi.mock("@/lib/forms/Select/OSelect.vue", () => ({
  default: {
    name: "OSelect",
    props: ["modelValue", "options"],
    emits: ["update:model-value"],
    template: `<div class="o-select" :data-value="modelValue"
      :data-options="(options || []).map(o => o.value).join(',')" />`,
  },
}));

vi.mock("@/enterprise/components/AIObservability/AddToQueueMenu.vue", () => ({
  default: {
    name: "AddToQueueMenu",
    props: ["scope", "queues", "loading", "busy", "disabled", "label", "variant", "dataTest"],
    emits: ["select", "open"],
    template: `<button class="add-to-queue-menu" :data-scope="scope" :data-test="dataTest" />`,
  },
}));

vi.mock("@/plugins/traces/TraceDetails.vue", () => ({
  __esModule: true,
  default: { name: "TraceDetails", template: "<div />" },
}));

import { enableAutoUnmount, mount, flushPromises } from "@vue/test-utils";
import AiTraceDrawer from "@/plugins/traces/AiTraceDrawer.vue";
import type { LlmDiscoveryIssue, LlmDiscoveryItem } from "@/services/llm-discovery.service";
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
import analytics from "@/services/product_analytics";
import DiscoveryPage from "./DiscoveryPage.vue";

enableAutoUnmount(afterEach);

function searchResult(overrides: Record<string, unknown> = {}) {
  return {
    items: [
      {
        scope: "trace",
        targetId: "trace-1",
        traceId: "trace-1",
        sessionId: null,
        refTimestamp: 1_700_000_000_000_000,
        sourceStream: "default",
        quality: "issue",
        issueCount: 1,
        issues: [] as LlmDiscoveryIssue[],
        input: "why was my refund declined?",
        operationName: "gen_ai.chat.completions deepseek-v4-pro",
        genAiOperationName: "chat",
        spanKind: "INTERNAL",
        serviceName: "support-api",
        durationUs: 1000,
        userEmail: null,
        traceCount: null,
        agentName: null,
        queues: [],
        inQueue: false,
      },
    ],
    total: 42,
    scopeTotals: { span: 216, trace: 42, session: 11 },
    from: 0,
    size: 20,
    hasMore: true,
    ...overrides,
  };
}

const judgeIssue: LlmDiscoveryIssue = {
  scoreConfigId: "cfg-relevance",
  scoreConfigName: "Relevance",
  scoreConfigVersion: "3",
  value: 0.2,
  healthy: { kind: "numeric", direction: "gte", value: 0.7 },
  sourceType: "llm_judge",
  evaluatorTraceId: "judge-relevance",
  timestamp: 1_760_000_000_000_000,
};

const codeIssue: LlmDiscoveryIssue = {
  scoreConfigId: "cfg-grounding",
  scoreConfigName: "Grounded",
  scoreConfigVersion: null,
  value: false,
  healthy: { kind: "boolean", value: true },
  sourceType: "code",
  evaluatorTraceId: null,
  timestamp: 1_760_000_000_000_000,
};

function returnRow(overrides: Partial<LlmDiscoveryItem>) {
  const result = searchResult();
  mockSearch.mockResolvedValue({ ...result, items: [{ ...result.items[0], ...overrides }] });
}

// The lock composable loads before this file's vuex mock, so it reads the real injected store.
async function mountPage(features: Record<string, string> = {}) {
  const wrapper = mount(DiscoveryPage, {
    global: {
      stubs: { OTabs: true, OTab: true, OEmptyState: true, OTag: true, OTimeCell: true },
      provide: { store: { state: { zoConfig: { features } } } },
    },
  });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  localStorage.clear();
  mockSearch.mockReset().mockResolvedValue(searchResult());
  mockAddToQueue.mockReset().mockResolvedValue({ enqueued: 1, skipped: 0, errors: [] });
  mockListQueues.mockReset().mockResolvedValue([]);
  mockToast.mockReset();
  mockPush.mockReset();
  mockEvaluatorQuery.mockReset().mockResolvedValue([]);
  vi.mocked(analytics.track).mockClear();
  mockDateChange.mockReset();
  mockApplyRelative.mockClear();
  mockTimeRange.value = { startTime: 100, endTime: 200 };
  mockDateState.value = { valueType: "relative", relativeTimePeriod: "15m" };
});

describe("DiscoveryPage fetching", () => {
  it("loads the triage backlog for traces on mount, unfiltered by queue status", async () => {
    await mountPage();

    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(mockSearch).toHaveBeenCalledWith("test-org", {
      scope: "trace",
      startTime: 100,
      endTime: 200,
      from: 0,
      size: 20,
      queueStatus: "all",
      signal: expect.any(AbortSignal),
    });
  });

  it("Cancel aborts the backlog read and keeps the rows on screen", async () => {
    const wrapper = await mountPage();
    const rows = wrapper.find(".o-table").attributes("data-total");
    const late = Promise.withResolvers<unknown>();
    mockSearch.mockReturnValueOnce(late.promise);
    const shell = wrapper.findComponent({ name: "AiPageShell" });

    shell.vm.$emit("refresh");
    await flushPromises();
    const { signal } = mockSearch.mock.lastCall![1] as { signal: AbortSignal };
    shell.vm.$emit("cancel");
    await flushPromises();

    expect(signal.aborted).toBe(true);
    late.resolve({ ...searchResult(), items: [], total: 0 });
    await flushPromises();
    expect(wrapper.find(".o-table").attributes("data-total")).toBe(rows);
    expect(mockToast).not.toHaveBeenCalled();
  });

  it("puts each scope's unhealthy count on its tab, so an empty scope reads as zero, not a contradiction", async () => {
    const wrapper = await mountPage();
    const provides = wrapper.vm.$.provides as unknown as Record<symbol, AiSectionTabsContext>;

    expect(provides[AI_SECTION_TABS].tabs.value.map((tab) => [tab.key, tab.count])).toEqual([
      ["span", 216],
      ["trace", 42],
      ["session", 11],
    ]);
  });

  it("drops the tab counts when a later load fails", async () => {
    const wrapper = await mountPage();
    const provides = wrapper.vm.$.provides as unknown as Record<symbol, AiSectionTabsContext>;
    mockSearch.mockRejectedValueOnce(new Error("boom"));
    (wrapper.vm.$.setupState as { reload: () => void }).reload();
    await flushPromises();

    expect(provides[AI_SECTION_TABS].tabs.value.map((tab) => tab.count)).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("offers every queue-status the API accepts, and refetches on change", async () => {
    const wrapper = await mountPage();
    const select = wrapper.find(".o-select");

    expect(select.attributes("data-options")).toBe("not_enqueued,enqueued,pending,reviewed,all");

    await select.trigger("update:model-value");
    (wrapper.vm as any).$.setupState.onQueueStatusChange("reviewed");
    await flushPromises();

    expect(mockSearch).toHaveBeenLastCalledWith(
      "test-org",
      expect.objectContaining({ queueStatus: "reviewed", from: 0 }),
    );
    expect(analytics.track).toHaveBeenCalledWith("llm_discovery_filter_applied", {
      filter: "queue_status",
      value: "reviewed",
    });
  });

  it("switches columns and table id per scope, and clears paging", async () => {
    const wrapper = await mountPage();
    const table = () => wrapper.find(".o-table");

    expect(table().attributes("data-table-id")).toBe("ai-discovery-trace");
    expect(table().attributes("data-columns")).toBe(
      "refTimestamp,trace,serviceName,input,quality,inQueue,actions",
    );

    (wrapper.vm as any).$.setupState.onPageChange(3);
    await flushPromises();
    (wrapper.vm as any).$.setupState.onScopeChange("session");
    await flushPromises();

    expect(table().attributes("data-table-id")).toBe("ai-discovery-session");
    expect(table().attributes("data-columns")).toBe(
      "refTimestamp,session,input,traceCount,durationUs,quality,inQueue,actions",
    );
    expect(mockSearch).toHaveBeenLastCalledWith(
      "test-org",
      expect.objectContaining({ scope: "session", from: 0 }),
    );
  });

  // The trace id shows on hover only, so a keyboard user needs a focus stop that names it.
  it("puts the trace id on a focusable operation name in the trace column", async () => {
    const wrapper = await mountPage();
    const op = wrapper.find('[data-test="ai-discovery-row-operation-trace-1"]');
    expect(op.attributes("tabindex")).toBe("0");
    expect(op.attributes("aria-label")).toBe("gen_ai.chat.completions deepseek-v4-pro, trace-1");
  });

  it("fills the span Kind column with the gen-ai operation, not OTel's span_kind", async () => {
    const wrapper = await mountPage();
    (wrapper.vm as any).$.setupState.onScopeChange("span");
    await flushPromises();

    expect(wrapper.find(".o-table").attributes("data-columns")).toBe(
      "refTimestamp,genAiOperationName,span,input,durationUs,quality,inQueue,actions",
    );
  });

  it("badges the gen-ai operation by family and keeps unknown operations neutral", async () => {
    const wrapper = await mountPage();
    const { operationVariant } = (wrapper.vm as any).$.setupState;

    expect(operationVariant("chat")).toBe("blue-soft");
    expect(operationVariant("text_completion")).toBe("blue-soft");
    expect(operationVariant("execute_tool")).toBe("amber-soft");
    expect(operationVariant("invoke_agent")).toBe("purple-soft");
    expect(operationVariant("embeddings")).toBe("teal-soft");
    // An operation the vocabulary has not seen must not borrow a family colour.
    expect(operationVariant("rerank")).toBe("default-soft");
  });

  it("pages server-side without resetting to page one", async () => {
    const wrapper = await mountPage();

    (wrapper.vm as any).$.setupState.onPageChange(3);
    await flushPromises();

    expect(mockSearch).toHaveBeenLastCalledWith(
      "test-org",
      expect.objectContaining({ from: 40, size: 20 }),
    );
    expect(wrapper.find(".o-table").attributes("data-total")).toBe("42");
  });

  // The controller reports whether the emitted range differs from the one in force.
  it("refetches when a date-change moves the range, even a programmatic one", async () => {
    const wrapper = await mountPage();
    mockDateChange.mockReturnValue(true);

    wrapper.findComponent({ name: "AiPageShell" }).vm.$emit("date-change", {
      valueType: "relative",
      relativeTimePeriod: "30d",
      userChangedValue: false,
    });
    await flushPromises();

    expect(mockSearch).toHaveBeenCalledTimes(2);
  });

  it("does not refetch on the picker's mount replay of the range already loaded", async () => {
    const wrapper = await mountPage();
    mockDateChange.mockReturnValue(false);

    wrapper.findComponent({ name: "AiPageShell" }).vm.$emit("date-change", {
      valueType: "relative",
      relativeTimePeriod: "15m",
      userChangedValue: false,
    });
    await flushPromises();

    expect(mockSearch).toHaveBeenCalledTimes(1);
  });

  it("keeps the latest range's rows when an earlier range's response lands last", async () => {
    const wrapper = await mountPage();
    mockDateChange.mockReturnValue(true);
    const wide = Promise.withResolvers<unknown>();
    mockSearch
      .mockReturnValueOnce(wide.promise)
      .mockResolvedValueOnce(searchResult({ items: [], total: 0 }));
    const shell = wrapper.findComponent({ name: "AiPageShell" });

    shell.vm.$emit("date-change", { valueType: "relative", relativeTimePeriod: "6M" });
    shell.vm.$emit("date-change", { valueType: "relative", relativeTimePeriod: "15m" });
    await flushPromises();
    wide.resolve(searchResult({ total: 1 }));
    await flushPromises();

    expect(wrapper.find(".o-table").attributes("data-total")).toBe("0");
  });

  it("re-anchors a relative range to now on refresh, keeping the page", async () => {
    const wrapper = await mountPage();

    wrapper.findComponent({ name: "AiPageShell" }).vm.$emit("refresh");
    await flushPromises();

    expect(mockApplyRelative).toHaveBeenCalledWith("15m");
    expect(mockSearch).toHaveBeenLastCalledWith(
      "test-org",
      expect.objectContaining({ startTime: 300, endTime: 400 }),
    );
  });

  it("refreshes an absolute range as it is", async () => {
    mockDateState.value = { valueType: "absolute", relativeTimePeriod: null };
    const wrapper = await mountPage();

    wrapper.findComponent({ name: "AiPageShell" }).vm.$emit("refresh");
    await flushPromises();

    expect(mockApplyRelative).not.toHaveBeenCalled();
    expect(mockSearch).toHaveBeenLastCalledWith(
      "test-org",
      expect.objectContaining({ startTime: 100, endTime: 200 }),
    );
  });

  it("narrows the loaded page across service, input and quality without refetching", async () => {
    mockSearch.mockResolvedValue(
      searchResult({
        items: [
          ...searchResult().items,
          {
            ...searchResult().items[0],
            targetId: "trace-2",
            input: "order status?",
            serviceName: "orders-api",
            genAiOperationName: "embeddings",
            quality: "multiple",
            issues: [codeIssue],
          },
        ],
      }),
    );
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;
    const rows = () => state.visibleItems;

    expect(rows()).toHaveLength(2);

    state.search = "orders-api";
    await flushPromises();
    expect(rows().map((r: any) => r.targetId)).toEqual(["trace-2"]);

    state.search = "refund";
    await flushPromises();
    expect(rows().map((r: any) => r.targetId)).toEqual(["trace-1"]);

    state.search = "embeddings";
    await flushPromises();
    expect(rows().map((r: any) => r.targetId)).toEqual(["trace-2"]);

    state.search = "multiple";
    await flushPromises();
    expect(rows().map((r: any) => r.targetId)).toEqual(["trace-2"]);

    state.search = "gRoUnDeD";
    await flushPromises();
    expect(rows().map((r: any) => r.targetId)).toEqual(["trace-2"]);

    // Client-side only — /discovery takes no query parameter.
    expect(mockSearch).toHaveBeenCalledTimes(1);
  });

  it("finds a trace row by its id when the score carries no trace_id", async () => {
    mockSearch.mockResolvedValue(
      searchResult({
        items: [
          ...searchResult().items,
          { ...searchResult().items[0], targetId: "trace-9", traceId: null },
        ],
      }),
    );
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    state.search = "trace-9";
    await flushPromises();
    expect(state.visibleItems.map((r: any) => r.targetId)).toEqual(["trace-9"]);
  });

  it("clears the search when the scope changes", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    state.search = "refund";
    state.onScopeChange("span");
    await flushPromises();

    expect(state.search).toBe("");
  });

  // The scope must be restored BEFORE the first fetch, or the page would load
  // one scope and render another.
  it("restores the last used scope on a revisit, and fetches it", async () => {
    localStorage.setItem("o2_ai_discovery_scope", "span");
    const wrapper = await mountPage();

    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(mockSearch).toHaveBeenCalledWith("test-org", expect.objectContaining({ scope: "span" }));
    expect(wrapper.find(".o-table").attributes("data-table-id")).toBe("ai-discovery-span");
  });

  it("falls back to traces when the stored scope is no longer a scope", async () => {
    localStorage.setItem("o2_ai_discovery_scope", "workspace");
    await mountPage();

    expect(mockSearch).toHaveBeenCalledWith(
      "test-org",
      expect.objectContaining({ scope: "trace" }),
    );
  });

  it("persists the scope when the user switches tab", async () => {
    const wrapper = await mountPage();

    (wrapper.vm as any).$.setupState.onScopeChange("session");
    await flushPromises();

    expect(localStorage.getItem("o2_ai_discovery_scope")).toBe("session");
    expect(analytics.track).toHaveBeenCalledWith("llm_discovery_filter_applied", {
      filter: "scope",
      value: "session",
    });
  });

  it("surfaces a load failure as an error toast", async () => {
    mockSearch.mockRejectedValueOnce(new Error("boom"));
    await mountPage();

    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
  });
});

describe("DiscoveryPage add to queue", () => {
  it("enqueues a single row, invalidates queue cache once, and refetches", async () => {
    mockAddToQueue.mockResolvedValueOnce({ enqueued: 1, skipped: 0, errors: [] });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries").mockClear();
    const wrapper = await mountPage();
    const row = (wrapper.vm as any).$.setupState.items[0];

    await (wrapper.vm as any).$.setupState.addToQueue({ id: "q1", name: "Safety" }, [row]);
    await flushPromises();

    expect(mockAddToQueue).toHaveBeenCalledWith("test-org", "q1", [row]);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: llmQueueKeys.all("test-org") });
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "success", action: expect.anything() }),
    );
    expect(mockSearch).toHaveBeenCalledTimes(2);
    invalidateSpy.mockRestore();
  });

  it("enqueues a multi-row selection through the same batch path", async () => {
    mockAddToQueue.mockResolvedValueOnce({ enqueued: 2, skipped: 0, errors: [] });
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;
    const rows = [state.items[0], { ...state.items[0], targetId: "trace-2" }];

    await state.addToQueue({ id: "q1", name: "Safety" }, rows);
    await flushPromises();

    expect(mockAddToQueue).toHaveBeenCalledTimes(1);
    expect(mockAddToQueue).toHaveBeenCalledWith("test-org", "q1", rows);
  });

  describe("queue controls follow the shared eval gate", () => {
    const evalsEnabled = (w: Awaited<ReturnType<typeof mountPage>>) =>
      (w.vm as unknown as { $: { setupState: { evalsEnabled: boolean } } }).$.setupState
        .evalsEnabled;
    const withEvals = (enabled: boolean) =>
      vi.mocked(useStore).mockReturnValue({
        state: {
          selectedOrganization: { identifier: "test-org" },
          zoConfig: { online_evals_enabled: enabled },
        },
      } as unknown as ReturnType<typeof useStore>);
    afterEach(() => {
      edition.enterprise = "";
      vi.mocked(useStore).mockReset();
      vi.mocked(useStore).mockImplementation(
        () =>
          ({
            state: { selectedOrganization: { identifier: "test-org" } },
          }) as unknown as ReturnType<typeof useStore>,
      );
    });

    it("keeps them on OSS, where the page lock locks them", async () => {
      edition.enterprise = "false";
      withEvals(false);
      const wrapper = await mountPage();
      expect(evalsEnabled(wrapper)).toBe(true);
    });

    it("hides them on enterprise while the eval engine is off", async () => {
      edition.enterprise = "true";
      withEvals(false);
      const wrapper = await mountPage();
      expect(evalsEnabled(wrapper)).toBe(false);
    });

    it("shows them on enterprise once the eval engine is on", async () => {
      edition.enterprise = "true";
      withEvals(true);
      const wrapper = await mountPage();
      expect(evalsEnabled(wrapper)).toBe(true);
    });
  });

  it("loads queues lazily — never on page load", async () => {
    const wrapper = await mountPage();
    expect(mockListQueues).not.toHaveBeenCalled();

    await (wrapper.vm as any).$.setupState.loadQueues();
    expect(mockListQueues).toHaveBeenCalledWith("test-org");
  });

  it("does not refetch (and so does not drop the selection) when enqueuing fails", async () => {
    mockAddToQueue.mockRejectedValueOnce(new Error("nope"));
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    await state.addToQueue({ id: "q1", name: "Safety" }, [state.items[0]]);
    await flushPromises();

    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    expect(mockSearch).toHaveBeenCalledTimes(1);
  });

  it("preserves failed row selection and shows localized summary on partial item failures", async () => {
    const row1 = searchResult().items[0];
    const row2 = { ...row1, targetId: "trace-2" };
    mockSearch.mockResolvedValue({ ...searchResult(), items: [row1, row2] });
    mockAddToQueue.mockResolvedValueOnce({
      enqueued: 1,
      skipped: 0,
      errors: [{ index: 1, refType: "trace", refId: "trace-2", status: 403, error: "denied" }],
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries").mockClear();
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;
    state.selectedIds = ["trace-1", "trace-2"];

    await state.addToQueue({ id: "q1", name: "Safety" }, [row1, row2]);
    await flushPromises();

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "error",
        message: "Added 1 to Safety, 0 already queued, 1 failed.",
      }),
    );
    expect(state.selectedIds).toEqual(["trace-2"]);
    invalidateSpy.mockRestore();
  });

  it.each([
    [1, "Already added to Safety"],
    [2, "All 2 selected items are already in Safety."],
  ])("says so when all %i items were already queued", async (count, message) => {
    mockAddToQueue.mockResolvedValueOnce({ enqueued: 0, skipped: count, errors: [] });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries").mockClear();
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;
    const rows = Array.from({ length: count }, (_, i) => ({
      ...state.items[0],
      targetId: `trace-${i}`,
    }));

    await state.addToQueue({ id: "q1", name: "Safety" }, rows);
    await flushPromises();

    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "info", message }));
    invalidateSpy.mockRestore();
  });

  it("counts new and already queued items separately", async () => {
    mockAddToQueue.mockResolvedValueOnce({ enqueued: 2, skipped: 1, errors: [] });
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;
    const rows = ["a", "b", "c"].map((targetId) => ({ ...state.items[0], targetId }));

    await state.addToQueue({ id: "q1", name: "Safety" }, rows);
    await flushPromises();

    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "success",
        message: "Added 2 to Safety (1 already queued).",
      }),
    );
  });

  it("keeps the page as it was when every item is rejected", async () => {
    mockAddToQueue.mockResolvedValueOnce({
      enqueued: 0,
      skipped: 0,
      errors: [{ index: 0, refType: "trace", refId: "trace-1", status: 403, error: "denied" }],
    });
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    await state.addToQueue({ id: "q1", name: "Safety" }, [state.items[0]]);
    await flushPromises();

    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    expect(mockSearch).toHaveBeenCalledTimes(1);
  });

  it("disables the menu of every row and of the selection while one add runs", async () => {
    const row = searchResult().items[0];
    const rows = ["trace-1", "trace-2"].map((targetId) => ({ ...row, targetId }));
    mockSearch.mockResolvedValue({ ...searchResult(), items: rows });
    let finish!: (val: { enqueued: number; skipped: number; errors: [] }) => void;
    mockAddToQueue.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const wrapper = await mountPage();
    (wrapper.vm as any).$.setupState.selectedIds = ["trace-2"];
    await flushPromises();
    const menus = () =>
      wrapper
        .findAllComponents({ name: "AddToQueueMenu" })
        .map((menu) => [menu.props("dataTest"), menu.props("busy"), menu.props("disabled")]);
    const idle = [
      ["ai-discovery-bulk-add", false, false],
      ["ai-discovery-add-trace-1", false, false],
      ["ai-discovery-add-trace-2", false, false],
    ];
    expect(menus()).toEqual(idle);

    wrapper
      .findComponent('[data-test="ai-discovery-add-trace-1"]')
      .vm.$emit("select", { id: "q1", name: "Safety" });
    await flushPromises();
    expect(menus()).toEqual([
      ["ai-discovery-bulk-add", false, true],
      ["ai-discovery-add-trace-1", true, true],
      ["ai-discovery-add-trace-2", false, true],
    ]);

    finish({ enqueued: 1, skipped: 0, errors: [] });
    await flushPromises();
    expect(menus()).toEqual(idle);
  });

  it("ignores overlapping addToQueue submissions while one is in flight", async () => {
    let resolveFirst!: (val: { enqueued: number; skipped: number; errors: [] }) => void;
    mockAddToQueue.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveFirst = resolve;
      }),
    );
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;
    const row = state.items[0];

    const first = state.addToQueue({ id: "q1", name: "Safety" }, [row]);
    await state.addToQueue({ id: "q2", name: "Other" }, [row]);
    expect(mockAddToQueue).toHaveBeenCalledTimes(1);

    resolveFirst({ enqueued: 1, skipped: 0, errors: [] });
    await first;
    await flushPromises();
    expect(state.addingId).toBeNull();
  });

  describe("when the page changes while the add runs", () => {
    function slowAdd() {
      let finish!: (val: { enqueued: number; skipped: number; errors: [] }) => void;
      mockAddToQueue.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      return () => finish({ enqueued: 1, skipped: 0, errors: [] });
    }

    afterEach(() => {
      vi.mocked(useStore).mockReset();
      vi.mocked(useStore).mockImplementation(
        () =>
          ({
            state: { selectedOrganization: { identifier: "test-org" } },
          }) as unknown as ReturnType<typeof useStore>,
      );
    });

    it("does not reload the list after the organization changed", async () => {
      const store = reactive({ state: { selectedOrganization: { identifier: "test-org" } } });
      vi.mocked(useStore).mockReturnValue(store as unknown as ReturnType<typeof useStore>);
      const finish = slowAdd();
      const wrapper = await mountPage();
      const state = (wrapper.vm as any).$.setupState;
      const pending = state.addToQueue({ id: "q1", name: "Safety" }, [state.items[0]]);

      store.state.selectedOrganization.identifier = "other-org";
      finish();
      await pending;

      expect(mockSearch).toHaveBeenCalledTimes(1);
    });

    it("keeps rows picked meanwhile and drops only the added ones", async () => {
      const row = searchResult().items[0];
      const rows = ["added", "picked"].map((targetId) => ({ ...row, targetId }));
      mockSearch.mockResolvedValue({ ...searchResult(), items: rows });
      const finish = slowAdd();
      const wrapper = await mountPage();
      const state = (wrapper.vm as any).$.setupState;
      state.selectedIds = ["added"];
      const pending = state.addToQueue({ id: "q1", name: "Safety" }, [rows[0]]);

      state.selectedIds = ["added", "picked"];
      finish();
      await pending;

      expect(mockSearch).toHaveBeenCalledTimes(2);
      expect(state.selectedIds).toEqual(["picked"]);
    });

    it("selects nothing in the new scope when the add ends before that scope has loaded", async () => {
      const item = searchResult().items[0];
      const page = (scope: string) => ({
        ...searchResult(),
        items: [{ ...item, scope, targetId: "abc" }],
      });
      mockSearch.mockResolvedValueOnce(page("trace"));
      const finish = slowAdd();
      const wrapper = await mountPage();
      const state = (wrapper.vm as any).$.setupState;
      state.selectedIds = ["abc"];
      const pending = state.addToQueue({ id: "q1", name: "Safety" }, [state.items[0]]);

      mockSearch.mockReturnValueOnce(new Promise(() => {}));
      state.onScopeChange("session");
      expect(state.selectedIds).toEqual([]);
      mockSearch.mockResolvedValueOnce(page("session"));
      finish();
      await pending;

      expect(mockSearch).toHaveBeenCalledTimes(3);
      expect(state.items[0].scope).toBe("session");
      expect(state.selectedIds).toEqual([]);
    });

    it("lets Select all pick no row of the old scope while the new one loads", async () => {
      const item = searchResult().items[0];
      const page = (scope: string) => ({
        ...searchResult(),
        items: [{ ...item, scope, targetId: "abc" }],
      });
      const selectAll = () => wrapper.find('[data-test="o2-table-select-all"]').trigger("click");
      mockSearch.mockResolvedValueOnce(page("trace"));
      const finish = slowAdd();
      const wrapper = await mountPage();
      const state = (wrapper.vm as any).$.setupState;
      await selectAll();
      expect(state.selectedIds).toEqual(["abc"]);
      const pending = state.addToQueue({ id: "q1", name: "Safety" }, [state.items[0]]);

      mockSearch.mockReturnValueOnce(new Promise(() => {}));
      state.onScopeChange("session");
      await flushPromises();
      await selectAll();
      expect(state.selectedIds).toEqual([]);

      // The add ends now, and its reload brings a session with the same ID.
      mockSearch.mockResolvedValueOnce(page("session"));
      finish();
      await pending;
      expect(state.items[0].scope).toBe("session");
      expect(state.selectedIds).toEqual([]);
    });

    it("keeps an object of another scope that has the ID of the added one", async () => {
      const item = searchResult().items[0];
      mockSearch.mockImplementation(async (_org: string, { scope }: { scope: string }) => ({
        ...searchResult(),
        items: [{ ...item, scope, targetId: "abc" }],
      }));
      const finish = slowAdd();
      const wrapper = await mountPage();
      const state = (wrapper.vm as any).$.setupState;
      const pending = state.addToQueue({ id: "q1", name: "Safety" }, [state.items[0]]);

      state.onScopeChange("session");
      await flushPromises();
      state.selectedIds = ["abc"];
      finish();
      await pending;

      expect(state.items[0].scope).toBe("session");
      expect(state.selectedIds).toEqual(["abc"]);
    });
  });

  it("never aborts the add when the page is left, and still reports it without a refetch", async () => {
    let resolveReq!: (val: { enqueued: number; skipped: number; errors: [] }) => void;
    mockAddToQueue.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveReq = resolve;
      }),
    );
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries").mockClear();
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;
    const row = state.items[0];
    const pending = state.addToQueue({ id: "q1", name: "Safety" }, [row]);

    wrapper.unmount();
    // The exact arguments prove that no abort signal reaches the write.
    expect(mockAddToQueue).toHaveBeenCalledWith("test-org", "q1", [row]);
    resolveReq({ enqueued: 1, skipped: 0, errors: [] });
    await pending;

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    expect(mockSearch).toHaveBeenCalledTimes(1);
    invalidateSpy.mockRestore();
  });
});

describe("DiscoveryPage row drill-down", () => {
  // Trace rows open in a drawer on this page, so the scope stays put.
  it("opens a trace row in the trace drawer, around the row's time", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    state.openTarget(state.items[0]);

    expect(mockPush).not.toHaveBeenCalled();
    expect(state.traceDrawerOpen).toBe(true);
    expect(state.drawerTrace).toEqual({
      traceId: "trace-1",
      stream: "default",
      startTime: 1_700_000_000_000_000 - 3_600_000_000,
      endTime: 1_700_000_000_000_000 + 3_600_000_000,
      spanId: undefined,
    });
    expect(analytics.track).toHaveBeenCalledWith("llm_discovery_target_opened", {
      scope: "trace",
    });
  });

  it.each(["trace", "span"] as const)(
    "opens a selected judge's trace from a %s row",
    async (scope) => {
      localStorage.setItem("o2_ai_discovery_scope", scope);
      returnRow({
        scope,
        targetId: scope === "span" ? "span-1" : "trace-1",
        quality: "multiple",
        issueCount: 3,
        issues: [
          judgeIssue,
          {
            ...judgeIssue,
            scoreConfigId: "cfg-tone",
            scoreConfigName: "Tone",
            evaluatorTraceId: "judge-tone",
          },
          codeIssue,
        ],
      });
      const wrapper = await mountPage();
      expect(wrapper.get('[data-test="discovery-quality-cell"]').text()).toContain("Relevance");
      await wrapper.get(".o-row").trigger("click");
      await flushPromises();

      const drawer = wrapper.getComponent(AiTraceDrawer);
      const footer = document.querySelector('[data-test="ai-discovery-drawer-issues"]')!;
      expect(footer.getAttribute("tabindex")).toBe("0");
      expect(
        document.getElementById(footer.getAttribute("aria-labelledby")!)?.textContent?.trim(),
      ).toBe("Failing scores");
      expect(drawer.props("view")).toBe("trace");
      expect(footer.textContent).toContain("Relevance 0.20 · fails, needs at least 0.7");
      expect(footer.textContent).toContain("Tone");
      expect(footer.textContent).toContain("Grounded false · fails, needs true");
      const buttons = footer.querySelectorAll<HTMLButtonElement>(
        '[data-test="ai-discovery-drawer-issues-list"] button',
      );
      expect(Array.from(buttons, (button) => button.getAttribute("aria-label"))).toEqual([
        "Open evaluator trace for Relevance",
        "Open evaluator trace for Tone",
      ]);

      buttons[1].click();
      await flushPromises();
      expect(drawer.props("evaluator")).toEqual({
        traceId: "judge-tone",
        stream: "_evaluator",
        startTime: judgeIssue.timestamp - 3_600_000_000,
        endTime: judgeIssue.timestamp + 3_600_000_000,
      });
      expect(drawer.props("view")).toBe("evaluator");

      document
        .querySelector<HTMLButtonElement>('[data-test="ai-trace-drawer-view-trace"]')!
        .click();
      await flushPromises();
      expect(drawer.props("view")).toBe("trace");
    },
  );

  it("uses a trace picker and keeps an accessible open-in-traces button on phones", async () => {
    viewport.mobile = true;
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    try {
      returnRow({ issues: [judgeIssue] });
      const wrapper = await mountPage();
      await wrapper.get(".o-row").trigger("click");
      await flushPromises();

      const picker = document.querySelector('[data-test="ai-trace-drawer-view-dropdown-btn"]');
      expect(picker?.textContent?.trim()).toBe("Trace");
      const openInTraces = document.querySelector('[data-test="ai-trace-drawer-open-in-traces"]');
      expect(openInTraces?.getAttribute("aria-label")).toBe("Open in Traces");
      expect(openInTraces?.textContent?.trim()).toBe("");
    } finally {
      viewport.mobile = false;
      vi.unstubAllGlobals();
    }
  });

  it("shows the judge's reason, looking up evaluator traces by escaped id", async () => {
    const quoted = { ...judgeIssue, evaluatorTraceId: "judge-o'x" };
    mockEvaluatorQuery.mockResolvedValueOnce([
      {
        trace_id: "judge-o'x",
        attributes_score_config_id: "cfg-relevance",
        attributes_response: JSON.stringify({ reasoning: "Answer ignores the question" }),
      },
    ]);
    returnRow({ issues: [quoted] });
    const wrapper = await mountPage();
    await wrapper.get(".o-row").trigger("click");
    await flushPromises();

    expect(mockEvaluatorQuery.mock.calls[0][0]).toContain("trace_id IN ('judge-o''x')");
    const reason = document.querySelector('[data-test="ai-discovery-drawer-reason-cfg-relevance"]');
    expect(reason?.textContent).toContain("Answer ignores the question");
    // One line under its score; the full reason is the tooltip.
    expect(reason?.classList.contains("truncate")).toBe(true);
  });

  it("opens each score's evaluator trace on that score's own judge call", async () => {
    const tone = { ...judgeIssue, scoreConfigId: "cfg-tone", scoreConfigName: "Tone" };
    mockEvaluatorQuery.mockResolvedValueOnce([
      {
        trace_id: "judge-relevance",
        span_id: "span-rel",
        attributes_score_config_id: "cfg-relevance",
      },
      { trace_id: "judge-relevance", span_id: "span-tone", attributes_score_config_id: "cfg-tone" },
    ]);
    returnRow({ issues: [judgeIssue, tone] });
    const wrapper = await mountPage();
    await wrapper.get(".o-row").trigger("click");
    await flushPromises();

    const drawer = wrapper.getComponent(AiTraceDrawer);
    expect(mockEvaluatorQuery.mock.calls[0][0]).toContain("span_id");
    // The view toggle opens the whole run; only a score's own link picks a call.
    expect(drawer.props("evaluator")?.spanId).toBeUndefined();

    document
      .querySelector<HTMLButtonElement>('[data-test="ai-discovery-drawer-evaluator-cfg-tone"]')!
      .click();
    await flushPromises();
    expect(drawer.props("evaluator")).toMatchObject({
      traceId: "judge-relevance",
      stream: "_evaluator",
      spanId: "span-tone",
    });

    document
      .querySelector<HTMLButtonElement>(
        '[data-test="ai-discovery-drawer-evaluator-cfg-relevance"]',
      )!
      .click();
    await flushPromises();
    expect(drawer.props("evaluator")?.spanId).toBe("span-rel");
  });

  it("lists scores without judge traces without offering an evaluator view", async () => {
    returnRow({ issues: [codeIssue] });
    const wrapper = await mountPage();
    await wrapper.get(".o-row").trigger("click");
    await flushPromises();

    expect(wrapper.getComponent(AiTraceDrawer).props("evaluator")).toBeNull();
    const footer = document.querySelector('[data-test="ai-discovery-drawer-issues"]')!;
    expect(footer.textContent).toContain("Grounded false · fails, needs true");
    const list = footer.querySelector<HTMLElement>(
      '[data-test="ai-discovery-drawer-issues-list"]',
    )!;
    expect(list.querySelector("button")).toBeNull();
    expect(document.querySelector('[data-test="ai-trace-drawer-view"]')).toBeNull();
  });

  it("collapses and expands the failing scores list from its heading toggle", async () => {
    returnRow({ issues: [codeIssue] });
    const wrapper = await mountPage();
    await wrapper.get(".o-row").trigger("click");
    await flushPromises();

    const toggle = document.querySelector<HTMLButtonElement>(
      '[data-test="ai-discovery-drawer-issues-toggle"]',
    )!;
    const list = document.querySelector<HTMLElement>(
      '[data-test="ai-discovery-drawer-issues-list"]',
    )!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe(list.id);
    expect(list.style.display).toBe("");

    toggle.click();
    await flushPromises();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(list.style.display).toBe("none");

    toggle.click();
    await flushPromises();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(list.style.display).toBe("");
  });

  it("routes a session row with failing scores to the session detail view", async () => {
    localStorage.setItem("o2_ai_discovery_scope", "session");
    returnRow({
      scope: "session",
      targetId: "s1",
      sessionId: "s1",
      traceId: null,
      refTimestamp: 2_000_000_000,
      sourceStream: "sessions",
      quality: "multiple",
      issueCount: 2,
      issues: [judgeIssue, codeIssue],
    });
    const wrapper = await mountPage();
    expect(wrapper.get('[data-test="discovery-quality-cell"]').attributes("aria-label")).toContain(
      "2 failing scores",
    );
    expect(mockPush).not.toHaveBeenCalled();

    await wrapper.get(".o-row").trigger("click");

    expect(wrapper.getComponent(AiTraceDrawer).props("open")).toBe(false);

    expect(mockPush).toHaveBeenCalledWith({
      name: "sessionDetails",
      query: {
        org_identifier: "test-org",
        stream: "sessions",
        from: 2_000_000_000 - 3_600_000_000,
        to: 2_000_000_000 + 3_600_000_000,
        session_id: "s1",
      },
    });
  });

  it("omits the stream when the row has none, so the view falls back", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    state.openTarget({
      scope: "trace",
      targetId: "trace-5",
      traceId: "trace-5",
      sessionId: null,
      refTimestamp: 1_000_000_000,
      sourceStream: null,
    });

    expect(mockPush.mock.calls[0][0].query).not.toHaveProperty("stream");
  });

  it("opens a span row on its parent trace", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;

    state.openTarget({
      scope: "span",
      targetId: "span-1",
      traceId: "trace-9",
      sessionId: null,
      refTimestamp: 5_000_000_000,
      sourceStream: "default",
      issues: [],
    });

    // A span opens its parent trace in the drawer with itself selected.
    expect(mockPush).not.toHaveBeenCalled();
    expect(state.drawerTrace).toMatchObject({ traceId: "trace-9", spanId: "span-1" });
  });

  // OTable keys the row pointer cursor on whether a row-click listener is bound.
  const rowListener = (wrapper: Awaited<ReturnType<typeof mountPage>>) =>
    wrapper.findComponent({ name: "OTable" }).vm.$.vnode.props?.onRowClick;

  it("drops the row affordance, shows the lock and opens nothing while traces are locked", async () => {
    const wrapper = await mountPage({ traces: "locked" });

    expect(rowListener(wrapper)).toBeUndefined();
    expect(wrapper.find('[data-test="ai-discovery-row-lock"]').exists()).toBe(true);
    await wrapper.find(".o-row").trigger("click");
    expect(mockPush).not.toHaveBeenCalled();
    expect(wrapper.findComponent({ name: "AiTraceDrawer" }).props("open")).toBe(false);
  });

  it("keeps rows clickable with no lock when the license enables traces", async () => {
    const wrapper = await mountPage({ traces: "enabled" });

    expect(rowListener(wrapper)).toBeTypeOf("function");
    expect(wrapper.find('[data-test="ai-discovery-row-lock"]').exists()).toBe(false);
    await wrapper.find(".o-row").trigger("click");
    // The row has a stream, so its trace opens in the in-page drawer.
    expect(wrapper.findComponent({ name: "AiTraceDrawer" }).props("open")).toBe(true);
  });
});
