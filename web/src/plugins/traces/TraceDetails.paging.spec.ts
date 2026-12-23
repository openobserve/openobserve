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

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { ref } from "vue";
import TraceDetails from "@/plugins/traces/TraceDetails.vue";
import { TRACE_SERVICE_DETECTION_KEY } from "@/utils/traces/useSpanServiceDetection";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";

const mocks = vi.hoisted(() => ({
  getTraceDetails: vi.fn(),
  fetchRum: vi.fn(),
  formatRum: vi.fn(),
  notifyError: vi.fn(),
  scrollToIndex: vi.fn(),
  loadKeyFields: vi.fn(async (): Promise<unknown> => ({})),
}));

vi.mock("@tanstack/vue-virtual", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, any>;
  return {
    ...actual,
    useVirtualizer: (options: unknown) => {
      const virtualizer = actual.useVirtualizer(options);
      virtualizer.value.scrollToIndex = mocks.scrollToIndex;
      return virtualizer;
    },
  };
});

vi.mock("@/services/search", async (importOriginal) => {
  const actual = (await importOriginal()) as { default: Record<string, unknown> };
  return { default: { ...actual.default, get_trace_details: mocks.getTraceDetails } };
});

vi.mock("@/composables/rum/useRumSpanBuilder", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    BROWSER_DATA_WAIT_MS: 50,
    BROWSER_DATA_LIMIT_MS: 400,
    default: () => ({
      fetchRumEventsForTrace: mocks.fetchRum,
      formatRumEventsAsSpans: mocks.formatRum,
    }),
  };
});

vi.mock("@/composables/useNotifications", () => ({
  default: () => ({ showErrorNotification: mocks.notifyError }),
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

const narrow = vi.hoisted(() => ({ value: false }));
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  return {
    default: () => {
      const wide = computed(() => !narrow.value);
      return {
        isMobile: computed(() => narrow.value),
        isTablet: computed(() => false),
        isDesktop: wide,
        mdUp: wide,
        lgUp: wide,
        xl2Up: wide,
      };
    },
  };
});

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: vi.fn().mockResolvedValue({ list: [{ name: "test-stream" }] }),
    getStream: vi.fn().mockResolvedValue({ name: "test-stream", schema: [] }),
  }),
}));

vi.mock("@/composables/useServiceCorrelation", () => ({
  useServiceCorrelation: () => ({ loadKeyFields: mocks.loadKeyFields }),
  TRACE_SERVICE_DETECTION_KEY: Symbol("traceServiceDetection"),
  initServiceCorrelationProviders: vi.fn(),
}));

const node = document.createElement("div");
node.setAttribute("id", "app");
node.style.height = "1024px";
document.body.appendChild(node);

const BASE_NS = 1_755_853_746_000_000_000;

function span(id: string, parent: string, offsetUs: number, service = "svc-a", extra = {}) {
  const start = BASE_NS + offsetUs * 1_000;
  return {
    _timestamp: Math.floor(start / 1_000),
    trace_id: "trace-a",
    span_id: id,
    reference_parent_span_id: parent,
    start_time: start,
    end_time: start + 1_000_000,
    duration: 1_000,
    operation_name: `op-${id}`,
    service_name: service,
    span_kind: "2",
    span_status: "OK",
    ...extra,
  };
}

