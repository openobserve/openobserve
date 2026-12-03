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

import { ref } from "vue";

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

vi.mock("@/services/llm-queues.service", () => ({
  default: { list: (...args: any[]) => mockListQueues(...args) },
}));

vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockToast(...args),
}));

vi.mock("vuex", () => ({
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
      <slot name="toolbar" /><slot name="selection-actions" /><slot name="footer-note" />
      <div v-for="row in data || []" class="o-row" @click="$emit('rowClick', row)">
        <slot name="cell-trace" :row="row" /><slot name="cell-quality" :row="row" /></div></div>`,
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
    props: ["scope", "queues", "loading", "busy", "label", "variant", "dataTest"],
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
  mockAddToQueue.mockReset().mockResolvedValue(1);
  mockListQueues.mockReset().mockResolvedValue([]);
  mockToast.mockReset();
  mockPush.mockReset();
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
    });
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
  it("enqueues a single row and refetches", async () => {
    const wrapper = await mountPage();
    const row = (wrapper.vm as any).$.setupState.items[0];

    await (wrapper.vm as any).$.setupState.addToQueue({ id: "q1", name: "Safety" }, [row]);
    await flushPromises();

    expect(mockAddToQueue).toHaveBeenCalledWith("test-org", "q1", [row]);
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "success", action: expect.anything() }),
    );
    expect(mockSearch).toHaveBeenCalledTimes(2);
  });

  it("enqueues a multi-row selection through the same path", async () => {
    const wrapper = await mountPage();
    const state = (wrapper.vm as any).$.setupState;
    const rows = [state.items[0], { ...state.items[0], targetId: "trace-2" }];

    await state.addToQueue({ id: "q1", name: "Safety" }, rows);
    await flushPromises();

    // One call carrying every row — the service fans out the per-item POSTs.
    expect(mockAddToQueue).toHaveBeenCalledTimes(1);
    expect(mockAddToQueue).toHaveBeenCalledWith("test-org", "q1", rows);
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
      expect(footer.textContent).toContain("Relevance 0.20 (healthy ≥ 0.7)");
      expect(footer.textContent).toContain("Tone");
      expect(footer.textContent).toContain("Grounded: false (healthy: true)");
      const buttons = footer.querySelectorAll<HTMLButtonElement>("button");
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
    }
  });

  it("lists scores without judge traces without offering an evaluator view", async () => {
    returnRow({ issues: [codeIssue] });
    const wrapper = await mountPage();
    await wrapper.get(".o-row").trigger("click");
    await flushPromises();

    expect(wrapper.getComponent(AiTraceDrawer).props("evaluator")).toBeNull();
    const footer = document.querySelector('[data-test="ai-discovery-drawer-issues"]')!;
    expect(footer.textContent).toContain("Grounded: false (healthy: true)");
    expect(footer.querySelector("button")).toBeNull();
    expect(document.querySelector('[data-test="ai-trace-drawer-view"]')).toBeNull();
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
    await wrapper.get('button[data-test="discovery-quality-details-trigger"]').trigger("click");
    await flushPromises();

    expect(
      document.querySelector('[role="dialog"][aria-label="Failing scores"]')?.textContent,
    ).toContain("Grounded: false (healthy: true)");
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