function page(hits: any[], hasMore: boolean, extra: Record<string, unknown> = {}) {
  const last = hits[hits.length - 1];
  return {
    data: {
      hits,
      total: hits.length,
      has_more: hasMore,
      next_after: hasMore ? { start_time: String(last.start_time), span_id: last.span_id } : null,
      ...extra,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const STUBS = {
  "chart-renderer": { template: "<div />", props: ["data", "id"] },
  "trace-tree": {
    template: '<div data-test="trace-tree" />',
    props: ["collapseMapping", "spans", "baseTracePosition", "spanDimensions", "spanMap"],
    methods: {
      nextMatch: vi.fn(),
      prevMatch: vi.fn(),
      cancelScroll: vi.fn(),
      scrollToSpan: vi.fn(),
    },
  },
  "trace-header": { template: "<div />", props: ["baseTracePosition", "splitterWidth"] },
  "trace-details-sidebar": { template: "<div />", props: ["span"] },
};

const TRUNCATED = '[data-test="trace-details-truncated-banner"]';
const PARTIAL = '[data-test="trace-details-partial-banner"]';
const BROWSER_LOADING = '[data-test="trace-details-browser-data-loading"]';
const BROWSER_SHOW = '[data-test="trace-details-browser-data-show"]';
const LOAD_MORE = '[data-test="trace-details-load-more-btn"]';

// A ref, so a route change reaches computeds that read the current route, as navigation would.
const currentRoute = ref<any>(null);

function setRoute(traceId: string, spanId?: string) {
  currentRoute.value = {
    query: {
      trace_id: traceId,
      ...(spanId ? { span_id: spanId } : {}),
      from: "1755853740000000",
      to: "1755853750000000",
      stream: "test-stream",
      org_identifier: "default",
    },
    name: "traceDetails",
  };
  vi.spyOn(router, "currentRoute", "get").mockReturnValue(currentRoute as any);
}

const spanIds = (wrapper: any) => wrapper.vm.spanList.map((s: any) => s.span_id).sort();

describe("TraceDetails - keyset paging", () => {
  let wrapper: any;

  async function mountDetails(
    props: Record<string, unknown> = { traceId: "trace-a" },
    stubs: Record<string, unknown> = STUBS,
  ) {
    wrapper = mount(TraceDetails, {
      attachTo: "#app",
      props,
      global: { plugins: [i18n, router], provide: { store }, stubs },
    });
    await flushPromises();
    await vi.waitFor(() => expect(wrapper.vm.spanList.length).toBeGreaterThan(0));
    await flushPromises();
  }

  beforeEach(() => {
    localStorage.removeItem("o2_trace_active_tab");
    localStorage.removeItem("o2_trace_tab_order");
    mocks.getTraceDetails.mockReset();
    mocks.fetchRum.mockReset();
    mocks.formatRum.mockReset();
    mocks.notifyError.mockReset();
    mocks.fetchRum.mockResolvedValue({
      tracedResources: [],
      viewEvents: [],
      actionEvents: [],
      allViewEvents: [],
    });
    mocks.formatRum.mockReturnValue([]);
    setRoute("trace-a");
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.restoreAllMocks();
  });

  it("shows the truncation banner and a load-more button while the trace has more spans", async () => {
    mocks.getTraceDetails.mockResolvedValueOnce(
      page([span("r", "", 0), span("a", "r", 10), span("b", "r", 20)], true),
    );
    await mountDetails();

    expect(wrapper.find(TRUNCATED).text()).toContain("Showing the first 3 spans of this trace");
    expect(wrapper.find(LOAD_MORE).text()).toContain("Load next 3 spans");
    expect(wrapper.find(PARTIAL).exists()).toBe(false);
  });

  it("hides the banner when the first page is the whole trace", async () => {
    mocks.getTraceDetails.mockResolvedValueOnce(
      page([span("r", "", 0), span("a", "r", 10)], false),
    );
    await mountDetails();

    expect(wrapper.find(TRUNCATED).exists()).toBe(false);
    expect(wrapper.find(LOAD_MORE).exists()).toBe(false);
  });

  it("loads the next page by cursor, deduplicates it and re-parents an orphan", async () => {
    // x starts before its parent p, so it arrives on page 1 and p on page 2.
    mocks.getTraceDetails
      .mockResolvedValueOnce(page([span("r", "", 0), span("x", "p", 5)], true))
      .mockResolvedValueOnce(page([span("x", "p", 5), span("p", "r", 6)], false));
    await mountDetails();
    expect(wrapper.vm.traceTree.map((s: any) => s.spanId)).toEqual(["r", "x"]);

    await wrapper.find(LOAD_MORE).trigger("click");
    await flushPromises();

    expect(mocks.getTraceDetails).toHaveBeenCalledTimes(2);
    expect(mocks.getTraceDetails.mock.calls[1][0]).toMatchObject({
      trace_id: "trace-a",
      after_start_time: String(BASE_NS + 5_000),
      after_span_id: "x",
    });
    expect(spanIds(wrapper)).toEqual(["p", "r", "x"]);
    const [root] = wrapper.vm.traceTree;
    expect(wrapper.vm.traceTree).toHaveLength(1);
    expect(root.spanId).toBe("r");
    expect(root.spans[0].spanId).toBe("p");
    expect(root.spans[0].spans[0].spanId).toBe("x");
    expect(wrapper.find(TRUNCATED).exists()).toBe(false);
  });

  it("shows the partial banner for a partial page, even when it is short and final", async () => {
    mocks.getTraceDetails.mockResolvedValueOnce(
      page([span("r", "", 0)], false, { is_partial: true }),
    );
    await mountDetails();

    expect(wrapper.find(PARTIAL).text()).toContain(
      "Some spans of this trace could not be read. The waterfall may be incomplete.",
    );
    expect(wrapper.find(TRUNCATED).exists()).toBe(false);

    // An embedding host that read the spans itself reports the same partial answer.
    wrapper.unmount();
    wrapper = mount(TraceDetails, {
      attachTo: "#app",
      props: {
        mode: "embedded",
        traceIdProp: "trace-a",
        spanListProp: [span("r", "", 0)],
        partialProp: true,
      },
      global: { plugins: [i18n, router], provide: { store }, stubs: STUBS },
    });
    await flushPromises();
    expect(mocks.getTraceDetails).toHaveBeenCalledTimes(1);
    expect(wrapper.find(PARTIAL).exists()).toBe(true);
  });

  it("never appends a late page of trace A to trace B", async () => {
    const lateA = deferred<any>();
    let firstPages = 0;
    mocks.getTraceDetails.mockImplementation((args: any) => {
      if (args.after_span_id) return lateA.promise;
      firstPages++;
      return Promise.resolve(
        firstPages === 1
          ? page([span("r", "", 0), span("a", "r", 10)], true)
          : page([span("b1", "", 0, "svc-b"), span("b2", "b1", 10, "svc-b")], false),
      );
    });
    await mountDetails();

    await wrapper.find(LOAD_MORE).trigger("click");
    setRoute("trace-b");
    await flushPromises();
    expect(mocks.getTraceDetails.mock.calls.at(-1)[0].trace_id).toBe("trace-b");
    expect(spanIds(wrapper)).toEqual(["b1", "b2"]);

    lateA.resolve(page([span("z", "a", 20)], false));
    await flushPromises();

    expect(spanIds(wrapper)).toEqual(["b1", "b2"]);
    expect(wrapper.vm.traceTree.map((s: any) => s.spanId)).toEqual(["b1"]);
  });

  it("loads the route's new trace and selects its span when trace_id changes", async () => {
    mocks.getTraceDetails.mockImplementation((args: any) =>
      Promise.resolve(
        args.trace_id === "trace-a"
          ? page([span("r", "", 0), span("a", "r", 10)], false)
          : page([span("b1", "", 0, "svc-b"), span("b2", "b1", 10, "svc-b")], false),
      ),
    );
    await mountDetails();
    expect(mocks.getTraceDetails).toHaveBeenCalledTimes(1);

    setRoute("trace-b", "b2");
    await flushPromises();

    expect(mocks.getTraceDetails).toHaveBeenCalledTimes(2);
    expect(mocks.getTraceDetails.mock.calls[1][0].trace_id).toBe("trace-b");
    expect(spanIds(wrapper)).toEqual(["b1", "b2"]);
    expect(wrapper.vm.selectedSpanId).toBe("b2");
    expect(wrapper.vm.searchObj.data.traceDetails.showSpanDetails).toBe(true);
  });

  it("keeps the service detection config when the trace changes while it loads", async () => {
    const keyFields = deferred<unknown>();
    mocks.loadKeyFields.mockReturnValueOnce(keyFields.promise);
    mocks.getTraceDetails.mockImplementation((args: any) =>
      Promise.resolve(page([span(args.trace_id === "trace-a" ? "r" : "b1", "", 0)], false)),
    );
    await mountDetails();
    setRoute("trace-b");
    await flushPromises();
    expect(spanIds(wrapper)).toEqual(["b1"]);

    const detection = { server_kinds: ["2"], rules: [] };
    keyFields.resolve({ traces: { service_detection: detection } });
    await flushPromises();
    expect(wrapper.vm.$.provides[TRACE_SERVICE_DETECTION_KEY].value).toEqual(detection);
  });

  it("does not reload when only the route's span_id changes", async () => {
    mocks.getTraceDetails.mockResolvedValue(page([span("r", "", 0), span("a", "r", 10)], false));
    await mountDetails();

    setRoute("trace-a", "a");
    await flushPromises();

    expect(mocks.getTraceDetails).toHaveBeenCalledTimes(1);
    expect(spanIds(wrapper)).toEqual(["a", "r"]);
  });

  it("ignores a route trace_id change when embedded", async () => {
    mocks.getTraceDetails.mockResolvedValue(page([span("r", "", 0), span("a", "r", 10)], false));
    wrapper = mount(TraceDetails, {
      attachTo: "#app",
      props: {
        mode: "embedded",
        traceIdProp: "trace-a",
        streamNameProp: "test-stream",
        startTimeProp: 1755853740000000,
        endTimeProp: 1755853750000000,
      },
      global: { plugins: [i18n, router], provide: { store }, stubs: STUBS },
    });
    await flushPromises();
    await vi.waitFor(() => expect(wrapper.vm.spanList.length).toBeGreaterThan(0));
    expect(mocks.getTraceDetails).toHaveBeenCalledTimes(1);

    setRoute("trace-b", "b2");
    await flushPromises();

    expect(mocks.getTraceDetails).toHaveBeenCalledTimes(1);
    expect(spanIds(wrapper)).toEqual(["a", "r"]);
  });

  it("ignores a route trace_id change on another route", async () => {
    mocks.getTraceDetails.mockResolvedValue(page([span("r", "", 0), span("a", "r", 10)], false));
    await mountDetails();

    currentRoute.value = {
      ...currentRoute.value,
      name: "traces",
      query: { ...currentRoute.value.query, trace_id: "trace-b" },
    };
    await flushPromises();

    expect(mocks.getTraceDetails).toHaveBeenCalledTimes(1);
    expect(spanIds(wrapper)).toEqual(["a", "r"]);
  });

  it("never shows a slow first page of trace A after the route moved to trace B", async () => {
    const slowA = deferred<any>();
    mocks.getTraceDetails.mockImplementation((args: any) =>
      args.trace_id === "trace-a"
        ? slowA.promise
        : Promise.resolve(page([span("b1", "", 0, "svc-b"), span("b2", "b1", 10, "svc-b")], false)),
    );
    wrapper = mount(TraceDetails, {
      attachTo: "#app",
      props: { traceId: "trace-a" },
      global: { plugins: [i18n, router], provide: { store }, stubs: STUBS },
    });
    await vi.waitFor(() => expect(mocks.getTraceDetails).toHaveBeenCalledTimes(1));

    setRoute("trace-b");
    await flushPromises();
    await vi.waitFor(() => expect(spanIds(wrapper)).toEqual(["b1", "b2"]));

    slowA.resolve(page([span("r", "", 0), span("a", "r", 10)], false));
    await flushPromises();

    expect(spanIds(wrapper)).toEqual(["b1", "b2"]);
    expect(wrapper.vm.traceTree.map((s: any) => s.spanId)).toEqual(["b1"]);
    expect(mocks.notifyError).not.toHaveBeenCalled();
  });

  it("keeps no span selected when the new trace_id comes without a span_id", async () => {
    mocks.getTraceDetails.mockImplementation((args: any) =>
      Promise.resolve(
        args.trace_id === "trace-a"
          ? page([span("r", "", 0), span("a", "r", 10)], false)
          : page([span("b1", "", 0, "svc-b"), span("a", "b1", 10, "svc-b")], false),
      ),
    );
    setRoute("trace-a", "a");
    await mountDetails();
    expect(wrapper.vm.selectedSpanId).toBe("a");

    setRoute("trace-b");
    await flushPromises();

    expect(spanIds(wrapper)).toEqual(["a", "b1"]);
    expect(wrapper.vm.selectedSpanId).toBeFalsy();
  });

  it("drops a late page of trace A once its view unmounts and trace B mounts", async () => {
    const lateA = deferred<any>();
    mocks.getTraceDetails.mockImplementation((args: any) => {
      if (args.after_span_id) return lateA.promise;
      return Promise.resolve(
        args.trace_id === "trace-a"
          ? page([span("r", "", 0), span("a", "r", 10)], true)
          : page([span("b1", "", 0, "svc-b"), span("b2", "b1", 10, "svc-b")], false),
      );
    });
    await mountDetails();
    await wrapper.find(LOAD_MORE).trigger("click");
    wrapper.unmount();

    setRoute("trace-b");
    await mountDetails();
    expect(spanIds(wrapper)).toEqual(["b1", "b2"]);

    lateA.resolve(page([span("z", "a", 20)], false));
    await flushPromises();

    expect(spanIds(wrapper)).toEqual(["b1", "b2"]);
  });

  it("renders native spans before RUM and ignores enrichment after a stream change", async () => {
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.getTraceDetails
      .mockResolvedValueOnce(page([span("a", "browser", 0)], false))
      .mockResolvedValueOnce(page([span("b", "", 0)], false));
    wrapper = mount(TraceDetails, {
      attachTo: "#app",
      props: {
        mode: "embedded",
        traceIdProp: "trace-a",
        streamNameProp: "first",
        ownStreamName: true,
        startTimeProp: 1755853740000000,
        endTimeProp: 1755853750000000,
      },
      global: { plugins: [i18n, router], provide: { store }, stubs: STUBS },
    });
    await vi.waitFor(() =>
      expect(wrapper.vm.searchObj.data.traceDetails.isLoadingTraceDetails).toBe(false),
    );
    expect(spanIds(wrapper)).toEqual(["a"]);
    expect(wrapper.vm.traceTree[0].spanId).toBe("a");
    const firstSignal = mocks.getTraceDetails.mock.calls[0][0].signal;
    expect(firstSignal.aborted).toBe(false);
    const lookupSignal = mocks.fetchRum.mock.calls[0][2] as AbortSignal;
    expect(lookupSignal.aborted).toBe(false);

    await wrapper.setProps({ streamNameProp: "second" });
    await flushPromises();
    expect(firstSignal.aborted).toBe(true);
    expect(lookupSignal.aborted).toBe(true);
    expect(mocks.getTraceDetails).toHaveBeenCalledTimes(2);
    const second = mocks.getTraceDetails.mock.calls[1][0];
    expect(second.stream_name).toBe("second");
    expect(second.signal.aborted).toBe(false);
    rum.resolve({});
    await flushPromises();
    expect(mocks.formatRum).not.toHaveBeenCalled();
    expect(spanIds(wrapper)).toEqual(["b"]);
    expect(wrapper.vm.traceTree[0].spanId).toBe("b");
    expect(mocks.notifyError).not.toHaveBeenCalled();
    wrapper.unmount();
    wrapper = undefined;
    expect(second.signal.aborted).toBe(true);
  });

  it("keeps a linked RUM span selected until its browser data arrives", async () => {
    setRoute("trace-a", "browser");
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.formatRum.mockReturnValueOnce([span("browser", "", 0, "Frontend")]);
    mocks.getTraceDetails.mockResolvedValueOnce(page([span("a", "browser", 10)], false));
    await mountDetails();
    expect(mocks.notifyError).not.toHaveBeenCalled();
    rum.resolve({});
    await flushPromises();
    expect(wrapper.vm.selectedSpanId).toBe("browser");
    expect(spanIds(wrapper)).toEqual(["a", "browser"]);
    expect(mocks.notifyError).not.toHaveBeenCalled();
  });

  it("keeps absolute zoom and collapsed rows when a late browser span extends the axis", async () => {
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.formatRum.mockReturnValueOnce([span("browser", "", 0, "Frontend")]);
    mocks.getTraceDetails.mockResolvedValueOnce(
      page([span("a", "browser", 1000), span("b", "a", 1100)], false),
    );
    await mountDetails();
    wrapper.vm.toggleSpanCollapse("a");
    wrapper.vm.updateChart({ start: 0.1, end: 0.8 });
    const start = wrapper.vm.baseTracePosition.startTimeUs;
    expect(wrapper.vm.baseTracePosition.durationUs).toBeCloseTo(700);
    rum.resolve({});
    await flushPromises();
    await wrapper.find(BROWSER_SHOW).trigger("click");
    expect(wrapper.vm.baseTracePosition.startTimeUs).toBe(start);
    expect(wrapper.vm.baseTracePosition.durationUs).toBeCloseTo(700);
    expect(wrapper.vm.spanPositionList.map((row: { spanId: string }) => row.spanId)).toEqual([
      "browser",
      "a",
    ]);
  });

  const shownText = (selector: string) =>
    wrapper
      .find(selector)
      .findAll("span.row-start-1")
      .filter((label: any) => !label.classes("invisible"))
      .map((label: any) => label.text())
      .join("");
  const rowIds = () => wrapper.vm.spanPositionList.map((row: { spanId: string }) => row.spanId);
  const replayable = { rum_session_id: "s1", rum_session_has_replay: true };

  it("leaves the rows and the axis alone when browser data lands late, and adds it on request", async () => {
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.formatRum.mockReturnValueOnce([span("browser", "", 0, "Frontend", replayable)]);
    mocks.getTraceDetails.mockResolvedValueOnce(
      page([span("a", "browser", 1000), span("b", "a", 1100)], false),
    );
    await mountDetails();
    const axis = JSON.stringify(wrapper.vm.baseTracePosition);
    expect(shownText(BROWSER_LOADING)).toBe("Loading browser data");
    expect(wrapper.find(BROWSER_SHOW).exists()).toBe(false);

    rum.resolve({});
    await flushPromises();
    expect(rowIds()).toEqual(["a", "b"]);
    expect(JSON.stringify(wrapper.vm.baseTracePosition)).toBe(axis);
    expect(wrapper.find(BROWSER_LOADING).exists()).toBe(false);
    expect(shownText(BROWSER_SHOW)).toBe("Show browser data");
    // The replay button shares the tab row, so it comes with the rows.
    expect(wrapper.vm.hasReplaySession).toBe(false);

    await wrapper.find(BROWSER_SHOW).trigger("click");
    expect(wrapper.vm.hasReplaySession).toBe(true);
    expect(rowIds()).toEqual(["browser", "a", "b"]);
    expect(JSON.stringify(wrapper.vm.baseTracePosition)).not.toBe(axis);
    expect(wrapper.find(BROWSER_SHOW).exists()).toBe(false);
  });

  it("draws browser data that lands within the wait together with the first rows", async () => {
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.formatRum.mockReturnValueOnce([span("browser", "", 0, "Frontend")]);
    mocks.getTraceDetails.mockResolvedValueOnce(page([span("a", "browser", 1000)], false));
    wrapper = mount(TraceDetails, {
      attachTo: "#app",
      props: { traceId: "trace-a" },
      global: { plugins: [i18n, router], provide: { store }, stubs: STUBS },
    });
    await flushPromises();
    expect(wrapper.vm.spanList).toEqual([]);
    rum.resolve({});
    await flushPromises();
    expect(rowIds()).toEqual(["browser", "a"]);
    expect(wrapper.find(BROWSER_LOADING).exists()).toBe(false);
    expect(wrapper.find(BROWSER_SHOW).exists()).toBe(false);
  });

  it("offers waiting browser data beside the header actions on a narrow screen", async () => {
    narrow.value = true;
    try {
      const rum = deferred<unknown>();
      mocks.fetchRum.mockReturnValueOnce(rum.promise);
      mocks.formatRum.mockReturnValueOnce([span("browser", "", 0, "Frontend")]);
      mocks.getTraceDetails.mockResolvedValueOnce(page([span("a", "browser", 1000)], false));
      await mountDetails();
      const besideShareButton = (selector: string) =>
        !!wrapper
          .find(selector)
          .element.closest('[role="status"]')!
          .parentElement!.querySelector('[data-test="trace-details-share-link-btn"]');
      expect(wrapper.findAll(BROWSER_LOADING)).toHaveLength(1);
      expect(besideShareButton(BROWSER_LOADING)).toBe(true);

      rum.resolve({});
      await flushPromises();
      expect(wrapper.findAll(BROWSER_SHOW)).toHaveLength(1);
      expect(besideShareButton(BROWSER_SHOW)).toBe(true);
    } finally {
      narrow.value = false;
    }
  });

  it.each([
    ["session replay", { hideSessionReplayButton: true }],
    [
      "the dashboard trace explorer",
      { ownStreamName: true, ignoreSavedTab: true, openLinksInNewTab: true },
    ],
  ])("offers late browser data beside the tabs without a header, as in %s", async (_, host) => {
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.formatRum.mockReturnValueOnce([span("browser", "", 0, "Frontend")]);
    mocks.getTraceDetails.mockResolvedValueOnce(page([span("a", "browser", 1000)], false));
    await mountDetails({
      mode: "embedded",
      showHeader: false,
      traceIdProp: "trace-a",
      streamNameProp: "test-stream",
      spanListProp: [],
      startTimeProp: 1755853740000000,
      endTimeProp: 1755853750000000,
      showTimeline: true,
      initialTimelineExpanded: false,
      ...host,
    });
    expect(wrapper.find(`.trace-details-view-tabs ${BROWSER_LOADING}`).exists()).toBe(true);

    rum.resolve({});
    await flushPromises();
    expect(rowIds()).toEqual(["a"]);
    await wrapper.find(`.trace-details-view-tabs ${BROWSER_SHOW}`).trigger("click");
    expect(rowIds()).toEqual(["browser", "a"]);
    expect(wrapper.find(BROWSER_SHOW).exists()).toBe(false);
  });

  it("keeps the space of the hint beside the tabs when the lookup finds nothing", async () => {
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.getTraceDetails.mockResolvedValueOnce(page([span("a", "browser", 1000)], false));
    await mountDetails({
      mode: "embedded",
      showHeader: false,
      traceIdProp: "trace-a",
      streamNameProp: "test-stream",
      spanListProp: [],
      startTimeProp: 1755853740000000,
      endTimeProp: 1755853750000000,
    });
    const slot = () => wrapper.find('.trace-details-view-tabs [role="status"]');
    expect(slot().classes()).not.toContain("invisible");
    rum.resolve({});
    await flushPromises();
    expect(slot().classes()).toContain("invisible");
  });

  it("announces waiting browser data in the live region that said it was loading", async () => {
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.formatRum.mockReturnValueOnce([span("browser", "", 0, "Frontend")]);
    mocks.getTraceDetails.mockResolvedValueOnce(page([span("a", "browser", 1000)], false));
    await mountDetails();
    const region = wrapper.find(BROWSER_LOADING).element.closest('[role="status"]');
    rum.resolve({});
    await flushPromises();
    expect(region!.isConnected).toBe(true);
    expect(region!.contains(wrapper.find(BROWSER_SHOW).element)).toBe(true);
    expect(shownText(BROWSER_SHOW)).toBe("Show browser data");
  });

  it("scrolls the open span back into view when browser data is added above it", async () => {
    const scrollToSpan = STUBS["trace-tree"].methods.scrollToSpan;
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.formatRum.mockReturnValueOnce([span("browser", "", 0, "Frontend")]);
    mocks.getTraceDetails.mockResolvedValueOnce(page([span("a", "browser", 1000)], false));
    await mountDetails();
    wrapper.vm.updateSelectedSpan("a");
    rum.resolve({});
    await flushPromises();
    scrollToSpan.mockClear();
    await wrapper.find(BROWSER_SHOW).trigger("click");
    await flushPromises();
    expect(scrollToSpan).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("keeps the open span in view when the added rows match the search", async () => {
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.formatRum.mockReturnValueOnce([
      span("browser", "", 0, "Frontend", { operation_name: "rum_view_checkout" }),
    ]);
    mocks.getTraceDetails.mockResolvedValueOnce(
      page([span("a", "browser", 1000), span("b", "a", 1100), span("c", "a", 1200)], false),
    );
    const { "trace-tree": _stub, ...stubs } = STUBS;
    await mountDetails(undefined, stubs);
    wrapper.vm.updateSelectedSpan("c");
    wrapper.vm.searchQuery = "rum_view_";
    rum.resolve({});
    await flushPromises();
    mocks.scrollToIndex.mockClear();
    await wrapper.find(BROWSER_SHOW).trigger("click");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rowIds()).toEqual(["browser", "a", "b", "c"]);
    expect(wrapper.vm.searchResults).toBe(1);
    expect(mocks.scrollToIndex.mock.calls.map(([index]) => index)).toEqual([3]);
  });

  it("moves focus to the open view tab only after the button is pressed", async () => {
    const waitingData = async () => {
      const rum = deferred<unknown>();
      mocks.fetchRum.mockReturnValueOnce(rum.promise);
      mocks.formatRum.mockReturnValueOnce([span("browser", "", 0, "Frontend")]);
      mocks.getTraceDetails.mockResolvedValueOnce(page([span("a", "browser", 1000)], false));
      await mountDetails();
      rum.resolve({});
      await flushPromises();
    };
    await waitingData();
    wrapper.vm.updateSelectedSpan("browser");
    await flushPromises();
    expect(rowIds()).toEqual(["browser", "a"]);
    expect(document.activeElement).toBe(document.body);
    wrapper.unmount();

    await waitingData();
    wrapper.find(BROWSER_SHOW).element.focus();
    await wrapper.find(BROWSER_SHOW).trigger("click");
    await flushPromises();
    expect(document.activeElement?.getAttribute("data-test")).toBe("trace-details-waterfall-tab");
  });

  it("shows no hint on a later page before the lookup has passed its wait", async () => {
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.getTraceDetails
      .mockResolvedValueOnce(page([span("a", "", 1000)], true))
      .mockResolvedValueOnce(page([span("b", "browser", 1100)], false));
    await mountDetails();
    await wrapper.find(LOAD_MORE).trigger("click");
    await vi.waitFor(() => expect(mocks.fetchRum).toHaveBeenCalledTimes(1));
    await flushPromises();
    expect(wrapper.find(BROWSER_LOADING).exists()).toBe(false);
    await vi.waitFor(() => expect(wrapper.find(BROWSER_LOADING).exists()).toBe(true));
    rum.resolve({});
    await flushPromises();
  });

  it("stops a browser data lookup that never answers, and ignores a later answer", async () => {
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.formatRum.mockReturnValue([span("browser", "", 0, "Frontend")]);
    mocks.getTraceDetails.mockResolvedValueOnce(page([span("a", "browser", 1000)], false));
    await mountDetails();
    const signal = mocks.fetchRum.mock.calls[0][2] as AbortSignal;
    expect(wrapper.find(BROWSER_LOADING).exists()).toBe(true);
    expect(signal.aborted).toBe(false);

    await vi.waitFor(() => expect(wrapper.find(BROWSER_LOADING).exists()).toBe(false));
    expect(signal.aborted).toBe(true);
    rum.resolve({});
    await flushPromises();
    expect(rowIds()).toEqual(["a"]);
    expect(wrapper.find(BROWSER_SHOW).exists()).toBe(false);
  });

  it("removes the browser data hint when a late lookup finds nothing", async () => {
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.getTraceDetails.mockResolvedValueOnce(page([span("a", "browser", 1000)], false));
    await mountDetails();
    expect(wrapper.find(BROWSER_LOADING).exists()).toBe(true);
    rum.resolve({});
    await flushPromises();
    expect(wrapper.find(BROWSER_LOADING).exists()).toBe(false);
    expect(wrapper.find(BROWSER_SHOW).exists()).toBe(false);
  });

  it("adds waiting browser data when one of its spans is opened", async () => {
    const rum = deferred<unknown>();
    mocks.fetchRum.mockReturnValueOnce(rum.promise);
    mocks.formatRum.mockReturnValueOnce([span("browser", "", 0, "Frontend")]);
    mocks.getTraceDetails.mockResolvedValueOnce(page([span("a", "browser", 1000)], false));
    await mountDetails();
    rum.resolve({});
    await flushPromises();
    wrapper.vm.updateSelectedSpan("browser");
    expect(rowIds()).toEqual(["browser", "a"]);
  });

  it("ignores canceled details requests", async () => {
    mocks.getTraceDetails.mockRejectedValueOnce({ code: "ERR_CANCELED" });
    wrapper = mount(TraceDetails, {
      attachTo: "#app",
      props: { traceId: "trace-a" },
      global: { plugins: [i18n, router], provide: { store }, stubs: STUBS },
    });
    await flushPromises();
    expect(wrapper.vm.searchObj.data.traceDetails.isLoadingTraceDetails).toBe(false);
    expect(mocks.notifyError).not.toHaveBeenCalled();
  });

  it("shows an embedded trace as loading, then as failed, then loads it on Retry", async () => {
    const answer = deferred<unknown>();
    mocks.getTraceDetails
      .mockImplementationOnce(() => answer.promise.then(() => Promise.reject(new Error("down"))))
      .mockResolvedValue(page([span("r", "", 0)], false));
    wrapper = mount(TraceDetails, {
      attachTo: "#app",
      props: {
        mode: "embedded",
        traceIdProp: "trace-a",
        streamNameProp: "test-stream",
        startTimeProp: 1755853740000000,
        endTimeProp: 1755853750000000,
      },
      global: { plugins: [i18n, router], provide: { store }, stubs: STUBS },
    });
    await flushPromises();
    const loading = () => wrapper.find('[data-test="trace-details-embedded-skeleton"]').exists();
    const failed = () => wrapper.find('[data-test="trace-details-embedded-error"]');
    expect([loading(), failed().exists()]).toEqual([true, false]);
    answer.resolve(null);
    await vi.waitFor(() => expect(failed().exists()).toBe(true));
    expect(loading()).toBe(false);
    await failed().find("button").trigger("click");
    await vi.waitFor(() => expect(spanIds(wrapper)).toEqual(["r"]));
    await flushPromises();
    expect([loading(), failed().exists(), wrapper.vm.embeddedLoadError]).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("enriches with RUM once, after the page that first brings a dangling parent", async () => {
    mocks.getTraceDetails
      .mockResolvedValueOnce(page([span("r", "", 0), span("a", "r", 10)], true))
      .mockResolvedValueOnce(page([span("b", "browser-req", 20)], false));
    await mountDetails();
    expect(mocks.fetchRum).not.toHaveBeenCalled();

    await wrapper.find(LOAD_MORE).trigger("click");
    await flushPromises();

    expect(mocks.fetchRum).toHaveBeenCalledTimes(1);
    const [traceId, spans] = mocks.fetchRum.mock.calls[0];
    expect(traceId).toBe("trace-a");
    expect(spans.map((s: any) => s.span_id)).toEqual(["r", "a", "b"]);
  });

  it("tries RUM again on a later page while it has found nothing for a dangling parent", async () => {
    mocks.getTraceDetails
      .mockResolvedValueOnce(page([span("r", "", 0), span("x", "q", 5)], true))
      .mockResolvedValueOnce(page([span("y", "w", 6)], false));
    await mountDetails();
    expect(mocks.fetchRum).toHaveBeenCalledTimes(1);

    await wrapper.find(LOAD_MORE).trigger("click");
    await flushPromises();

    expect(mocks.fetchRum).toHaveBeenCalledTimes(2);
    expect(mocks.fetchRum.mock.calls[1][1].map((s: any) => s.span_id)).toEqual(["r", "x", "y"]);
  });

  it("tells the user when the next page fails to load, and keeps Load more", async () => {
    mocks.getTraceDetails
      .mockResolvedValueOnce(page([span("r", "", 0), span("a", "r", 10)], true))
      .mockRejectedValueOnce(new Error("network down"));
    await mountDetails();

    await wrapper.find(LOAD_MORE).trigger("click");
    await flushPromises();

    expect(mocks.notifyError).toHaveBeenCalledWith(
      i18n.global.t("traces.traceDetails.loadMoreFailed"),
    );
    expect(wrapper.find(LOAD_MORE).exists()).toBe(true);
    expect(spanIds(wrapper)).toEqual(["a", "r"]);
  });

  it("replaces a synthetic RUM span with the native span a later page brings", async () => {
    mocks.getTraceDetails
      .mockResolvedValueOnce(page([span("r", "", 0), span("x", "q", 5)], true))
      .mockResolvedValueOnce(page([span("q", "r", 6)], false));
    mocks.formatRum.mockReturnValue([span("q", "r", 4, "Frontend", { _is_trace_bridge: true })]);
    await mountDetails();
    expect(wrapper.vm.spanList.find((s: any) => s.span_id === "q")._is_trace_bridge).toBe(true);

    await wrapper.find(LOAD_MORE).trigger("click");
    await flushPromises();

    expect(mocks.fetchRum).toHaveBeenCalledTimes(1);
    const q = wrapper.vm.spanList.filter((s: any) => s.span_id === "q");
    expect(q).toHaveLength(1);
    expect(q[0]._is_trace_bridge).toBeUndefined();
    expect(q[0].service_name).toBe("svc-a");
  });
});

describe("TraceDetails - large and deep traces", () => {
  let wrapper: any;

  beforeEach(() => {
    localStorage.removeItem("o2_trace_active_tab");
    localStorage.removeItem("o2_trace_tab_order");
    mocks.getTraceDetails.mockReset();
    mocks.fetchRum.mockReset();
    mocks.formatRum.mockReset();
    mocks.notifyError.mockReset();
    mocks.fetchRum.mockResolvedValue({
      tracedResources: [],
      viewEvents: [],
      actionEvents: [],
      allViewEvents: [],
    });
    mocks.formatRum.mockReturnValue([]);
    setRoute("trace-a");
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.restoreAllMocks();
  });

  async function mountWith(hits: any[]) {
    mocks.getTraceDetails.mockResolvedValueOnce(page(hits, false));
    wrapper = mount(TraceDetails, {
      attachTo: "#app",
      props: { traceId: "trace-a" },
      global: { plugins: [i18n, router], provide: { store }, stubs: STUBS },
    });
    await flushPromises();
    await vi.waitFor(() => expect(wrapper.vm.spanList.length).toBe(hits.length), {
      timeout: 30_000,
    });
    await flushPromises();
  }

  it("builds the waterfall and service tree of a 20,000-level chain", async () => {
    const chain = Array.from({ length: 20_000 }, (_, i) =>
      span(`s${i}`, i === 0 ? "" : `s${i - 1}`, i, i % 2 ? "svc-b" : "svc-a"),
    );
    await mountWith(chain);

    const positions = wrapper.vm.spanPositionList;
    expect(positions).toHaveLength(20_000);
    expect(positions.every((s: any, i: number) => s.depth === i && s.spanId === `s${i}`)).toBe(
      true,
    );
    let depth = 0;
    let level = wrapper.vm.traceServiceMap.options.series[0].data;
    while (level?.length) {
      depth++;
      level = level[0].children;
    }
    expect(depth).toBe(20_000);
  }, 60_000);

  it("keeps the waterfall rows and totals of a branching trace", async () => {
    await mountWith([
      span("r", "", 0),
      span("a", "r", 10),
      span("b", "a", 20, "svc-b"),
      span("c", "r", 30, "svc-b"),
      span("d", "c", 40),
    ]);

    expect(
      wrapper.vm.spanPositionList.map((s: any) => [s.spanId, s.depth, s.currentIndex]),
    ).toEqual([
      ["r", 0, 0],
      ["a", 1, 1],
      ["b", 2, 2],
      ["c", 1, 3],
      ["d", 2, 4],
    ]);
    const byId = Object.fromEntries(wrapper.vm.spanPositionList.map((s: any) => [s.spanId, s]));
    expect(byId.r.totalSpans).toBe(4);
    expect(byId.a.totalSpans).toBe(1);
    expect(byId.d.totalSpans).toBe(0);
    const names = (nodes: any[]): any[] =>
      nodes.map((n) => [n.name.split(" ")[0], names(n.children)]);
    expect(names(wrapper.vm.traceServiceMap.options.series[0].data)).toEqual([
      [
        "svc-a",
        [
          ["svc-b", []],
          ["svc-b", [["svc-a", []]]],
        ],
      ],
    ]);
  });

  it("computes the trace bounds of 200,000 spans without a RangeError", async () => {
    await mountWith([span("r", "", 0), span("a", "r", 10)]);
    const big = Array.from({ length: 200_000 }, (_, i) => ({
      ...span(`s${i}`, "r", i),
      end_time: BASE_NS + i * 1_000 + 5_000,
    }));
    wrapper.vm.searchObj.data.traceDetails.spanList = big;
    await flushPromises();

    const lastEnd = BASE_NS + 199_999 * 1_000 + 5_000;
    expect(wrapper.vm.traceStartTime).toBe(BASE_NS);
    expect(wrapper.vm.traceMetadata).toMatchObject({
      total_spans: 200_000,
      start_time: BASE_NS,
      end_time: lastEnd,
    });
    expect(wrapper.vm.traceEvaluationRange).toEqual({
      startTime: Math.floor(BASE_NS / 1_000) - 1,
      endTime: Math.ceil(lastEnd / 1_000) + 1,
    });
  }, 60_000);
});

describe("TraceDetails - first page load failure", () => {
  let wrapper: any;

  beforeEach(() => {
    mocks.getTraceDetails.mockReset();
    mocks.notifyError.mockReset();
    mocks.fetchRum.mockResolvedValue({
      tracedResources: [],
      viewEvents: [],
      actionEvents: [],
      allViewEvents: [],
    });
    mocks.formatRum.mockReturnValue([]);
    setRoute("trace-a");
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.restoreAllMocks();
  });

  const failFirstPage = async (status: number) => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.getTraceDetails.mockRejectedValueOnce({ response: { status } });
    wrapper = mount(TraceDetails, {
      attachTo: "#app",
      props: { traceId: "trace-a" },
      global: { plugins: [i18n, router], provide: { store }, stubs: STUBS },
    });
    await vi.waitFor(() => expect(mocks.notifyError).toHaveBeenCalled(), { timeout: 10_000 });
    return consoleError;
  };

  it("does not log a 401, which the global handler turns into a logout", async () => {
    const consoleError = await failFirstPage(401);
    expect(consoleError).not.toHaveBeenCalledWith(
      "Error fetching trace details:",
      expect.anything(),
    );
  }, 30_000);

  it("still logs any other failure", async () => {
    const consoleError = await failFirstPage(500);
    expect(consoleError).toHaveBeenCalledWith("Error fetching trace details:", expect.anything());
  }, 30_000);
});
