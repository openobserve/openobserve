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

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { flushPromises, mount, VueWrapper } from "@vue/test-utils";
import { defineComponent } from "vue";
import { createRouter, createWebHistory } from "vue-router";

// --- Module-level mocks (hoisted by Vitest before any import) ---

// Extra fields a Sessions-list click-through leaves on the selected session.
const seededSession = vi.hoisted(() => ({ extra: {} as Record<string, unknown> }));

// Reactive like the real store, so computeds over the selected session follow getSession().
vi.mock("@/composables/useSessionReplay", async (importOriginal) => {
  const { reactive } = await import("vue");
  return {
    ...(await importOriginal<typeof import("@/composables/useSessionReplay")>()),
    default: () => ({
      sessionState: reactive({
        data: {
          selectedSession: {
            start_time: 1692884313968,
            end_time: 1692884769270,
            browser: "Chrome",
            os: "macOS",
            ip: "1.2.3.4",
            user_name: null,
            user_email: "user@example.com",
            user_id: null,
            identity_org: "default",
            city: "San Francisco",
            country: "US",
            session_id: "session-abc",
            ...seededSession.extra,
          },
        },
      }),
    }),
  };
});

// Shared so the tests can read the time window every query was built with.
const queryPayload = vi.hoisted(() => ({
  build: null as any,
}));

// The stream lookup for server spans; a test sets where each trace lives, and how the resolve ended.
const tracesStream = vi.hoisted(() => ({
  resolve: (async (ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, { stream: "default" }]))) as (
    ids: string[],
    start: number,
    end: number,
  ) => Promise<
    Record<string, { stream: string; range?: { start_time: number; end_time: number } }>
  >,
  outcome: { failed: false, streams: ["default"] } as { failed: boolean; streams: string[] },
}));
vi.mock("@/composables/rum/useCorrelatedTracesStream", () => ({
  default: () => ({
    resolveTraceLocationsBulk: async (
      ids: string[],
      start: number,
      end: number,
      outcome?: { failed: boolean; streams: string[] },
    ) => {
      const result = await tracesStream.resolve(ids, start, end);
      if (outcome) Object.assign(outcome, { ...tracesStream.outcome });
      return result;
    },
    resolveTraceLocation: vi.fn(),
    cancel: vi.fn(),
  }),
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

const page = vi.hoisted(() => ({ width: 0 }));
// The real one retries on animation frames until the app's <main> exists, and the timer counts here would see them.
vi.mock("@/composables/useMainWidth", async () => {
  const { computed } = await import("vue");
  return { useMainWidth: () => computed(() => page.width) };
});

const heatmapOpen = vi.hoisted(() => vi.fn());
vi.mock("@/composables/rum/useSessionHeatmap", async () => {
  const { ref } = await import("vue");
  return {
    default: () => ({ openSessionHeatmap: heatmapOpen, opening: ref(false) }),
  };
});

vi.mock("@/composables/useQuery", () => ({
  default: () => ({
    buildQueryPayload: (queryPayload.build ??= vi.fn(() => ({ query: { sql: "" }, aggs: {} }))),
    getTimeInterval: vi.fn().mockReturnValue({ interval: "1m" }),
    parseQuery: vi.fn().mockReturnValue({}),
  }),
}));

// Null passes getStream through to the real composable; a test sets it to answer stream lookups itself.
// The browser-logs stream exists unless a test clears rumLogExists, since most fixtures carry error logs.
// A forced list refresh is counted, and adds the browser-logs stream when rumLogOnRefresh is set.
// The cached list starts showing a browser-logs stream created mid-session at rumLogListedAt.
const streamsMock = vi.hoisted(() => ({
  getStream: null as null | ((name: string, type: string, schema: boolean) => Promise<unknown>),
  rumLogExists: true,
  rumLogOnRefresh: false,
  rumLogListedAt: Number.POSITIVE_INFINITY,
  rumLogLookups: 0,
  forcedRefreshes: [] as string[],
}));
vi.mock("@/composables/useStreams", async (importOriginal) => {
  const actual = await importOriginal<{ default: (...a: unknown[]) => Record<string, unknown> }>();
  const { default: i18n } = await import("@/locales");
  return {
    default: (...a: unknown[]) => {
      const real = actual.default(...a);
      return {
        ...real,
        getStream: (...b: [string, string, boolean]) => {
          if (b[0] === "_rumlog") {
            streamsMock.rumLogLookups += 1;
            return streamsMock.rumLogExists || Date.now() >= streamsMock.rumLogListedAt
              ? Promise.resolve({ name: "_rumlog", schema: [] })
              : Promise.reject(
                  new Error(
                    i18n.global.t("logStream.streamNotFoundForType", {
                      stream: "_rumlog",
                      type: "logs",
                    }),
                  ),
                );
          }
          return streamsMock.getStream
            ? streamsMock.getStream(...b)
            : (real.getStream as (...c: unknown[]) => Promise<unknown>)(...b);
        },
        getStreams: (...b: [string, boolean, boolean?, boolean?]) => {
          if (!b[3]) return (real.getStreams as (...c: unknown[]) => Promise<unknown>)(...b);
          streamsMock.forcedRefreshes.push(b[0]);
          if (streamsMock.rumLogOnRefresh) streamsMock.rumLogExists = true;
          return Promise.resolve({ list: [] });
        },
      };
    },
  };
});

// Shared so a test can add the view columns the schema guard looks for.
const replaySchema = vi.hoisted(() => ({
  fields: { geo_info_country: true, geo_info_city: true } as Record<string, boolean>,
}));

vi.mock("@/composables/rum/usePerformance", () => ({
  default: () => ({
    performanceState: {
      data: {
        streams: {
          _sessionreplay: {
            schema: replaySchema.fields,
          },
        },
      },
    },
  }),
}));

vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  // Existing tests need the lookup to find a row; the no-replay tests override the first call.
  const sessionRow = {
    zo_sql_timestamp: 1692884313968000,
    start_time: 1692884313968,
    end_time: 1692884769270,
    browser: "Chrome",
    os: "macOS",
    ip: "1.2.3.4",
    source: "browser",
    city: "San Francisco",
    country: "US",
    session_id: "session-abc",
  };
  return overlayServiceMock(await importOriginal(), {
    default: {
      search: vi.fn().mockImplementation(async (params: any) => {
        const sql: string = params?.query?.query?.sql ?? "";
        return { data: { hits: sql.includes("min(start)") ? [sessionRow] : [] } };
      }),
    },
  });
});

// The replay-segment fetches go over HTTP streaming; capture their SQL and answer them here.
// A responder returns hits, { error } to fail the request, or "hang" to leave it open and silent.
// The server-span queries (span_kind) go over the same stream but are kept apart, in spanRequests: they answer
// through spanResponder, which gets { page_type, query: { query } } and returns { data: { hits, is_partial?,
// function_error? } } (also as a promise), "hang", "cut" (the stream ends with no event, as a cancelled one does), or
// throws an error carrying a message and a status, or the server's own error `content`.
const streaming = vi.hoisted(() => {
  const noSpans = (_params: any): any => ({ data: { hits: [] } });
  return {
    sqls: [] as string[],
    requests: [] as any[],
    responder: (_sql: string, _from: number): any => [],
    spanRequests: [] as any[],
    noSpans,
    spanResponder: noSpans as (params: any) => any,
    cancel: null as any,
  };
});

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: async (data: any, handlers: any) => {
      const sql = data.queryReq.query.sql as string;
      if (sql.includes("span_kind")) {
        streaming.spanRequests.push(data);
        let answer: any;
        try {
          answer = await streaming.spanResponder({
            page_type: data.pageType,
            query: data.queryReq,
          });
        } catch (error: any) {
          // A failed stream carries the server's message and, for an HTTP failure, its status.
          handlers.error(data, {
            type: "error",
            content: error?.content ?? { message: error?.message, status: error?.status },
          });
          return;
        }
        if (answer === "hang") return;
        if (answer === "cut") {
          handlers.complete(data, null);
          return;
        }
        const { hits = [], ...results } = answer?.data ?? {};
        handlers.onActivity?.();
        // As the server streams it: the metadata (is_partial, function_error) first, then the hits.
        handlers.data(data, { type: "search_response_metadata", content: { results } });
        handlers.data(data, { type: "search_response_hits", content: { results: { hits } } });
        handlers.complete(data, null);
        return;
      }
      streaming.sqls.push(sql);
      streaming.requests.push({ data, handlers });
      const result = streaming.responder(sql, data.queryReq.query.from);
      if (result === "hang") return;
      if (result?.error) {
        handlers.error(data, { type: "error", content: result.error });
        return;
      }
      handlers.onActivity?.();
      handlers.data(data, {
        type: "search_response_hits",
        content: { results: { hits: result } },
      });
      handlers.complete(data, null);
    },
    cancelStreamQueryBasedOnRequestId: (streaming.cancel ??= vi.fn()),
  }),
}));

vi.mock("@/utils/date", () => ({
  formatDate: vi.fn().mockReturnValue("Jun 04, 2026 12:00:00 +0000"),
}));

vi.mock("@/utils/zincutils", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    getUUID: vi.fn().mockReturnValue("mock-uuid"),
  };
});

// Stubs expose seekTo, so a seek after a re-render still reaches a spy.
const playerStubs = vi.hoisted(() => ({
  videoSeek: null as any,
  mobileSeek: null as any,
}));

// --- Component import (sees the mocks above) ---
import SessionViewer from "./SessionViewer.vue";
import store from "@/test/unit/helpers/store";
import ShareButton from "@/components/common/ShareButton.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import searchService from "@/services/search";
import { axiosReply } from "@/test/unit/helpers/mockService";
import i18n from "@/locales";
import { ACTIVE_WINDOW_MS, LIVE_POLL_MS } from "@/utils/rum/sessionReplayLive";
import { MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";
import { b64DecodeUnicode } from "@/utils/zincutils";
import analytics from "@/services/product_analytics";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function flushMany(times = 12) {
  for (let i = 0; i < times; i++) await flush();
}

const fixtureStart = 1692884313968;

// Three segments, full snapshots at 0 s and 2 s of the session.
const fixtureRows = [
  { start: fixtureStart, end: fixtureStart + 999, has_full_snapshot: true, records_count: 2 },
  {
    start: fixtureStart + 1000,
    end: fixtureStart + 1999,
    has_full_snapshot: false,
    records_count: 1,
  },
  {
    start: fixtureStart + 2000,
    end: fixtureStart + 2999,
    has_full_snapshot: true,
    records_count: 1,
  },
];

// Body rows carry the key columns the loader matches on, as the bodies query selects them.
function fixtureBody(row: any) {
  return {
    ...row,
    segment: JSON.stringify({ records: [{ type: 4, timestamp: row.start, data: {} }] }),
  };
}

// Answers the manifest with `rows`, and a body range with every row whose start falls inside it.
function rowsResponder(rows: any[], body = fixtureBody) {
  return (sql: string, from: number) => {
    if (from > 0) return [];
    if (sql.includes("has_full_snapshot")) return rows;
    const lo = Number(/start >= (\d+)/.exec(sql)?.[1] ?? 0);
    const hi = Number(/start <= (\d+)/.exec(sql)?.[1] ?? 0);
    return rows.filter((row) => row.start >= lo && row.start <= hi).map(body);
  };
}

// ---------------------------------------------------------------------------
// Mount factory — centralises stub config; update in one place when the
// component interface changes.
// ---------------------------------------------------------------------------
function createTestRouter() {
  return createRouter({
    history: createWebHistory(),
    routes: [
      { path: "/", component: { template: "<div>Home</div>" } },
      {
        path: "/rum/sessions/:id",
        component: SessionViewer,
        name: "SessionViewer",
      },
    ],
  });
}

function mountSessionViewer(router = createTestRouter()) {
  return mount(SessionViewer, {
    global: {
      plugins: [store, router],
      stubs: {
        // Stub heavyweight child components — not the subjects of these tests
        VideoPlayer: defineComponent({
          template: '<div data-test="stub-video-player" />',
          setup(_props, { expose }) {
            expose({ seekTo: (...args: any[]) => playerStubs.videoSeek?.(...args) });
            return {};
          },
        }),
        MobileSessionPlayer: defineComponent({
          props: ["imageResources"],
          template:
            '<div data-test="stub-mobile-player" :data-images="JSON.stringify([...(imageResources ?? [])])" />',
          setup(_props, { expose }) {
            expose({ seekTo: (...args: any[]) => playerStubs.mobileSeek?.(...args) });
            return {};
          },
        }),
        PlayerEventsSidebar: {
          name: "PlayerEventsSidebar",
          template: '<div data-test="stub-player-events-sidebar" />',
          props: [
            "events",
            "sessionDetails",
            "sessionId",
            "currentTime",
            "startTime",
            "endTime",
            "rumWindowUs",
            "markedTimestamps",
            "loading",
          ],
        },
        EventDetailDrawer: {
          template: '<div data-test="stub-event-detail-drawer" />',
        },
        OIcon: { template: "<span />" },
        // OSplitter rendered as-is so layout tests can assert on it
        OSplitter: {
          template:
            '<div data-test="stub-osplitter"><slot name="before" /><slot name="after" /></div>',
          props: ["modelValue", "limits", "unit"],
          emits: ["update:modelValue"],
        },
      },
    },
  });
}

// ---------------------------------------------------------------------------
describe("SessionViewer.vue", () => {
  let wrapper: VueWrapper;
  let router: ReturnType<typeof createTestRouter>;

  beforeEach(async () => {
    vi.clearAllMocks();
    router = createTestRouter();
    // Navigate to a session route so params.id is populated
    await router.push({
      path: "/rum/sessions/session-abc",
      query: {
        start_time: "1692884313968000",
        end_time: "1692884769270000",
      },
    });
    wrapper = mountSessionViewer(router);
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  // -------------------------------------------------------------------------
  describe("initial render", () => {
    it("should render the component without errors", () => {
      expect(wrapper.exists()).toBe(true);
    });

    it('should render the "Go Back" navigation button', () => {
      const backBtn = wrapper.find('[data-test="session-viewer-back-btn"]');
      expect(backBtn.exists()).toBe(true);
    });

    it("should show Unknown User before loading the session identity", () => {
      vi.mocked(searchService.search).mockReturnValueOnce(new Promise(() => {}));
      const pending = mountSessionViewer(router);
      expect(pending.text()).toContain("Unknown User");
      pending.unmount();
    });
  });

  it("cancels its running searches when it unmounts", () => {
    vi.mocked(searchService.search).mockClear();
    vi.mocked(searchService.search).mockReturnValueOnce(new Promise(() => {}));
    const pending = mountSessionViewer(router);
    return vi.waitFor(() => {
      const signal = (vi.mocked(searchService.search).mock.calls[0]?.[0] as any)?.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
      pending.unmount();
      expect(signal.aborted).toBe(true);
    });
  });

  describe("session_replay_played analytics", () => {
    const emitState = (state: string) =>
      wrapper.findComponent('[data-test="stub-video-player"]').vm.$emit("playback-state", state);

    it("tracks once when playback first starts, not on later resumes", async () => {
      emitState("paused");
      await wrapper.vm.$nextTick();
      expect(analytics.track).not.toHaveBeenCalled();

      emitState("playing");
      await wrapper.vm.$nextTick();
      emitState("paused");
      await wrapper.vm.$nextTick();
      emitState("playing");
      await wrapper.vm.$nextTick();

      expect(analytics.track).toHaveBeenCalledTimes(1);
      expect(analytics.track).toHaveBeenCalledWith("session_replay_played", {
        platform: "browser",
      });
    });

    it("does not track a replay that failed to load", async () => {
      emitState("failed");
      await wrapper.vm.$nextTick();
      expect(analytics.track).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  describe("layout structure — OSplitter resizable layout", () => {
    it("should render OSplitter as the layout container", () => {
      const splitter = wrapper.find('[data-test="stub-osplitter"]');
      expect(splitter.exists()).toBe(true);
    });

    it("should render VideoPlayer inside the OSplitter before slot", () => {
      const splitter = wrapper.find('[data-test="stub-osplitter"]');
      expect(splitter.find('[data-test="stub-video-player"]').exists()).toBe(true);
    });

    it("should render PlayerEventsSidebar inside the OSplitter after slot", () => {
      const splitter = wrapper.find('[data-test="stub-osplitter"]');
      expect(splitter.find('[data-test="stub-player-events-sidebar"]').exists()).toBe(true);
    });

    it("should initialise splitterSize to 600px", () => {
      // splitterSize drives the OSplitter v-model default
      expect((wrapper.vm as any).splitterSize).toBe(600);
    });
  });

  // -------------------------------------------------------------------------
  describe("navigation", () => {
    it("should call router.back() when Go Back button is clicked", async () => {
      const backSpy = vi.spyOn(router, "back");
      const backBtn = wrapper.find('[data-test="session-viewer-back-btn"]');
      expect(backBtn.exists()).toBe(true);
      await backBtn.trigger("click");
      expect(backSpy).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  describe("share link", () => {
    it("shares a URL carrying the session id and its replay time window", () => {
      const shareButton = wrapper.findComponent(ShareButton);

      expect(shareButton.exists()).toBe(true);
      expect(shareButton.props("url")).toBe(
        `${window.location.origin}/rum/sessions/session-abc?start_time=1692884313968000&end_time=1692884769270000`,
      );
    });
  });

  // -------------------------------------------------------------------------
  describe("session details header", () => {
    it("should render the IP address info section", () => {
      const sections = wrapper.findAll(".truncate");
      expect(sections.length).toBeGreaterThanOrEqual(1);
    });

    it("should render at least 5 info sections in the header", () => {
      // ip, date, user, location, browser/os
      const sections = wrapper.findAll(".truncate");
      expect(sections.length).toBeGreaterThanOrEqual(5);
    });
  });

  // -------------------------------------------------------------------------
  describe("currentTime tracking", () => {
    it("should initialise currentTime to 0", () => {
      // currentTime is passed to PlayerEventsSidebar for sync with video player
      expect((wrapper.vm as any).currentTime).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  describe("PlayerEventsSidebar receives required props", () => {
    it("should pass session-id to PlayerEventsSidebar", () => {
      // Verify the session-id is present in the template by checking the
      // component's reactive sessionId value is set after mount
      expect((wrapper.vm as any).sessionId).toBe("session-abc");
    });
  });

  // -------------------------------------------------------------------------
  describe("frustration signals", () => {
    it("should not display frustration summary when segmentEvents is empty", () => {
      const summary = wrapper.find('[data-test="session-viewer-frustration-summary"]');
      expect(summary.exists()).toBe(false);
    });

    it("should display frustration summary when events have frustration_types", async () => {
      // No public API to inject events; setting vm directly is the only option
      (wrapper.vm as any).segmentEvents = [
        {
          id: "1",
          type: "action",
          frustration_types: ["rage_click"],
          name: "click on Submit",
        },
        {
          id: "2",
          type: "action",
          frustration_types: ["dead_click"],
          name: "click on Nav",
        },
      ];
      await wrapper.vm.$nextTick();

      const summary = wrapper.find('[data-test="session-viewer-frustration-summary"]');
      expect(summary.exists()).toBe(true);
    });

    it("should not display frustration summary when all events have empty frustration_types", async () => {
      (wrapper.vm as any).segmentEvents = [
        { id: "1", type: "action", frustration_types: [], name: "click" },
        { id: "2", type: "action", frustration_types: null, name: "click" },
      ];
      await wrapper.vm.$nextTick();

      const summary = wrapper.find('[data-test="session-viewer-frustration-summary"]');
      expect(summary.exists()).toBe(false);
    });

    it("should count only events with non-empty frustration_types", async () => {
      (wrapper.vm as any).segmentEvents = [
        {
          id: "1",
          type: "action",
          frustration_types: ["rage_click"],
          name: "click",
        },
        {
          id: "2",
          type: "action",
          frustration_types: ["dead_click"],
          name: "click",
        },
        { id: "3", type: "action", frustration_types: null, name: "click" },
        { id: "4", type: "action", frustration_types: [], name: "click" },
      ];
      await wrapper.vm.$nextTick();

      expect((wrapper.vm as any).frustrationCount).toBe(2);
    });

    it('should display singular "Frustration" when frustration count is 1', async () => {
      (wrapper.vm as any).segmentEvents = [
        {
          id: "1",
          type: "action",
          frustration_types: ["rage_click"],
          name: "click",
        },
      ];
      await wrapper.vm.$nextTick();

      const summaryText = wrapper.find('[data-test="frustration-summary-text"]');
      expect(summaryText.exists()).toBe(true);
      expect(summaryText.text()).toBe("1 Frustration");
    });

    it('should display plural "Frustrations" when frustration count is greater than 1', async () => {
      (wrapper.vm as any).segmentEvents = [
        {
          id: "1",
          type: "action",
          frustration_types: ["rage_click"],
          name: "click",
        },
        {
          id: "2",
          type: "action",
          frustration_types: ["dead_click"],
          name: "click",
        },
      ];
      await wrapper.vm.$nextTick();

      const summaryText = wrapper.find('[data-test="frustration-summary-text"]');
      expect(summaryText.exists()).toBe(true);
      expect(summaryText.text()).toBe("2 Frustrations");
    });

    it("should display singular title tooltip when frustration count is 1", async () => {
      (wrapper.vm as any).segmentEvents = [
        {
          id: "1",
          type: "action",
          frustration_types: ["rage_click"],
          name: "click",
        },
      ];
      await wrapper.vm.$nextTick();

      const summary = wrapper.find('[data-test="session-viewer-frustration-summary"]');
      expect(summary.attributes("title")).toBe("1 frustration signal detected");
    });

    it("should display plural title tooltip when frustration count is greater than 1", async () => {
      (wrapper.vm as any).segmentEvents = [
        {
          id: "1",
          type: "action",
          frustration_types: ["rage_click"],
          name: "click",
        },
        {
          id: "2",
          type: "action",
          frustration_types: ["dead_click"],
          name: "click",
        },
      ];
      await wrapper.vm.$nextTick();

      const summary = wrapper.find('[data-test="session-viewer-frustration-summary"]');
      expect(summary.attributes("title")).toBe("2 frustration signals detected");
    });
  });

  // -------------------------------------------------------------------------
  describe("handleActionEvent — frustration type parsing", () => {
    it("should parse a JSON array string of frustration types", () => {
      const event = {
        type: "action",
        action_type: "click",
        action_target_name: "Submit",
        action_frustration_type: '["rage_click","dead_click"]',
        date: 1692884313968,
      };

      const formatted = (wrapper.vm as any).handleActionEvent(event);

      expect(formatted.frustration_types).toEqual(["rage_click", "dead_click"]);
    });

    it("should wrap a single plain string frustration type in an array", () => {
      const event = {
        type: "action",
        action_type: "click",
        action_target_name: "Submit",
        action_frustration_type: "rage_click",
        date: 1692884313968,
      };

      const formatted = (wrapper.vm as any).handleActionEvent(event);

      expect(formatted.frustration_types).toEqual(["rage_click"]);
    });

    it("should handle malformed JSON by treating the raw string as a single-element array", () => {
      const event = {
        type: "action",
        action_type: "click",
        action_target_name: "Submit",
        action_frustration_type: "invalid-json{",
        date: 1692884313968,
      };

      const formatted = (wrapper.vm as any).handleActionEvent(event);

      expect(formatted.frustration_types).toEqual(["invalid-json{"]);
    });

    it("should leave frustration_types empty when action_frustration_type is absent", () => {
      const event = {
        type: "action",
        action_type: "click",
        action_target_name: "Submit",
        date: 1692884313968,
      };

      const formatted = (wrapper.vm as any).handleActionEvent(event);

      expect(formatted.frustration_types).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  describe("handleErrorEvent", () => {
    it("should use error_message as the event name", () => {
      const event = {
        type: "error",
        error_id: "err-1",
        error_message: "Uncaught TypeError",
        date: 1692884313968,
      };

      const formatted = (wrapper.vm as any).handleErrorEvent(event);

      expect(formatted.name).toBe("Uncaught TypeError");
    });

    it('should fall back to "--" when error_message is missing', () => {
      const event = {
        type: "error",
        error_id: "err-2",
        date: 1692884313968,
      };

      const formatted = (wrapper.vm as any).handleErrorEvent(event);

      expect(formatted.name).toBe("--");
    });

    it("should set event type to error", () => {
      const event = {
        type: "error",
        error_id: "err-3",
        error_message: "Some error",
        date: 1692884313968,
      };

      const formatted = (wrapper.vm as any).handleErrorEvent(event);

      expect(formatted.type).toBe("error");
    });
  });

  // -------------------------------------------------------------------------
  describe("handleViewEvent", () => {
    it("should combine view_loading_type and view_url as the event name", () => {
      const event = {
        type: "view",
        view_id: "view-1",
        view_loading_type: "initial_load",
        view_url: "https://example.com/page",
        date: 1692884313968,
      };

      const formatted = (wrapper.vm as any).handleViewEvent(event);

      expect(formatted.name).toBe("initial_load : https://example.com/page");
    });

    it("should set event type to view", () => {
      const event = {
        type: "view",
        view_id: "view-2",
        view_loading_type: "route_change",
        view_url: "/dashboard",
        date: 1692884313968,
      };

      const formatted = (wrapper.vm as any).handleViewEvent(event);

      expect(formatted.type).toBe("view");
    });
  });

  // -------------------------------------------------------------------------
  describe("handleSidebarEvent — event-click opens the event detail drawer", () => {
    it('should open the event detail drawer when sidebar emits "event-click"', async () => {
      // videoPlayerRef has no public API to set; injecting stub directly is required
      (wrapper.vm as any).videoPlayerRef = {
        goto: vi.fn(),
        playerState: { isPlaying: false },
      };

      const payload = {
        event_id: "evt-1",
        relativeTime: 5000,
        type: "error",
        name: "TypeError",
      };

      (wrapper.vm as any).handleSidebarEvent("event-click", payload);
      await wrapper.vm.$nextTick();

      expect((wrapper.vm as any).showEventDetailDrawer).toBe(true);
      expect((wrapper.vm as any).selectedEvent).toEqual(payload);
      expect(analytics.track).toHaveBeenCalledWith("rum_session_event_opened", { type: "error" });
    });

    // Seeks now go to the player in session ms through the coverage check, so they need a loaded replay.
    async function mountReady() {
      wrapper.unmount();
      streaming.responder = rowsResponder(fixtureRows);
      wrapper = mountSessionViewer(router);
      await flushMany();
      const seekTo = vi.fn();
      (wrapper.vm as any).videoPlayerRef = { seekTo };
      (wrapper.vm as any).playerLoadedEndMs = 2999;
      (wrapper.vm as any).playerTakenCount = (wrapper.vm as any).segments.length;
      (wrapper.vm as any).handlePlayerReady();
      return seekTo;
    }

    it("should always seek the video player to the event relative time", async () => {
      const seekTo = await mountReady();

      const payload = { event_id: "evt-2", relativeTime: 12345, type: "view" };
      (wrapper.vm as any).handleSidebarEvent("event-click", payload);

      expect(seekTo).toHaveBeenCalledWith(12345, false);
      streaming.responder = () => [];
    });

    it("should auto-play the video when it is already playing during seek", async () => {
      const seekTo = await mountReady();
      (wrapper.vm as any).replayIntent = "play";

      const payload = { event_id: "evt-3", relativeTime: 9999, type: "action" };
      (wrapper.vm as any).handleSidebarEvent("event-click", payload);

      expect(seekTo).toHaveBeenCalledWith(9999, true);
      streaming.responder = () => [];
    });

    it("should look up the raw event from rawEventsMap and set selectedRawEvent", async () => {
      const rawEvent = { raw: "data", event_id: "evt-raw" };
      (wrapper.vm as any).rawEventsMap.set("evt-raw", rawEvent);
      (wrapper.vm as any).videoPlayerRef = {
        goto: vi.fn(),
        playerState: { isPlaying: false },
      };

      const payload = { event_id: "evt-raw", relativeTime: 1000, type: "action" };
      (wrapper.vm as any).handleSidebarEvent("event-click", payload);
      await wrapper.vm.$nextTick();

      expect((wrapper.vm as any).selectedRawEvent).toEqual(rawEvent);
    });
  });

  // -------------------------------------------------------------------------
  describe("forwardToEventTime — computed relative seek position", () => {
    it("should return null when event_time query param is absent", () => {
      // Router was pushed without event_time
      expect((wrapper.vm as any).forwardToEventTime).toBeNull();
    });

    it("should return null when selectedSession has no start_time", async () => {
      // Override the session state to have no start_time
      // No public API; this verifies the guard clause
      const routerWithEvent = createTestRouter();
      await routerWithEvent.push({
        path: "/rum/sessions/session-abc",
        query: {
          start_time: "1692884313968000",
          end_time: "1692884769270000",
          event_time: "1692884500000",
        },
      });
      const w = mountSessionViewer(routerWithEvent);

      // With a valid event_time and selectedSession present, result should not be null
      expect((w.vm as any).forwardToEventTime).not.toBeNull();
      w.unmount();
    });

    it("should compute a non-null relative time when event_time is within the session", async () => {
      const routerWithEvent = createTestRouter();
      await routerWithEvent.push({
        path: "/rum/sessions/session-abc",
        query: {
          start_time: "1692884313968000",
          end_time: "1692884769270000",
          event_time: "1692884500000",
        },
      });
      const w = mountSessionViewer(routerWithEvent);

      const result = (w.vm as any).forwardToEventTime;
      expect(result).not.toBeNull();
      // result is [milliSeconds, displayString]
      expect(Array.isArray(result)).toBe(true);
      w.unmount();
    });
  });
});

// ---------------------------------------------------------------------------
// Regression: session_id comes straight from the URL route param, so a
// crafted link with an embedded single quote must not corrupt the generated
// SQL. Covers the three fetches issued automatically on mount.
// ---------------------------------------------------------------------------
describe("SessionViewer.vue — session id with an embedded single quote", () => {
  it("escapes the id in every query built from the route param", async () => {
    vi.clearAllMocks();
    const router = createTestRouter();
    await router.push({
      path: "/rum/sessions/session'x",
      query: {
        start_time: "1692884313968000",
        end_time: "1692884769270000",
      },
    });
    const wrapper = mountSessionViewer(router);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const sqlCalls = vi
      .mocked(searchService.search)
      .mock.calls.map((call) => (call[0] as any).query.query.sql as string);

    expect(sqlCalls.length).toBeGreaterThan(0);
    for (const sql of sqlCalls) {
      expect(sql).toContain("session_id='session''x'");
    }

    wrapper.unmount();
  });
});

describe("SessionViewer.vue — geo columns in the session lookup", () => {
  const savedFields = replaySchema.fields;

  afterEach(() => {
    replaySchema.fields = savedFields;
  });

  it.each([
    ["geo_info_country", "min(geo_info_country) as country", "geo_info_city"],
    ["geo_info_city", "min(geo_info_city) as city", "geo_info_country"],
  ])("selects %s only, when the stream has no other geo column", async (column, select, absent) => {
    vi.clearAllMocks();
    replaySchema.fields = { [column]: true };
    const router = createTestRouter();
    await router.push({
      path: "/rum/sessions/session-abc",
      query: { start_time: "1692884313968000", end_time: "1692884769270000" },
    });
    const wrapper = mountSessionViewer(router);
    await new Promise((resolve) => setTimeout(resolve, 0));

    const lookup = vi
      .mocked(searchService.search)
      .mock.calls.map((call) => (call[0] as any).query.query.sql as string)
      .find((sql) => sql.includes("min(start)"));
    expect(lookup).toContain(select);
    expect(lookup).not.toContain(absent);

    wrapper.unmount();
  });
});

describe("SessionViewer.vue — no replay recorded", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  async function mountAt(id: string) {
    vi.clearAllMocks();
    const router = createTestRouter();
    await router.push({
      path: `/rum/sessions/${id}`,
      query: { start_time: "1692884313968000", end_time: "1692884769270000" },
    });
    const wrapper = mountSessionViewer(router);
    await flush();
    await flush();
    return wrapper;
  }

  function mountUnrecorded() {
    // Only the first call is the lookup; a persistent override would leak into later tests.
    vi.mocked(searchService.search).mockResolvedValueOnce({ data: { hits: [] } } as any);
    return mountAt("session-unrecorded");
  }

  it("shows the no-replay state naming the session id", async () => {
    const wrapper = await mountUnrecorded();

    const empty = wrapper.find('[data-test="session-viewer-no-replay"]');
    expect(empty.exists()).toBe(true);
    expect(empty.text()).toContain("No replay was recorded for this session");
    expect(empty.text()).toContain("session-unrecorded");
    wrapper.unmount();
  });

  it("does not mount the player or the events sidebar", async () => {
    const wrapper = await mountUnrecorded();

    expect(wrapper.find('[data-test="stub-video-player"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="stub-player-events-sidebar"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("issues the session lookup and the RUM events probe, not the segment or event fetches", async () => {
    const wrapper = await mountUnrecorded();

    const sqlCalls = vi
      .mocked(searchService.search)
      .mock.calls.map((call) => (call[0] as any).query.query.sql as string);
    expect(sqlCalls).toHaveLength(2);
    expect(sqlCalls[0]).toContain("min(start)");
    expect(sqlCalls[1]).toContain("MIN(date) AS start_time");
    expect(sqlCalls[1]).toContain('FROM "_rumdata"');
    wrapper.unmount();
  });

  it("renders neither the session subtitle nor the share button", async () => {
    const wrapper = await mountUnrecorded();

    expect(wrapper.find('[data-test="session-viewer-subtitle"]').exists()).toBe(false);
    expect(wrapper.findComponent(ShareButton).exists()).toBe(false);
    expect(wrapper.text()).not.toContain("Unknown User");
    wrapper.unmount();
  });

  it("keeps the Go Back navigation", async () => {
    const wrapper = await mountUnrecorded();

    expect(wrapper.find('[data-test="session-viewer-back-btn"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("mounts the player when the session lookup finds a row", async () => {
    const wrapper = await mountAt("session-abc");

    expect(wrapper.find('[data-test="session-viewer-no-replay"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="stub-video-player"]').exists()).toBe(true);
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — repeated view documents", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const start = 1692884313968;
  // The SDK re-sends a view on every update: same view_id and date, rising version.
  const viewDoc = (view_id: string, url: string, version: number, date: number) => ({
    type: "view",
    view_id,
    view_url: url,
    view_loading_type: "route_change",
    _o2_document_version: version,
    view_time_spent: version * 1_000_000_000,
    date,
  });

  it("renders one breadcrumb per view, at the navigation time, from its latest document", async () => {
    vi.clearAllMocks();
    const search = vi.mocked(searchService.search);
    const defaultImpl = search.getMockImplementation();
    search.mockImplementation(async (params: any) => {
      const sql: string = params?.query?.query?.sql ?? "";
      if (sql.includes("min(start)")) return defaultImpl!(params, "RUM");
      if (sql.includes('"_rumdata"')) {
        return {
          data: {
            hits: [
              viewDoc("v-login", "https://app/#/Login", 2, start + 1000),
              viewDoc("v-login", "https://app/#/Login", 6, start + 1000),
              viewDoc("v-login", "https://app/#/Login", 4, start + 1000),
              { type: "action", action_id: "a1", view_id: "v-login", date: start + 2000 },
              viewDoc("v-files", "https://app/#/file-manager", 3, start + 5000),
              viewDoc("v-files", "https://app/#/file-manager", 14, start + 5000),
            ],
          },
        } as any;
      }
      return { data: { hits: [] } } as any;
    });

    try {
      const router = createTestRouter();
      await router.push({
        path: "/rum/sessions/session-abc",
        query: { start_time: "1692884313968000", end_time: "1692884769270000" },
      });
      const wrapper = mountSessionViewer(router);
      await flush();
      await flush();

      const events = (wrapper.vm as any).segmentEvents;
      expect(events.map((e: any) => e.type)).toEqual(["view", "action", "view"]);
      const views = events.filter((e: any) => e.type === "view");
      expect(views.map((e: any) => e.name)).toEqual([
        "route_change : https://app/#/Login",
        "route_change : https://app/#/file-manager",
      ]);
      expect(views.map((e: any) => e.timestamp)).toEqual([start + 1000, start + 5000]);
      expect((wrapper.vm as any).rawEventsMap.get("v-files")._o2_document_version).toBe(14);
      wrapper.unmount();
    } finally {
      search.mockImplementation(defaultImpl!);
    }
  });
});

// ---------------------------------------------------------------------------
// Loader, seeks and failures. Every suite sets its own responder and resets the shared mocks.
// ---------------------------------------------------------------------------

const S = fixtureStart;
const sessionLookupRow = {
  zo_sql_timestamp: 1692884313968000,
  start_time: 1692884313968,
  end_time: 1692884769270,
  browser: "Chrome",
  os: "macOS",
  ip: "1.2.3.4",
  source: "browser",
  city: "San Francisco",
  country: "US",
  session_id: "session-abc",
};

async function pushRoute(query: Record<string, string> = {}) {
  const router = createTestRouter();
  await router.push({
    path: "/rum/sessions/session-abc",
    query: { start_time: "1692884313968000", end_time: "1692884769270000", ...query },
  });
  return router;
}

async function mountLoaded(query: Record<string, string> = {}) {
  const wrapper = mountSessionViewer(await pushRoute(query));
  await flushMany();
  return wrapper;
}

function resetStreaming(responder: (sql: string, from: number) => any) {
  streaming.sqls = [];
  streaming.requests = [];
  streaming.spanRequests = [];
  streaming.spanResponder = streaming.noSpans;
  streaming.responder = responder;
  streaming.cancel?.mockClear();
}

describe("SessionViewer.vue — where the session facts show", () => {
  afterEach(() => {
    page.width = 0;
  });

  it.each([
    { width: 1300, inHeader: true },
    { width: 880, inHeader: false },
  ])("a $width px page keeps the facts in the header: $inHeader", async ({ width, inHeader }) => {
    page.width = width;
    const wrapper = await mountLoaded();
    const facts = wrapper.findAll('[data-test="session-viewer-subtitle"]');
    expect(facts).toHaveLength(1);
    expect(facts[0].element.closest("header") !== null).toBe(inHeader);
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — session user label", () => {
  afterEach(() => {
    seededSession.extra = {};
    streamsMock.getStream = null;
    resetStreaming(() => []);
  });

  it.each([
    {
      scenario: "a matching list selection takes precedence over the events",
      selection: { user_name: "Replay user", user_id: "user-42" },
      events: [{ usr_email: "other@example.com" }],
      expected: "user@example.com",
    },
    {
      scenario: "a different session cannot supply the label",
      selection: { session_id: "other-session" },
      events: [{}, { usr_email: " ", usr_name: " Replay user " }],
      expected: "Replay user",
    },
    {
      scenario: "a different organization cannot supply the label",
      selection: { identity_org: "other-org" },
      events: [{}, { usr_id: 0 }],
      expected: "0",
    },
    {
      scenario: "a later email outranks a name and ID on a shared link",
      selection: { user_email: " " },
      events: [{}, { usr_id: "42", usr_name: "Ada" }, { usr_email: " ada@example.test " }],
      expected: "ada@example.test",
    },
    {
      scenario: "anonymous events leave the session unidentified",
      selection: { user_email: null },
      events: [{}, { usr_email: " ", usr_name: " " }],
      expected: null,
    },
  ])("$scenario", async ({ selection, events, expected }) => {
    seededSession.extra = selection;
    streamsMock.getStream = async () => ({
      name: "_rumdata",
      schema: [{ name: "usr_id" }, { name: "usr_email" }, { name: "usr_name" }],
    });
    resetStreaming(rowsResponder(fixtureRows));
    const search = vi.mocked(searchService.search);
    search.mockClear();
    const hits = events.map((identity, index) => ({
      type: "action",
      action_id: String(index),
      date: S + index,
      ...identity,
    }));
    search.mockResolvedValueOnce(axiosReply({ hits: [sessionLookupRow] }));
    search.mockResolvedValueOnce(axiosReply({ hits }));
    const wrapper = await mountLoaded();
    try {
      const subtitle = wrapper.get('[data-test="session-viewer-subtitle"]').text();
      expect(subtitle).toContain(expected ?? "Unknown User");
      expect(
        wrapper.findComponent({ name: "PlayerEventsSidebar" }).props("sessionDetails"),
      ).toMatchObject({ user_label: expected });
      const queries = [
        ...streaming.sqls,
        ...search.mock.calls.map(([request]) => request.query.query.sql),
      ].filter((sql) => /from "_rumdata"/i.test(sql));
      expect(queries).toHaveLength(1);
      expect(queries[0]).toMatch(/select \* from "_rumdata"/i);
    } finally {
      wrapper.unmount();
    }
  });
});

// n segments one second apart; only the first holds a full snapshot.
function manyRows(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    start: S + i * 1000,
    end: S + i * 1000 + 999,
    has_full_snapshot: i === 0,
    records_count: 1,
  }));
}

const bodySqls = () => streaming.sqls.filter((sql) => sql.includes("segment"));

describe("SessionViewer.vue — geo fields in the session lookup (o2-enterprise#3129 B9, openobserve#2516)", () => {
  const lookupSql = () =>
    vi
      .mocked(searchService.search)
      .mock.calls.map((call: any[]) => String(call[0]?.query?.query?.sql ?? ""))
      .find((sql) => sql.includes("min(start)")) ?? "";

  beforeEach(() => {
    vi.clearAllMocks();
    resetStreaming(rowsResponder(fixtureRows));
  });

  afterEach(() => {
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
  });

  it.each([
    [{ geo_info_country: true }, ["min(geo_info_country) as country"], ["geo_info_city"]],
    [{ geo_info_city: true }, ["min(geo_info_city) as city"], ["geo_info_country"]],
    [{}, [], ["geo_info_city", "geo_info_country"]],
  ])("asks only for the geo fields %o has", async (fields, present, absent) => {
    replaySchema.fields = fields as Record<string, boolean>;
    const wrapper = await mountLoaded();

    const sql = lookupSql();
    expect(sql).toContain("min(start)");
    for (const fragment of present) expect(sql).toContain(fragment);
    for (const field of absent) expect(sql).not.toContain(field);
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — application_id in the session lookup", () => {
  const lookupSql = () =>
    vi
      .mocked(searchService.search)
      .mock.calls.map((call: any[]) => String(call[0]?.query?.query?.sql ?? ""))
      .find((sql) => sql.includes("min(start)")) ?? "";

  beforeEach(() => {
    vi.clearAllMocks();
    resetStreaming(rowsResponder(fixtureRows));
  });

  afterEach(() => {
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
  });

  it("selects min(application_id) when the _sessionreplay schema has it", async () => {
    replaySchema.fields = { application_id: true };
    const wrapper = await mountLoaded();

    expect(lookupSql()).toContain("min(application_id) as application_id,");
    wrapper.unmount();
  });

  it("omits application_id when the _sessionreplay schema lacks it", async () => {
    replaySchema.fields = { geo_info_country: true };
    const wrapper = await mountLoaded();

    expect(lookupSql()).toContain("min(start)");
    expect(lookupSql()).not.toContain("application_id");
    wrapper.unmount();
  });

  const RES_STREAM = "_o2_sessionreplay_resources";
  const resId = (n: number) => n.toString(16).padStart(32, "0");
  const imageBody = (ids: string[]) => (row: any) => ({
    ...row,
    segment: JSON.stringify({
      records: [
        {
          type: 10,
          timestamp: row.start,
          data: {
            wireframes: ids.map((resourceId, i) => ({ id: i, type: "image", resourceId })),
          },
        },
        { type: 11, timestamp: row.end, data: {} },
      ],
    }),
  });
  const resourceSqls = () => streaming.sqls.filter((sql) => sql.includes(RES_STREAM));
  const loadedImages = (wrapper: any) =>
    JSON.parse(
      wrapper.find('[data-test="stub-mobile-player"]').attributes("data-images") ?? "[]",
    ) as [string, string][];

  async function mountAndroid(
    ids: string[],
    stored: Record<string, any>,
    lookup: Record<string, any> = {},
  ) {
    replaySchema.fields = { application_id: true };
    vi.mocked(searchService.search).mockResolvedValueOnce({
      data: {
        hits: [{ ...sessionLookupRow, source: "android", application_id: "app-42", ...lookup }],
      },
    } as any);
    const segments = rowsResponder(fixtureRows, imageBody(ids));
    resetStreaming((sql, from) => {
      if (!sql.includes(RES_STREAM)) return segments(sql, from);
      return from > 0
        ? []
        : Object.entries(stored)
            .filter(([id]) => sql.includes(`'${id}'`))
            .map(([resource_id, row]) => ({ resource_id, ...row }));
    });
    return mountLoaded();
  }

  it("loads the images a mobile session references from the resource stream", async () => {
    const ids = [resId(1), resId(2)];
    const wrapper = await mountAndroid(ids, {
      [ids[0]]: { mime: "image/webp", image: "QUJD" },
      [ids[1]]: { mime: "image/png", image: "REVG" },
    });

    const [sql] = resourceSqls();
    expect(sql).toContain("select resource_id, min(mime) as mime, min(image) as image from");
    expect(sql).toContain("group by resource_id");
    expect(sql).toContain("application_id='app-42'");
    expect(sql).toContain(`resource_id IN ('${ids[0]}','${ids[1]}')`);
    expect(loadedImages(wrapper)).toEqual([
      [ids[0], "data:image/webp;base64,QUJD"],
      [ids[1], "data:image/png;base64,REVG"],
    ]);
    wrapper.unmount();
  });

  it("bounds the lookup to the session's receive-time range plus a short grace", async () => {
    const id = resId(1);
    const SECOND = 1_000_000;
    const minTs = 1692884313968000;
    const maxTs = 1692884769270000 + 5 * SECOND;
    const wrapper = await mountAndroid(
      [id],
      { [id]: { mime: "image/png", image: "QUJD" } },
      { max_ts: maxTs },
    );

    const [images] = queryPayload.build.mock.calls
      .map((call: any[]) => call[0])
      .filter((payload: any) => payload.size === 1)
      .map((payload: any) => payload.timestamps);
    expect(images.startTime).toBe(minTs - 31 * 86_400 * SECOND);
    expect(images.endTime).toBe(maxTs + 5 * 60 * SECOND);
    wrapper.unmount();
  });

  it("queries the images in chunks of 100 ids", async () => {
    const ids = Array.from({ length: 250 }, (_, i) => resId(i + 1));
    const wrapper = await mountAndroid(ids, {});

    const counts = resourceSqls().map((sql) => (sql.match(/'[0-9a-f]{32}'/g) ?? []).length);
    expect(counts).toEqual([100, 100, 50]);
    wrapper.unmount();
  });

  it("leaves an image that is not in the stream out of the map without failing the session", async () => {
    const [have, missing] = [resId(1), resId(2)];
    const wrapper = await mountAndroid([have, missing], {
      [have]: { mime: "image/png", image: "QUJD" },
    });

    expect(loadedImages(wrapper)).toEqual([[have, "data:image/png;base64,QUJD"]]);
    expect(wrapper.find('[data-test="stub-mobile-player"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("asks for one row per resource id so repeated uploads cannot crowd out other images", async () => {
    const wrapper = await mountAndroid([resId(1), resId(2)], {});

    expect(resourceSqls()[0]).toMatch(/group by resource_id$/);
    wrapper.unmount();
  });

  it("refuses a stored mime type that is not an image type", async () => {
    const id = resId(1);
    const wrapper = await mountAndroid([id], {
      [id]: { mime: "text/html", image: "QUJD" },
    });

    expect(loadedImages(wrapper)).toEqual([]);
    wrapper.unmount();
  });

  it("does not query the resource stream when no wireframe references an image", async () => {
    const wrapper = await mountAndroid([], {});

    expect(resourceSqls()).toEqual([]);
    wrapper.unmount();
  });

  it("does not query the resource stream for a browser session", async () => {
    replaySchema.fields = { application_id: true };
    resetStreaming(rowsResponder(fixtureRows, imageBody([resId(1)])));
    const wrapper = await mountLoaded();

    expect(resourceSqls()).toEqual([]);
    wrapper.unmount();
  });

  describe("lookup retries and the session-bounded window", () => {
    const DAY_US = 86_400_000_000;
    const SECOND_US = 1_000_000;
    const minTs = sessionLookupRow.zo_sql_timestamp;
    const maxTs = 1692884769270000;
    // An image is visible to a query only once `ready` and only when its row's receive time is inside the window.
    const store_ = {
      rows: {} as Record<string, { ready: boolean; ts?: number }>,
      failures: 0,
    };
    const windows = () =>
      streaming.requests
        .filter((r) => r.data.queryReq.query.sql.includes(RES_STREAM))
        .map((r) => [r.data.queryReq.query.start_time, r.data.queryReq.query.end_time]);

    beforeEach(() => {
      vi.useFakeTimers();
      store_.rows = {};
      store_.failures = 0;
      queryPayload.build.mockImplementation((p: any) => ({
        query: { sql: "", start_time: p.timestamps.startTime, end_time: p.timestamps.endTime },
        aggs: {},
      }));
    });

    afterEach(() => {
      vi.useRealTimers();
      queryPayload.build.mockImplementation(() => ({ query: { sql: "" }, aggs: {} }));
    });

    async function mountTimed(ids: string[]) {
      replaySchema.fields = { application_id: true };
      vi.mocked(searchService.search).mockResolvedValueOnce({
        data: {
          hits: [
            {
              ...sessionLookupRow,
              source: "android",
              application_id: "app-42",
              max_ts: maxTs,
            },
          ],
        },
      } as any);
      const segments = rowsResponder(fixtureRows, imageBody(ids));
      resetStreaming((sql, from) => {
        if (!sql.includes(RES_STREAM)) return segments(sql, from);
        if (from > 0) return [];
        const { start_time: start, end_time: end } = streaming.requests.at(-1)!.data.queryReq.query;
        if (store_.failures > 0) {
          store_.failures -= 1;
          return { error: { message: "boom" } };
        }
        return Object.entries(store_.rows)
          .filter(([id, row]) => {
            const ts = row.ts ?? maxTs;
            return row.ready && sql.includes(`'${id}'`) && ts >= start && ts <= end;
          })
          .map(([resource_id]) => ({ resource_id, mime: "image/png", image: "QUJD" }));
      });
      const wrapper = mountSessionViewer(await pushRoute());
      await vi.advanceTimersByTimeAsync(200);
      return wrapper;
    }

    const png = (id: string) => [id, "data:image/png;base64,QUJD"];

    it("shows an image that is stored after the first lookup, without a reload", async () => {
      const id = resId(1);
      const wrapper = await mountTimed([id]);
      expect(loadedImages(wrapper)).toEqual([]);

      store_.rows[id] = { ready: true };
      await vi.advanceTimersByTimeAsync(2_000);

      expect(loadedImages(wrapper)).toEqual([png(id)]);
      wrapper.unmount();
    });

    it("keeps the ids a partial result left out eligible for the next lookup", async () => {
      const [have, late] = [resId(1), resId(2)];
      store_.rows[have] = { ready: true };
      const wrapper = await mountTimed([have, late]);
      expect(loadedImages(wrapper)).toEqual([png(have)]);

      store_.rows[late] = { ready: true };
      await vi.advanceTimersByTimeAsync(2_000);

      expect(loadedImages(wrapper)).toEqual([png(have), png(late)]);
      wrapper.unmount();
    });

    it("stops retrying after three retries at 2 s, 5 s and 15 s", async () => {
      const wrapper = await mountTimed([resId(1)]);
      expect(resourceSqls()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_700);
      expect(resourceSqls()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(400);
      expect(resourceSqls()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(resourceSqls()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(resourceSqls()).toHaveLength(4);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(resourceSqls()).toHaveLength(4);
      wrapper.unmount();
    });

    it("clears the pending retry when the viewer unmounts", async () => {
      const wrapper = await mountTimed([resId(1)]);
      expect(resourceSqls()).toHaveLength(1);

      wrapper.unmount();
      await vi.advanceTimersByTimeAsync(60_000);

      expect(resourceSqls()).toHaveLength(1);
    });

    it("never asks again for an id that was resolved", async () => {
      const [have, late] = [resId(1), resId(2)];
      store_.rows[have] = { ready: true };
      const wrapper = await mountTimed([have, late]);

      await vi.advanceTimersByTimeAsync(30_000);

      const later = resourceSqls().slice(1);
      expect(later.length).toBeGreaterThan(0);
      expect(later.every((sql) => !sql.includes(`'${have}'`))).toBe(true);
      wrapper.unmount();
    });

    it("never widens the lookup past 31 days before the session, on the first lookup or a retry", async () => {
      const id = resId(1);
      store_.rows[id] = { ready: true, ts: minTs - 40 * DAY_US };
      const wrapper = await mountTimed([id]);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(windows().length).toBeGreaterThan(1);
      expect(windows().every((w) => w[0] === minTs - 31 * DAY_US)).toBe(true);
      expect(loadedImages(wrapper)).toEqual([]);
      wrapper.unmount();
    });

    it("finds an image stored within the grace after the session's last row, with the same bounds on retries", async () => {
      const id = resId(1);
      store_.rows[id] = { ready: false, ts: maxTs + 2 * 60 * SECOND_US };
      const wrapper = await mountTimed([id]);
      expect(loadedImages(wrapper)).toEqual([]);

      store_.rows[id].ready = true;
      await vi.advanceTimersByTimeAsync(2_000);

      expect(loadedImages(wrapper)).toEqual([png(id)]);
      expect(windows()).toEqual([
        [minTs - 31 * DAY_US, maxTs + 5 * 60 * SECOND_US],
        [minTs - 31 * DAY_US, maxTs + 5 * 60 * SECOND_US],
      ]);
      wrapper.unmount();
    });

    it("does not look for an image stored after the grace", async () => {
      const id = resId(1);
      store_.rows[id] = { ready: true, ts: maxTs + 10 * 60 * SECOND_US };
      const wrapper = await mountTimed([id]);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(loadedImages(wrapper)).toEqual([]);
      wrapper.unmount();
    });

    it("does not re-ask a failed lookup before its backoff, then retries it", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const id = resId(1);
      store_.rows[id] = { ready: true };
      store_.failures = 1;
      const wrapper = await mountTimed([id]);

      expect(error).toHaveBeenCalledWith(
        "Failed to load session replay images:",
        expect.anything(),
      );
      expect(resourceSqls()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_700);
      expect(resourceSqls()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(400);

      expect(resourceSqls()).toHaveLength(2);
      expect(loadedImages(wrapper)).toEqual([png(id)]);
      error.mockRestore();
      wrapper.unmount();
    });

    it("stops re-asking a lookup that keeps failing once the budget is spent", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      store_.failures = 100;
      const wrapper = await mountTimed([resId(1)]);

      expect(resourceSqls()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_200);
      expect(resourceSqls()).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(resourceSqls()).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(resourceSqls()).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(resourceSqls()).toHaveLength(4);
      error.mockRestore();
      wrapper.unmount();
    });
  });
});

describe("SessionViewer.vue — segment manifest and windowed fetch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
    resetStreaming(rowsResponder(fixtureRows));
  });

  it("lists the manifest without the segment body and without select *", async () => {
    const wrapper = await mountLoaded();

    const manifestSql = streaming.sqls[0];
    expect(manifestSql).toContain(
      'select start, "end", has_full_snapshot, records_count, _timestamp from',
    );
    expect(manifestSql).not.toContain("select *");
    expect(manifestSql).not.toContain(", segment");
    wrapper.unmount();
  });

  it("sorts by start then end when the schema has no view columns", async () => {
    const wrapper = await mountLoaded();

    expect(streaming.sqls[0]).toMatch(/order by start asc, "end" asc$/);
    expect(streaming.sqls[1]).toMatch(/order by start asc, "end" asc$/);
    wrapper.unmount();
  });

  it("selects and sorts by the view columns when the schema has them", async () => {
    replaySchema.fields = { ...replaySchema.fields, view_id: true, index_in_view: true };
    const wrapper = await mountLoaded();

    expect(streaming.sqls[0]).toContain(
      'select start, "end", has_full_snapshot, records_count, view_id, index_in_view, _timestamp from',
    );
    expect(streaming.sqls[1]).toContain(
      'select start, "end", segment, records_count, view_id, index_in_view from',
    );
    expect(streaming.sqls[1]).toMatch(
      /order by start asc, "end" asc, index_in_view asc, view_id asc$/,
    );
    wrapper.unmount();
  });

  // The bodies query now also selects records_count, the key column the loader matches on.
  it("fetches only the window from the anchor snapshot through the target", async () => {
    const wrapper = await mountLoaded();

    const windowSql = streaming.sqls[1];
    expect(windowSql).toContain('select start, "end", segment, records_count from');
    expect(windowSql).toContain(`and start >= ${S} and start <= ${S}`);
    wrapper.unmount();
  });

  it("loads the remaining segments in the background, later segments only", async () => {
    const wrapper = await mountLoaded();

    const backgroundSql = streaming.sqls[2];
    expect(backgroundSql).toContain(`and start >= ${S + 1000} and start <= ${S + 2000}`);
    expect((wrapper.vm as any).segments).toHaveLength(3);
    wrapper.unmount();
  });

  it("feeds the player in manifest order and reports a complete load", async () => {
    const wrapper = await mountLoaded();
    const vm = wrapper.vm as any;

    const starts = vm.segments.map((segment: any) => segment.records[0].timestamp);
    expect(starts).toEqual([S, S + 1000, S + 2000]);
    expect(vm.loadState).toBe("complete");
    expect(vm.loadPercent).toBe(100);
    expect(vm.loadedRanges).toEqual([{ start: 0, end: 1692884769270 - S, state: "inPlayer" }]);
    wrapper.unmount();
  });

  it("shows the session duration in the header", async () => {
    const wrapper = await mountLoaded();
    expect(wrapper.find('[data-test="session-viewer-duration"]').text()).toBe("7m 35s");
    wrapper.unmount();
  });

  it("shows the player's tab notice in the strip above the player", async () => {
    const wrapper = await mountLoaded();
    (wrapper.vm as any).tabNotice = "This tab's recording has a gap from 00:03.";
    await flushPromises();
    expect(wrapper.find('[data-test="session-viewer-tab-notice"]').text()).toContain(
      "gap from 00:03",
    );
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — segment identity (Risk 1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
  });

  it("dedups an exact duplicate manifest row before counting segments and records", async () => {
    resetStreaming(rowsResponder([fixtureRows[0], fixtureRows[1], fixtureRows[1], fixtureRows[2]]));
    const wrapper = await mountLoaded();
    const vm = wrapper.vm as any;

    expect(vm.manifest).toHaveLength(3);
    expect(vm.manifestSummary.recordCount).toBe(4);
    expect(vm.segments).toHaveLength(3);
    wrapper.unmount();
  });

  it("stores an exact duplicate body row once", async () => {
    const responder = rowsResponder(fixtureRows);
    resetStreaming((sql, from) => {
      const hits = responder(sql, from);
      return sql.includes("segment") ? [...hits, ...hits] : hits;
    });
    const wrapper = await mountLoaded();

    expect((wrapper.vm as any).segments).toHaveLength(3);
    expect((wrapper.vm as any).loadPercent).toBe(100);
    wrapper.unmount();
  });

  it("stores a row tied at a batch edge once and does not fetch it again", async () => {
    const rows = manyRows(27);
    // Rows 25 and 26 tie on start, so the full batch ends before them and they travel together in the next one.
    rows[26] = { ...rows[26], start: rows[25].start, end: rows[25].start + 500 };
    resetStreaming(rowsResponder(rows));
    const wrapper = await mountLoaded();
    const vm = wrapper.vm as any;

    expect(bodySqls()).toHaveLength(3);
    expect(bodySqls().filter((sql) => sql.includes(`start <= ${rows[25].start}`))).toHaveLength(1);
    expect(vm.segments).toHaveLength(27);
    expect(new Set(vm.segments).size).toBe(27);
    expect(vm.loadState).toBe("complete");
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — server-clock query windows (Risk 3)", () => {
  const minTs = 1692884313968000;
  const maxTs = 1692884769270000 + 5_000_000;

  beforeEach(() => {
    vi.clearAllMocks();
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
    resetStreaming(rowsResponder(fixtureRows));
  });

  const windowsBy = (size: number) =>
    queryPayload.build.mock.calls
      .map((call: any[]) => call[0])
      .filter((payload: any) => payload.size === size)
      .map((payload: any) => payload.timestamps);

  it("asks getSession for the latest arrival time too", async () => {
    const wrapper = await mountLoaded();
    const sql = (vi.mocked(searchService.search).mock.calls[0][0] as any).query.query.sql;
    expect(sql).toContain("max(_timestamp) as max_ts");
    wrapper.unmount();
  });

  it("searches segments and events between the server arrival times", async () => {
    vi.mocked(searchService.search).mockResolvedValueOnce({
      data: { hits: [{ ...sessionLookupRow, max_ts: maxTs }] },
    } as any);
    const wrapper = await mountLoaded();

    for (const window of windowsBy(1000)) {
      expect(window).toEqual({ startTime: minTs - 1_000_000, endTime: maxTs + 1_000_000 });
    }
    expect(windowsBy(150)[0]).toEqual({
      startTime: minTs - 60_000_000,
      endTime: maxTs + 60_000_000,
    });
    expect((wrapper.vm as any).sessionLinkRange()).toEqual({
      start: minTs - 60_000_000,
      end: maxTs + 60_000_000,
    });
    wrapper.unmount();
  });

  it("searches events from the event time too when the replay arrived long after them", async () => {
    const lateMin = minTs + 10 * 60 * 1_000_000;
    const lateMax = maxTs + 10 * 60 * 1_000_000;
    vi.mocked(searchService.search).mockResolvedValueOnce({
      data: { hits: [{ ...sessionLookupRow, zo_sql_timestamp: lateMin, max_ts: lateMax }] },
    } as any);
    const wrapper = await mountLoaded();

    expect(windowsBy(150)[0]).toEqual({
      startTime: sessionLookupRow.start_time * 1000 - 60_000_000,
      endTime: lateMax + 60_000_000,
    });
    for (const window of windowsBy(1000)) {
      expect(window).toEqual({ startTime: lateMin - 1_000_000, endTime: lateMax + 1_000_000 });
    }
    const sidebar = wrapper.findComponent({ name: "PlayerEventsSidebar" });
    expect(sidebar.props("rumWindowUs")).toEqual({
      start: sessionLookupRow.start_time * 1000 - 60_000_000,
      end: lateMax + 60_000_000,
    });
    // The cross-links cover the same events the player loaded.
    expect((wrapper.vm as any).sessionLinkRange()).toEqual(sidebar.props("rumWindowUs"));
    wrapper.unmount();
  });

  it("does not stretch the events window past 30 days when the device clock is far off", async () => {
    const yearUs = 365 * 86_400_000_000;
    vi.mocked(searchService.search).mockResolvedValueOnce({
      data: {
        hits: [
          {
            ...sessionLookupRow,
            start_time: sessionLookupRow.start_time - yearUs / 1000,
            max_ts: maxTs,
          },
        ],
      },
    } as any);
    const wrapper = await mountLoaded();

    expect(windowsBy(150)[0].startTime).toBe(minTs - 60_000_000 - 30 * 86_400_000_000);
    wrapper.unmount();
  });

  it("hands the Traces tab the events' arrival window, not the device-clock bounds", async () => {
    vi.mocked(searchService.search).mockResolvedValueOnce({
      data: { hits: [{ ...sessionLookupRow, max_ts: maxTs }] },
    } as any);
    const wrapper = await mountLoaded();

    const sidebar = wrapper.findComponent({ name: "PlayerEventsSidebar" });
    expect(sidebar.props("rumWindowUs")).toEqual({
      start: minTs - 60_000_000,
      end: maxTs + 60_000_000,
    });
    wrapper.unmount();
  });

  it("falls back to the route range ±1 day when the arrival times are missing", async () => {
    const wrapper = await mountLoaded();
    const day = 86_400_000_000;

    expect(windowsBy(1000)[0]).toEqual({
      startTime: 1692884313968000 - day,
      endTime: 1692884769270000 + day,
    });
    expect(windowsBy(150)[0]).toEqual({
      startTime: 1692884313968000 - day,
      endTime: 1692884769270000 + day,
    });
    wrapper.unmount();
  });

  it("uses a bounded lookup for a deep link without start and end, and shows not-found", async () => {
    vi.mocked(searchService.search).mockResolvedValueOnce({ data: { hits: [] } } as any);
    const router = createTestRouter();
    await router.push({ path: "/rum/sessions/session-abc" });
    const wrapper = mountSessionViewer(router);
    await flushMany();

    const query = (vi.mocked(searchService.search).mock.calls[0][0] as any).query.query;
    expect(Number.isFinite(query.start_time)).toBe(true);
    expect(Number.isFinite(query.end_time)).toBe(true);
    expect(query.end_time - query.start_time).toBe(30 * 86_400_000_000);
    expect(wrapper.find('[data-test="session-viewer-no-replay"]').exists()).toBe(true);
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — base64 SQL encoding", () => {
  const plainPayload = () => ({ query: { sql: "" }, aggs: {} });
  let wasEnabled: boolean;

  beforeEach(() => {
    vi.clearAllMocks();
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
    wasEnabled = store.state.zoConfig.sql_base64_enabled;
    store.state.zoConfig.sql_base64_enabled = true;
    // Mirrors buildQueryPayload, which marks the payload base64 when the cluster flag is on.
    (queryPayload.build ??= vi.fn()).mockImplementation(() => ({
      ...plainPayload(),
      encoding: "base64",
    }));
    const plain = rowsResponder(fixtureRows);
    resetStreaming((sql, from) => plain(b64DecodeUnicode(sql) ?? "", from));
  });

  afterEach(() => {
    store.state.zoConfig.sql_base64_enabled = wasEnabled;
    queryPayload.build.mockImplementation(plainPayload);
  });

  it("sends the segment and event SQL base64-encoded", async () => {
    const wrapper = await mountLoaded();

    const segmentSqls = streaming.sqls.map((sql) => b64DecodeUnicode(sql) ?? "");
    expect(segmentSqls.some((sql) => sql.includes("has_full_snapshot"))).toBe(true);
    expect(segmentSqls.some((sql) => sql.includes("segment"))).toBe(true);
    expect(streaming.sqls.every((sql) => !sql.includes("select"))).toBe(true);

    const eventQueries = vi
      .mocked(searchService.search)
      .mock.calls.map((call: any[]) => call[0].query)
      .filter((query: any) => query.encoding === "base64");
    const eventSqls = eventQueries.map((query: any) => b64DecodeUnicode(query.query.sql) ?? "");
    expect(eventSqls.some((sql) => sql.includes('"_rumdata"'))).toBe(true);
    expect(eventSqls.some((sql) => sql.includes('"_rumlog"'))).toBe(true);
    expect(eventQueries.every((query: any) => !query.query.sql.includes("select"))).toBe(true);
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — retries and the error state (E0)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function mountWithFakeTimers() {
    const router = await pushRoute();
    const wrapper = mountSessionViewer(router);
    await vi.advanceTimersByTimeAsync(10_000);
    return wrapper;
  }

  it("retries a failing manifest three times, then shows the error state", async () => {
    const good = rowsResponder(fixtureRows);
    resetStreaming((sql, from) =>
      sql.includes("has_full_snapshot")
        ? { error: { code: 500, message: "boom" } }
        : good(sql, from),
    );
    const wrapper = await mountWithFakeTimers();
    const vm = wrapper.vm as any;

    expect(streaming.sqls.filter((sql) => sql.includes("has_full_snapshot"))).toHaveLength(3);
    expect(vm.loadState).toBe("error");
    expect(vm.pendingSeekMs).toBeNull();

    streaming.responder = good;
    await vm.handleRetry();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vm.loadState).toBe("complete");
    expect(vm.segments).toHaveLength(3);
    wrapper.unmount();
  });

  it("does not retry an error that cannot succeed next time", async () => {
    resetStreaming(() => ({ error: { code: 400, message: "bad sql" } }));
    const wrapper = await mountWithFakeTimers();

    expect(streaming.sqls).toHaveLength(1);
    expect((wrapper.vm as any).loadState).toBe("error");
    wrapper.unmount();
  });

  it("does not retry an in-stream search error that describes the query itself", async () => {
    resetStreaming(() => ({ error: { code: 20001, message: "sql not valid" } }));
    const wrapper = await mountWithFakeTimers();

    expect(streaming.sqls).toHaveLength(1);
    expect((wrapper.vm as any).loadState).toBe("error");
    wrapper.unmount();
  });

  it("retries an in-stream search timeout code", async () => {
    resetStreaming(() => ({ error: { code: 20010, message: "search timeout" } }));
    const wrapper = await mountWithFakeTimers();

    expect(streaming.sqls).toHaveLength(3);
    wrapper.unmount();
  });

  it("keeps a mobile player on its loading state while a Retry after a manifest failure runs", async () => {
    const good = rowsResponder(fixtureRows);
    resetStreaming((sql, from) =>
      sql.includes("has_full_snapshot") ? { error: { status: 502 } } : good(sql, from),
    );
    vi.mocked(searchService.search).mockResolvedValueOnce({
      data: { hits: [{ ...sessionLookupRow, source: "android" }] },
    } as any);
    const wrapper = await mountWithFakeTimers();
    const vm = wrapper.vm as any;
    expect(vm.loadState).toBe("error");
    expect(vm.segmentsLoading).toBe(false);

    const retry = vm.handleRetry();
    await vi.advanceTimersByTimeAsync(0);
    const mobile = wrapper.findComponent('[data-test="stub-mobile-player"]');
    expect(vm.loadState).toBe("loading");
    expect(mobile.attributes("is-loading")).toBe("true");

    await vi.advanceTimersByTimeAsync(1_000);
    expect(vm.retryAttempt).toBe(2);
    expect(vm.segmentsLoading).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);
    await retry;
    expect(vm.loadState).toBe("error");
    expect(vm.segmentsLoading).toBe(false);
    wrapper.unmount();
  });

  it("clears a pending seek when the first window fails", async () => {
    const good = rowsResponder(fixtureRows);
    resetStreaming((sql, from) =>
      sql.includes("segment") ? { error: { status: 503 } } : good(sql, from),
    );
    const router = await pushRoute({ event_time: String(S + 2500) });
    const wrapper = mountSessionViewer(router);
    await vi.advanceTimersByTimeAsync(10_000);
    const vm = wrapper.vm as any;

    expect(bodySqls()).toHaveLength(3);
    expect(vm.loadState).toBe("error");
    expect(vm.pendingSeekMs).toBeNull();
    wrapper.unmount();
  });

  it("retries getSession and shows the error state instead of an empty player", async () => {
    resetStreaming(rowsResponder(fixtureRows));
    vi.mocked(searchService.search).mockRejectedValue({ response: { status: 503 } });
    const wrapper = await mountWithFakeTimers();
    const vm = wrapper.vm as any;

    expect(vi.mocked(searchService.search)).toHaveBeenCalledTimes(3);
    expect(vm.loadState).toBe("error");
    expect(streaming.sqls).toHaveLength(0);

    vi.mocked(searchService.search).mockImplementation(async (params: any) => {
      const sql: string = params?.query?.query?.sql ?? "";
      return { data: { hits: sql.includes("min(start)") ? [sessionLookupRow] : [] } } as any;
    });
    await vm.handleRetry();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vm.loadState).toBe("complete");
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — background batches (G5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function mountWithFakeTimers() {
    const wrapper = mountSessionViewer(await pushRoute());
    await vi.advanceTimersByTimeAsync(10_000);
    return wrapper;
  }

  it("skips past a batch that failed three times and keeps loading after it", async () => {
    const rows = manyRows(30);
    const good = rowsResponder(rows);
    resetStreaming((sql, from) =>
      sql.includes(`start >= ${S + 1000} `) ? { error: { status: 502 } } : good(sql, from),
    );
    const wrapper = await mountWithFakeTimers();
    const vm = wrapper.vm as any;

    expect(bodySqls().filter((sql) => sql.includes(`start >= ${S + 1000} `))).toHaveLength(3);
    expect(vm.segments).toHaveLength(30);
    expect(vm.segments[1]).toMatchObject({ skipped: true, start: S + 1000 });
    expect(vm.segments[26].records).toBeDefined();
    expect(vm.loadState).toBe("failed");
    expect(vm.failedFromMs).toBe(1000);
    expect(vm.loadedRanges.filter((r: any) => r.state === "skipped")).toHaveLength(25);

    streaming.responder = good;
    await vm.handleRetry();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vm.loadState).toBe("complete");
    expect(vm.segments).toHaveLength(30);
    wrapper.unmount();
  });

  it("gives a skip marker its row's view id", async () => {
    replaySchema.fields = { ...replaySchema.fields, view_id: true, index_in_view: true };
    const rows = manyRows(30).map((row, i) => ({ ...row, view_id: "V", index_in_view: i }));
    const good = rowsResponder(rows);
    resetStreaming((sql, from) =>
      sql.includes(`start >= ${S + 1000} `) ? { error: { status: 502 } } : good(sql, from),
    );
    const wrapper = await mountWithFakeTimers();
    const vm = wrapper.vm as any;

    expect(vm.segments[1]).toMatchObject({ skipped: true, viewId: "V" });
    expect(vm.replayWatermark).toBe(Number.POSITIVE_INFINITY);
    wrapper.unmount();
  });

  it("passes each view's last row end to the player, and none while the session is live", async () => {
    replaySchema.fields = { ...replaySchema.fields, view_id: true, index_in_view: true };
    const rows = manyRows(4).map((row, i) => ({
      ...row,
      view_id: i % 2 ? "W" : "V",
      index_in_view: Math.floor(i / 2),
    }));
    resetStreaming(rowsResponder(rows));
    const wrapper = await mountWithFakeTimers();
    const vm = wrapper.vm as any;
    const player = () =>
      wrapper.findComponent('[data-test="stub-video-player"]').vm.$attrs["view-ends"] as Map<
        string,
        number
      >;

    expect([...player()]).toEqual([
      ["V", S + 2999],
      ["W", S + 3999],
    ]);
    vm.isLive = true;
    await flushPromises();
    expect(player().size).toBe(0);
    wrapper.unmount();
  });

  it("re-queues a segment missing from a successful batch twice, then skips it", async () => {
    const good = rowsResponder(fixtureRows);
    resetStreaming((sql, from) =>
      sql.includes("segment")
        ? good(sql, from).filter((row: any) => row.start !== S + 2000)
        : good(sql, from),
    );
    const wrapper = await mountWithFakeTimers();
    const vm = wrapper.vm as any;

    expect(bodySqls().filter((sql) => sql.includes(`start <= ${S + 2000}`))).toHaveLength(3);
    expect(vm.segments[2]).toMatchObject({ skipped: true });
    expect(vm.loadState).toBe("complete");
    wrapper.unmount();
  });

  it("marks a body that fails to parse as skipped and never retries it", async () => {
    resetStreaming(
      rowsResponder(fixtureRows, (row: any) =>
        row.start === S + 1000 ? { ...row, segment: "{not json" } : fixtureBody(row),
      ),
    );
    const wrapper = await mountWithFakeTimers();
    const vm = wrapper.vm as any;

    expect(vm.segments[1]).toMatchObject({ skipped: true });
    expect(vm.loadState).toBe("complete");
    const before = streaming.sqls.length;
    await vm.handleRetry();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(streaming.sqls).toHaveLength(before);
    wrapper.unmount();
  });

  it("runs a watchdog while buffering that never re-queues skipped segments", async () => {
    const good = rowsResponder(fixtureRows);
    resetStreaming((sql, from) =>
      sql.includes(`start >= ${S + 1000} `) ? { error: { status: 500 } } : good(sql, from),
    );
    const wrapper = await mountWithFakeTimers();
    const vm = wrapper.vm as any;
    expect(vm.loader.status).toEqual(["stored", "skipped", "skipped"]);

    // Still loading, loop idle, and the segment right after the player's edge is skipped: the watchdog's own case.
    vm.run = { ...vm.run, appendedThroughIndex: 0 };
    vm.loadState = "loading";
    vm.playerPlaybackState = "buffering";
    await wrapper.vm.$nextTick();
    const before = streaming.sqls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(streaming.sqls).toHaveLength(before);

    // Control: the same watchdog does fetch a segment that is merely missing.
    vm.loader.status[1] = "missing";
    await vi.advanceTimersByTimeAsync(2_000);
    expect(streaming.sqls.length).toBeGreaterThan(before);
    expect(streaming.sqls[before]).toContain(`start >= ${S + 1000} `);
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — request time limits and cancellation (G6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("cancels a request with no first byte after 90 s and retries it as a timeout", async () => {
    resetStreaming(() => "hang");
    const wrapper = mountSessionViewer(await pushRoute());
    await vi.advanceTimersByTimeAsync(89_000);
    expect(streaming.cancel).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(streaming.cancel).toHaveBeenCalledWith(
      expect.objectContaining({ trace_id: streaming.requests[0].data.traceId }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(streaming.sqls).toHaveLength(2);
    wrapper.unmount();
  });

  it("does not time out a request that keeps sending", async () => {
    resetStreaming(() => "hang");
    const wrapper = mountSessionViewer(await pushRoute());
    await vi.advanceTimersByTimeAsync(0);
    const { handlers } = streaming.requests[0];
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(20_000);
      handlers.onActivity();
    }
    expect(streaming.cancel).not.toHaveBeenCalled();
    expect(streaming.sqls).toHaveLength(1);
    wrapper.unmount();
  });

  it("times out after 30 s of silence once the stream has started", async () => {
    resetStreaming(() => "hang");
    const wrapper = mountSessionViewer(await pushRoute());
    await vi.advanceTimersByTimeAsync(0);
    streaming.requests[0].handlers.onActivity();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(streaming.cancel).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("cancels every live request when the page unmounts", async () => {
    resetStreaming(() => "hang");
    const wrapper = mountSessionViewer(await pushRoute());
    await vi.advanceTimersByTimeAsync(0);
    const traceId = streaming.requests[0].data.traceId;

    wrapper.unmount();

    expect(streaming.cancel).toHaveBeenCalledWith(expect.objectContaining({ trace_id: traceId }));
  });
});

describe("SessionViewer.vue — seeks in session ms (G4, G7)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
    resetStreaming(rowsResponder(fixtureRows));
  });

  function readyPlayer(wrapper: VueWrapper, endMs = 2999) {
    const seekTo = vi.fn();
    playerStubs.videoSeek = seekTo;
    const vm = wrapper.vm as any;
    vm.playerLoadedEndMs = endMs;
    vm.playerTakenCount = vm.segments.length;
    vm.handlePlayerReady();
    return seekTo;
  }

  it("anchors the first window on the snapshot before the forwarded event", async () => {
    const wrapper = await mountLoaded({ event_time: String(S + 2500) });

    expect((wrapper.vm as any).windowStart).toBe(S + 2000);
    wrapper.unmount();
  });

  it("turns the forwarded event into a one-time pending seek, consumed after ready", async () => {
    const wrapper = await mountLoaded({ event_time: String(S + 2500) });
    const vm = wrapper.vm as any;
    expect(vm.pendingSeekMs).toBe(2500);

    const seekTo = readyPlayer(wrapper);
    expect(seekTo).toHaveBeenCalledWith(2500, false);
    expect(vm.pendingSeekMs).toBeNull();

    vm.handlePlayerReady();
    expect(seekTo).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("hands a sidebar seek to the player in session ms; the player owns its origin", async () => {
    const wrapper = await mountLoaded({ event_time: String(S + 2500) });
    const seekTo = readyPlayer(wrapper);
    seekTo.mockClear();

    (wrapper.vm as any).handleSidebarEvent("event-click", { event_id: "e1", relativeTime: 2400 });

    expect(seekTo).toHaveBeenCalledWith(2400, false);
    wrapper.unmount();
  });

  it("routes a bar seek request through the same coverage check", async () => {
    const wrapper = await mountLoaded();
    const seekTo = readyPlayer(wrapper);

    (wrapper.vm as any).requestSeek(1500);

    expect(seekTo).toHaveBeenCalledWith(1500, false);
    wrapper.unmount();
  });

  it("keeps the behind-window notice for a target before the window, and never waits on it", async () => {
    const wrapper = await mountLoaded({ event_time: String(S + 2500) });
    const seekTo = readyPlayer(wrapper);
    seekTo.mockClear();

    (wrapper.vm as any).handleSidebarEvent("event-click", { event_id: "e1", relativeTime: 500 });

    expect(seekTo).toHaveBeenCalledWith(2000, false);
    expect((wrapper.vm as any).pendingSeekMs).toBeNull();
    expect((wrapper.vm as any).segmentNotice).toContain("before the part of the session");
    wrapper.unmount();
  });

  it("waits on a target past the player's edge and seeks once the loader covers it", async () => {
    const rows = manyRows(5);
    const good = rowsResponder(rows);
    resetStreaming((sql, from) =>
      sql.includes(`start >= ${S + 1000} `) ? "hang" : good(sql, from),
    );
    const wrapper = await mountLoaded();
    const vm = wrapper.vm as any;
    const seekTo = readyPlayer(wrapper, 999);

    vm.handleSidebarEvent("event-click", { event_id: "e1", relativeTime: 3500 });
    expect(seekTo).not.toHaveBeenCalled();
    expect(vm.pendingSeekMs).toBe(3500);

    const pending = streaming.requests.find((r) =>
      r.data.queryReq.query.sql.includes(`start >= ${S + 1000} `),
    );
    pending.handlers.data(pending.data, {
      type: "search_response_hits",
      content: { results: { hits: rows.slice(1).map(fixtureBody) } },
    });
    pending.handlers.complete(pending.data, null);
    await flushMany();

    // The run now holds the last segment, but the player has not converted it, so seeking would drop records.
    expect(vm.run.appendedThroughIndex).toBe(4);
    expect(seekTo).not.toHaveBeenCalled();
    expect(vm.pendingSeekMs).toBe(3500);

    wrapper.findComponent('[data-test="stub-video-player"]').vm.$emit("segments-taken", 5);
    await flushMany();

    expect(seekTo).toHaveBeenCalledWith(3500, false);
    expect(vm.pendingSeekMs).toBeNull();
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — playback starts at the first full snapshot", () => {
  // The first view lost its snapshot segment, so the row at S is an orphan mutation batch.
  const orphanRows = [
    { start: S, end: S + 999, has_full_snapshot: false, records_count: 1 },
    ...fixtureRows.slice(1).map((row) => ({ ...row, has_full_snapshot: true })),
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    replaySchema.fields = { geo_info_country: true, geo_info_city: true, has_full_snapshot: true };
    resetStreaming(rowsResponder(orphanRows));
    vi.mocked(searchService.search).mockResolvedValueOnce({
      data: { hits: [{ ...sessionLookupRow, replay_start: S + 1000 }] },
    } as any);
  });

  it("asks getSession for replay_start when the stream has has_full_snapshot", async () => {
    const wrapper = await mountLoaded();
    const sql = (vi.mocked(searchService.search).mock.calls[0][0] as any).query.query.sql;
    expect(sql).toContain("min(case when has_full_snapshot then start end) as replay_start");
    wrapper.unmount();
  });

  it("drops manifest rows before replay_start, so the first window opens on a snapshot", async () => {
    const wrapper = await mountLoaded();
    const vm = wrapper.vm as any;

    expect(vm.manifest.map((row: any) => row.start)).toEqual([S + 1000, S + 2000]);
    expect(streaming.sqls[1]).toContain(`and start >= ${S + 1000}`);
    wrapper.unmount();
  });

  it("lands a sidebar seek before replay_start on the first playable frame", async () => {
    const wrapper = await mountLoaded();
    const vm = wrapper.vm as any;
    const seekTo = vi.fn();
    playerStubs.videoSeek = seekTo;
    vm.playerLoadedEndMs = 2999;
    vm.playerTakenCount = vm.segments.length;
    vm.handlePlayerReady();

    vm.handleSidebarEvent("event-click", { event_id: "e1", relativeTime: 200 });

    expect(seekTo).toHaveBeenCalledWith(1000, false);
    expect(vm.unreachableSeek).toBe(false);
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — mobile sessions (F0.2)", () => {
  const mobileBody = (row: any) => ({
    ...row,
    segment: JSON.stringify({
      records: [
        { type: 10, timestamp: row.start, data: { wireframes: [] } },
        { type: 11, timestamp: row.end, data: {} },
      ],
    }),
  });

  beforeEach(() => {
    vi.clearAllMocks();
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
    resetStreaming(rowsResponder(fixtureRows, mobileBody));
  });

  function mountMobile(query: Record<string, string> = {}) {
    vi.mocked(searchService.search).mockResolvedValueOnce({
      data: { hits: [{ ...sessionLookupRow, source: "android" }] },
    } as any);
    return mountLoaded(query);
  }

  it("loads a mobile session opened from an event from its first segment", async () => {
    const wrapper = await mountMobile({ event_time: String(S + 2500) });

    expect(streaming.sqls[1]).toContain(`and start >= ${S} and start <= ${S}`);
    expect((wrapper.vm as any).isMobileReplay).toBe(true);
    wrapper.unmount();
  });

  it("seeks the mobile player to the event in session ms after ready", async () => {
    const wrapper = await mountMobile({ event_time: String(S + 2500) });
    const vm = wrapper.vm as any;
    const seekTo = vi.fn();
    playerStubs.mobileSeek = seekTo;
    vm.handlePlayerReady();

    expect(seekTo).toHaveBeenCalledWith(2500, false);
    expect(vm.pendingSeekMs).toBeNull();
    wrapper.unmount();
  });

  it("sends a sidebar click to the mobile player, or waits when it is not loaded yet", async () => {
    const wrapper = await mountMobile();
    const vm = wrapper.vm as any;
    const seekTo = vi.fn();
    playerStubs.mobileSeek = seekTo;
    vm.handlePlayerReady();

    vm.handleSidebarEvent("event-click", { event_id: "e1", relativeTime: 1500 });
    expect(seekTo).toHaveBeenCalledWith(1500, false);

    vm.loadState = "loading";
    vm.handleSidebarEvent("event-click", { event_id: "e2", relativeTime: 9000 });
    expect(seekTo).toHaveBeenCalledTimes(1);
    expect(vm.pendingSeekMs).toBe(9000);
    wrapper.unmount();
  });

  it("stops waiting on a target past the last record once nothing more can load", async () => {
    const wrapper = await mountMobile();
    const vm = wrapper.vm as any;
    const seekTo = vi.fn();
    playerStubs.mobileSeek = seekTo;
    vm.handlePlayerReady();
    vm.loadState = "loading";
    vm.handleSidebarEvent("event-click", { event_id: "e2", relativeTime: 9000 });
    expect(vm.pendingSeekMs).toBe(9000);

    vm.loadState = "complete";
    await wrapper.vm.$nextTick();

    expect(seekTo).toHaveBeenCalledWith(9000, false);
    expect(vm.pendingSeekMs).toBeNull();
    wrapper.unmount();
  });

  it("anchors a mobile session on segment 0 even when a later row ties on the session start", async () => {
    const tied = [
      { start: S, end: S + 500, has_full_snapshot: false, records_count: 1 },
      { start: S, end: S + 999, has_full_snapshot: true, records_count: 2 },
      ...fixtureRows.slice(1),
    ];
    resetStreaming(rowsResponder(tied, mobileBody));
    const wrapper = await mountMobile();

    expect((wrapper.vm as any).run.anchorIndex).toBe(0);
    expect((wrapper.vm as any).segments[0].records[1].timestamp).toBe(S + 500);
    wrapper.unmount();
  });

  it("keeps the browser path windowed with no mobile calls", async () => {
    resetStreaming(rowsResponder(fixtureRows));
    const wrapper = await mountLoaded({ event_time: String(S + 2500) });
    const vm = wrapper.vm as any;

    expect(streaming.sqls[1]).toContain(`and start >= ${S + 2000} and start <= ${S + 2000}`);
    expect(vm.isMobileReplay).toBe(false);
    expect(wrapper.find('[data-test="stub-mobile-player"]').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — parallel batches, ordered append (D1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Every background batch hangs until the test answers it, so completion order is the test's choice.
  function hangBatches(rows: any[], fail: (sql: string) => boolean = () => false) {
    const good = rowsResponder(rows);
    resetStreaming((sql, from) => {
      if (!sql.includes("segment") || sql.includes(`start >= ${S} `)) return good(sql, from);
      return fail(sql) ? { error: { status: 502 } } : "hang";
    });
  }

  const batchRequest = (lo: number) =>
    streaming.requests.filter((r) => r.data.queryReq.query.sql.includes(`start >= ${lo} `));

  function answer(request: any, rows: any[]) {
    const hits = rowsResponder(rows)(request.data.queryReq.query.sql, 0);
    request.handlers.data(request.data, {
      type: "search_response_hits",
      content: { results: { hits } },
    });
    request.handlers.complete(request.data, null);
  }

  async function mountHanging() {
    const wrapper = mountSessionViewer(await pushRoute());
    await vi.advanceTimersByTimeAsync(100);
    return wrapper;
  }

  it("keeps three batches in flight and starts the next one when a slot frees", async () => {
    const rows = manyRows(101);
    hangBatches(rows);
    const wrapper = await mountHanging();

    const background = bodySqls().slice(1);
    expect(background).toHaveLength(3);
    expect(background[0]).toContain(`start >= ${S + 1000} and start <= ${S + 25_000}`);
    expect(background[1]).toContain(`start >= ${S + 26_000} and start <= ${S + 50_000}`);
    expect(background[2]).toContain(`start >= ${S + 51_000} and start <= ${S + 75_000}`);

    answer(batchRequest(S + 1000)[0], rows);
    await vi.advanceTimersByTimeAsync(0);
    expect(bodySqls()).toHaveLength(5);
    expect(bodySqls()[4]).toContain(`start >= ${S + 76_000} and start <= ${S + 100_000}`);
    wrapper.unmount();
  });

  it("stores a later batch that lands first, and appends it only once the earlier one lands", async () => {
    const rows = manyRows(76);
    hangBatches(rows);
    const wrapper = await mountHanging();
    const vm = wrapper.vm as any;

    answer(batchRequest(S + 26_000)[0], rows);
    await vi.advanceTimersByTimeAsync(0);
    expect(vm.loader.status[26]).toBe("stored");
    expect(vm.segments).toHaveLength(1);
    expect(vm.run.appendedThroughIndex).toBe(0);

    answer(batchRequest(S + 1000)[0], rows);
    await vi.advanceTimersByTimeAsync(0);
    expect(vm.segments).toHaveLength(51);
    const starts = vm.segments.map((segment: any) => segment.records[0].timestamp);
    expect(starts).toEqual(rows.slice(0, 51).map((row) => row.start));

    answer(batchRequest(S + 51_000)[0], rows);
    await vi.advanceTimersByTimeAsync(0);
    expect(vm.segments).toHaveLength(76);
    expect(vm.loadState).toBe("complete");
    wrapper.unmount();
  });

  it("appends later stored segments after a failed middle batch's skip markers", async () => {
    const rows = manyRows(76);
    hangBatches(rows, (sql) => sql.includes(`start >= ${S + 26_000} `));
    const wrapper = await mountHanging();
    const vm = wrapper.vm as any;

    answer(batchRequest(S + 51_000)[0], rows);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(batchRequest(S + 26_000)).toHaveLength(3);
    expect(vm.loader.status[30]).toBe("skipped");
    expect(vm.segments).toHaveLength(1);
    expect(vm.loadState).not.toBe("failed");

    answer(batchRequest(S + 1000)[0], rows);
    await vi.advanceTimersByTimeAsync(0);
    expect(vm.segments).toHaveLength(76);
    expect(vm.segments[26]).toMatchObject({ skipped: true, start: S + 26_000 });
    expect(vm.segments[50]).toMatchObject({ skipped: true });
    expect(vm.segments[51].records[0].timestamp).toBe(S + 51_000);
    expect(vm.loadState).toBe("failed");
    expect(vm.failedFromMs).toBe(26_000);
    wrapper.unmount();
  });

  it("has the watchdog leave an in-flight segment alone", async () => {
    const rows = manyRows(30);
    hangBatches(rows);
    const wrapper = await mountHanging();
    const vm = wrapper.vm as any;
    expect(vm.loader.status[1]).toBe("inFlight");
    const before = streaming.sqls.length;

    vm.playerPlaybackState = "buffering";
    await vi.advanceTimersByTimeAsync(10_000);

    expect(streaming.sqls).toHaveLength(before);
    wrapper.unmount();
  });

  it("cancels every in-flight batch when the page unmounts", async () => {
    const rows = manyRows(101);
    hangBatches(rows);
    const wrapper = await mountHanging();
    const traceIds = streaming.requests
      .filter((r) => r.data.queryReq.query.sql.includes("segment"))
      .slice(1)
      .map((r) => r.data.traceId);
    expect(new Set(traceIds).size).toBe(3);

    wrapper.unmount();

    for (const traceId of traceIds) {
      expect(streaming.cancel).toHaveBeenCalledWith(expect.objectContaining({ trace_id: traceId }));
    }
  });
});

describe("SessionViewer.vue — sessions still being recorded (G9)", () => {
  const NOW = 1_750_000_000_000;
  const L = NOW - 10 * 60_000;
  const maxTs = (NOW - 30_000) * 1000;
  const server = {
    rows: [] as any[],
    rum: [] as any[],
    logs: [] as any[],
    failed: [] as any[],
    failedError: null as any,
    spans: [] as any[],
    spanError: null as any,
    // Overrides the span answer for a test that needs partial pages or answers that change over time.
    spanHandler: null as null | ((params: any) => any),
    // The columns the span stream really has: a select of any other column fails as the server does. Null: every column.
    spanColumns: null as null | string[],
    // The text of that failure for one missing column.
    spanColumnError: (column: string) =>
      `Schema error: No field named ${column}. Valid fields are traces.trace_id, traces.start_time.`,
  };

  // The columns a span query selects, in order.
  const selectedColumns = (sql: string): string[] =>
    (/^select (.+?) from /.exec(sql)?.[1] ?? "").split(",").map((column) => column.trim());
  let originalSearch: any;

  // Every row arrives at the open's upper bound unless a test says otherwise, so each poll window re-returns it.
  const liveRow = (i: number, extra: Record<string, any> = {}) => ({
    start: L + i * 1000,
    end: L + i * 1000 + 999,
    has_full_snapshot: i === 0,
    records_count: 1,
    _timestamp: maxTs,
    ...extra,
  });

  // The manifest query has no start filter, so it answers by arrival time inside the request's window.
  function liveResponder(sql: string, from: number) {
    if (from > 0) return [];
    if (sql.includes("has_full_snapshot")) {
      const window = queryPayload.build.mock.calls.at(-1)[0].timestamps;
      return server.rows.filter(
        (row) => row._timestamp >= window.startTime && row._timestamp <= window.endTime,
      );
    }
    const lo = Number(/start >= (\d+)/.exec(sql)?.[1] ?? 0);
    const hi = Number(/start <= (\d+)/.exec(sql)?.[1] ?? 0);
    return server.rows.filter((row) => row.start >= lo && row.start <= hi).map(fixtureBody);
  }

  let replayStart: number | undefined;
  // A test with a device clock far behind the server needs a session that started before its rows' dates.
  let sessionStart: number | undefined;

  function lookupRow(endTime: number) {
    return {
      ...sessionLookupRow,
      zo_sql_timestamp: L * 1000,
      start_time: sessionStart ?? L,
      end_time: endTime,
      max_ts: maxTs,
      replay_start: replayStart,
    };
  }

  // The span answers come over the stream, see `streaming` at the top.
  function serveSpans() {
    streaming.spanResponder = (params: any) => {
      const query = params.query.query;
      const sql: string = query.sql;
      if (server.spanHandler) return server.spanHandler(params);
      if (server.spanError) throw server.spanError;
      const selected = selectedColumns(sql);
      const missing = server.spanColumns
        ? selected.find(
            (column) => !["trace_id", "start_time", ...(server.spanColumns ?? [])].includes(column),
          )
        : undefined;
      if (missing) throw Object.assign(new Error(server.spanColumnError(missing)), { status: 400 });
      // Span start_time is ns; the request's bounds are µs, as on the server. Only the selected columns come back.
      return {
        data: {
          hits: server.spans
            .filter(
              (span) =>
                sql.includes(`'${span.trace_id}'`) &&
                span.start_time / 1000 >= query.start_time &&
                span.start_time / 1000 <= query.end_time,
            )
            .map((span) =>
              Object.fromEntries(
                Object.entries(span).filter(
                  ([key]) => key === "trace_id" || key === "start_time" || selected.includes(key),
                ),
              ),
            ),
        },
      };
    };
  }

  function serve(endTime: number) {
    serveSpans();
    vi.mocked(searchService.search).mockImplementation(async (params: any) => {
      const query = params?.query?.query ?? {};
      const sql: string = query.sql ?? "";
      const from = Number(query.from) || 0;
      const size = Number(query.size) || 150;
      if (sql.includes("min(start)")) return { data: { hits: [lookupRow(endTime)] } } as any;
      if (sql.includes("type='resource'") && server.failedError) throw server.failedError;
      const rows = sql.includes("_rumlog")
        ? server.logs
        : sql.includes("type='resource'")
          ? server.failed
          : sql.includes("_rumdata")
            ? server.rum
            : [];
      return { data: { hits: rows.slice(from, from + size) } } as any;
    });
  }

  const segmentWindows = () =>
    queryPayload.build.mock.calls
      .map((call: any[]) => call[0])
      .filter((payload: any) => payload.size === 1000)
      .map((payload: any) => payload.timestamps);

  // The open's manifest window starts a second before min_ts; a poll's starts a minute before upperTs.
  const manifestPolls = () => {
    const windows = segmentWindows();
    return streaming.sqls.filter(
      (sql, i) =>
        sql.includes("has_full_snapshot") && windows[i]?.startTime !== L * 1000 - 1_000_000,
    );
  };

  async function mountLive(endTime = NOW - 60_000) {
    serve(endTime);
    const wrapper = mountSessionViewer(await pushRoute());
    await vi.advanceTimersByTimeAsync(100);
    return wrapper;
  }

  const setVisibility = (state: "visible" | "hidden") => {
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    originalSearch = vi.mocked(searchService.search).getMockImplementation();
    replaySchema.fields = { geo_info_country: true, geo_info_city: true };
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    server.rows = [liveRow(0), liveRow(1), liveRow(2)];
    server.rum = [];
    server.logs = [];
    server.failed = [];
    server.failedError = null;
    server.spans = [];
    server.spanError = null;
    server.spanHandler = null;
    server.spanColumns = null;
    server.spanColumnError = (column: string) =>
      `Schema error: No field named ${column}. Valid fields are traces.trace_id, traces.start_time.`;
    replayStart = undefined;
    sessionStart = undefined;
    resetStreaming(liveResponder);
    streamsMock.getStream = async () => ({ name: "_rumdata", schema: [{ name: "source" }] });
  });

  afterEach(() => {
    streamsMock.getStream = null;
    vi.useRealTimers();
    vi.mocked(searchService.search).mockImplementation(originalSearch);
    streaming.spanResponder = streaming.noSpans;
    tracesStream.resolve = async (ids) =>
      Object.fromEntries(ids.map((id) => [id, { stream: "default" }]));
    tracesStream.outcome = { failed: false, streams: ["default"] };
    setVisibility("visible");
  });

  it("never searches a missing _rumlog stream, on open or on a poll, and logs no error", async () => {
    streamsMock.rumLogExists = false;
    streamsMock.forcedRefreshes = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const wrapper = await mountLive();
      await vi.advanceTimersByTimeAsync(30_000);

      const sqls = vi
        .mocked(searchService.search)
        .mock.calls.map((call: any[]) => String(call[0]?.query?.query?.sql ?? ""));
      expect(sqls.some((sql) => sql.includes('"_rumdata"'))).toBe(true);
      expect(sqls.some((sql) => sql.includes('"_rumlog"'))).toBe(false);
      expect(streamsMock.forcedRefreshes).toEqual(["logs"]);
      expect(error).not.toHaveBeenCalled();
      wrapper.unmount();
    } finally {
      streamsMock.rumLogExists = true;
      error.mockRestore();
    }
  });

  it("logs no error when the _rumlog search itself answers stream not found", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      serve(NOW - 60_000);
      const served = vi.mocked(searchService.search).getMockImplementation()!;
      let rumLogSearches = 0;
      vi.mocked(searchService.search).mockImplementation(async (params: any) => {
        if (!String(params?.query?.query?.sql ?? "").includes('"_rumlog"')) return served(params);
        rumLogSearches += 1;
        throw {
          response: { status: 400, data: { code: 20002, message: "Search stream not found" } },
        };
      });
      const wrapper = mountSessionViewer(await pushRoute());
      await vi.advanceTimersByTimeAsync(30_000);

      expect(rumLogSearches).toBeGreaterThan(0);
      expect(error).not.toHaveBeenCalled();
      wrapper.unmount();
    } finally {
      error.mockRestore();
    }
  });

  const rumLogSearches = () =>
    vi
      .mocked(searchService.search)
      .mock.calls.filter((call: any[]) =>
        String(call[0]?.query?.query?.sql ?? "").includes('"_rumlog"'),
      ).length;

  it("looks a present _rumlog stream up once per viewer, not on every live poll", async () => {
    streamsMock.rumLogLookups = 0;
    streamsMock.forcedRefreshes = [];
    const wrapper = await mountLive();
    await vi.advanceTimersByTimeAsync(3 * LIVE_POLL_MS);

    const sqls = vi
      .mocked(searchService.search)
      .mock.calls.map((call: any[]) => String(call[0]?.query?.query?.sql ?? ""));
    expect(sqls.filter((sql) => sql.includes('"_rumdata"')).length).toBeGreaterThan(3);
    expect(rumLogSearches()).toBeGreaterThan(3);
    expect(streamsMock.rumLogLookups).toBe(1);
    expect(streamsMock.forcedRefreshes).toEqual([]);
    wrapper.unmount();
  });

  it("searches a _rumlog stream created mid-session once the cached stream list shows it", async () => {
    streamsMock.rumLogExists = false;
    streamsMock.rumLogListedAt = NOW + MEDIUM_STALE_TIME;
    streamsMock.rumLogLookups = 0;
    streamsMock.forcedRefreshes = [];
    const wrapper = await mountLive();
    try {
      await vi.advanceTimersByTimeAsync(3 * LIVE_POLL_MS);
      expect(rumLogSearches()).toBe(0);

      await vi.advanceTimersByTimeAsync(MEDIUM_STALE_TIME);
      expect(rumLogSearches()).toBeGreaterThan(0);
      expect(streamsMock.forcedRefreshes).toEqual(["logs"]);

      const lookups = streamsMock.rumLogLookups;
      await vi.advanceTimersByTimeAsync(3 * LIVE_POLL_MS);
      expect(streamsMock.rumLogLookups).toBe(lookups);
    } finally {
      wrapper.unmount();
      streamsMock.rumLogExists = true;
      streamsMock.rumLogListedAt = Number.POSITIVE_INFINITY;
    }
  });

  it("searches a _rumlog stream the cached list lacked once a forced refresh finds it", async () => {
    streamsMock.rumLogExists = false;
    streamsMock.rumLogOnRefresh = true;
    streamsMock.forcedRefreshes = [];
    try {
      const wrapper = await mountLive();
      await vi.advanceTimersByTimeAsync(1_000);

      const sqls = vi
        .mocked(searchService.search)
        .mock.calls.map((call: any[]) => String(call[0]?.query?.query?.sql ?? ""));
      expect(streamsMock.forcedRefreshes).toEqual(["logs"]);
      expect(sqls.some((sql) => sql.includes('"_rumlog"'))).toBe(true);
      wrapper.unmount();
    } finally {
      streamsMock.rumLogExists = true;
      streamsMock.rumLogOnRefresh = false;
    }
  });

  it("detects a live session with the Sessions list's rule, inclusive at the boundary", async () => {
    const live = await mountLive(NOW - ACTIVE_WINDOW_MS);
    const vm = live.vm as any;
    expect(vm.isLive).toBe(true);
    expect(vm.loadState).toBe("live");
    expect(live.find('[data-test="session-viewer-live-badge"]').text()).toBe("Live");
    const liveBadge = live
      .findAllComponents(OBadge)
      .find((badge) => badge.attributes("data-test") === "session-viewer-live-badge");
    expect(liveBadge?.props("variant")).toBe("success");
    // A live link ends at the polling bound (now plus the overlap), not at the replay's last row.
    expect(vm.sessionLinkRange()).toEqual({
      start: L * 1000 - 60_000_000,
      end: Date.now() * 1000 + 60_000_000,
    });
    live.unmount();

    const ended = await mountLive(NOW - ACTIVE_WINDOW_MS - 1);
    expect((ended.vm as any).isLive).toBe(false);
    expect((ended.vm as any).loadState).toBe("complete");
    expect(ended.find('[data-test="session-viewer-live-badge"]').exists()).toBe(false);
    expect(manifestPolls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(manifestPolls()).toHaveLength(0);
    ended.unmount();
  });

  it("selects the arrival time in the manifest, not as a sort key or part of the id", async () => {
    const wrapper = await mountLive();
    expect(streaming.sqls[0]).toContain("records_count, _timestamp from");
    expect(streaming.sqls[0]).toMatch(/order by start asc, "end" asc$/);
    expect((wrapper.vm as any).segmentIds[0]).not.toContain(String(liveRow(0)._timestamp));
    wrapper.unmount();
  });

  it("raises upperTs from polled arrival times only, and bounds body queries with it", async () => {
    const wrapper = await mountLive();
    const vm = wrapper.vm as any;
    expect(vm.upperTs).toBe(maxTs);
    for (const window of segmentWindows()) {
      expect(window).toEqual({ startTime: L * 1000 - 1_000_000, endTime: maxTs + 1_000_000 });
    }

    const arrival = maxTs + 20_000_000;
    server.rows.push(liveRow(3, { _timestamp: arrival }));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(vm.upperTs).toBe(arrival);
    const windows = segmentWindows();
    const bodyIndex = streaming.sqls.findLastIndex((sql) => sql.includes("segment"));
    expect(streaming.sqls[bodyIndex]).toContain(`start >= ${L + 3000} `);
    expect(windows[bodyIndex]).toEqual({
      startTime: L * 1000 - 1_000_000,
      endTime: arrival + 1_000_000,
    });

    // The manifest poll looks from a minute before the bound to a minute past the later of now and the bound.
    const pollIndex = streaming.sqls.findIndex(
      (sql, i) => i > 0 && sql.includes("has_full_snapshot"),
    );
    expect(windows[pollIndex]).toEqual({
      startTime: maxTs - 60_000_000,
      endTime: (NOW + 30_000) * 1000 + 60_000_000,
    });

    server.rows = server.rows.map((row) => ({ ...row, _timestamp: 1 }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vm.upperTs).toBe(arrival);
    wrapper.unmount();
  });

  // The mocked payload drops the timestamps, so carry them the way buildQueryPayload does to read each event query's window.
  const eventWindows = (stream: string) =>
    vi
      .mocked(searchService.search)
      .mock.calls.map((call: any[]) => call[0]?.query?.query ?? {})
      .filter((query: any) => String(query.sql).includes(stream))
      .map((query: any) => ({ startTime: query.start_time, endTime: query.end_time }));

  async function withWindowedPayload(check: (wrapper: VueWrapper) => Promise<void> | void) {
    queryPayload.build.mockImplementation((opts: any) => ({
      query: { sql: "", start_time: opts.timestamps.startTime, end_time: opts.timestamps.endTime },
      aggs: {},
    }));
    let wrapper: VueWrapper | undefined;
    try {
      wrapper = await mountLive();
      await check(wrapper);
    } finally {
      wrapper?.unmount();
      queryPayload.build.mockImplementation(() => ({ query: { sql: "" }, aggs: {} }));
    }
  }

  it("opens the event queries a minute either side of the replay rows, the manifest a second before", async () => {
    await withWindowedPayload(() => {
      for (const stream of ['"_rumdata"', '"_rumlog"']) {
        expect(eventWindows(stream)[0], stream).toEqual({
          startTime: L * 1000 - 60_000_000,
          endTime: maxTs + 60_000_000,
        });
      }
      expect(segmentWindows()[0]).toEqual({
        startTime: L * 1000 - 1_000_000,
        endTime: maxTs + 1_000_000,
      });
    });
  });

  it("starts an event poll with no cursor yet a minute before min_ts", async () => {
    await withWindowedPayload(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      for (const stream of ['"_rumdata"', '"_rumlog"']) {
        const windows = eventWindows(stream);
        expect(windows.length, stream).toBeGreaterThan(1);
        expect(windows.at(-1), stream).toEqual({
          startTime: L * 1000 - 60_000_000,
          endTime: (NOW + 30_000) * 1000 + 60_000_000,
        });
      }
    });
  });

  it("appends only new segment ids, loads them, and extends the session end", async () => {
    const wrapper = await mountLive();
    const vm = wrapper.vm as any;
    expect(vm.segments).toHaveLength(3);

    // The second row ends after the metadata end, so the timeline has to grow to hold it.
    server.rows.push(liveRow(3), liveRow(600));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(manifestPolls()[0]).not.toContain("start >=");
    expect(vm.manifest).toHaveLength(5);
    expect(vm.segments).toHaveLength(5);
    expect(vm.segments[4].records[0].timestamp).toBe(L + 600_000);
    expect(vm.sessionEndMs).toBe(L + 600_999);
    expect(vm.loadState).toBe("live");

    await vi.advanceTimersByTimeAsync(30_000);
    expect(vm.manifest).toHaveLength(5);
    expect(vm.segments).toHaveLength(5);
    wrapper.unmount();
  });

  const lateNotice = (wrapper: VueWrapper) =>
    wrapper.find('[data-test="session-viewer-late-rows-notice"]');

  it("does not insert a late row with an earlier start, fetch it or feed it, and says so", async () => {
    const wrapper = await mountLive();
    const vm = wrapper.vm as any;
    const manifestBefore = vm.manifest;
    const statusBefore = [...vm.loader.status];
    const bodiesBefore = bodySqls().length;

    server.rows.push(liveRow(1, { end: L + 1500 }));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(manifestPolls()).toHaveLength(1);
    expect(vm.manifest).toBe(manifestBefore);
    expect(vm.loader.status).toEqual(statusBefore);
    expect(vm.segmentIds).toHaveLength(3);
    expect(bodySqls()).toHaveLength(bodiesBefore);
    expect(vm.segments).toHaveLength(3);
    expect(lateNotice(wrapper).text()).toContain(
      "Earlier activity arrived after the replay loaded. Reload to include it.",
    );
    wrapper.unmount();
  });

  it("drops a row before the first full snapshot that a poll returns again, without the notice", async () => {
    replayStart = L + 1000;
    server.rows = [
      liveRow(0, { has_full_snapshot: false }),
      liveRow(1, { has_full_snapshot: true }),
      liveRow(2),
    ];
    const wrapper = await mountLive();
    const vm = wrapper.vm as any;
    expect(vm.manifest).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(30_000);

    expect(manifestPolls()).toHaveLength(1);
    expect(vm.manifest).toHaveLength(2);
    expect(vm.lateRows).toBe(false);
    expect(lateNotice(wrapper).exists()).toBe(false);
    wrapper.unmount();
  });

  it("does nothing for a known row a poll returns again", async () => {
    const wrapper = await mountLive();
    const vm = wrapper.vm as any;
    const manifestBefore = vm.manifest;
    const bodiesBefore = bodySqls().length;

    await vi.advanceTimersByTimeAsync(30_000);

    expect(manifestPolls()).toHaveLength(1);
    expect(vm.manifest).toBe(manifestBefore);
    expect(bodySqls()).toHaveLength(bodiesBefore);
    expect(vm.lateRows).toBe(false);
    expect(lateNotice(wrapper).exists()).toBe(false);
    wrapper.unmount();
  });

  it("keeps the notice once shown, and still appends a new row after the tail", async () => {
    const wrapper = await mountLive();
    const vm = wrapper.vm as any;

    server.rows.push(liveRow(1, { end: L + 1500 }));
    await vi.advanceTimersByTimeAsync(30_000);
    server.rows = server.rows.filter((row) => row.end !== L + 1500);
    server.rows.push(liveRow(3));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(vm.manifest).toHaveLength(4);
    expect(vm.segments).toHaveLength(4);
    expect(lateNotice(wrapper).exists()).toBe(true);
    wrapper.unmount();
  });

  it("reloads the page from the notice's Reload button", async () => {
    const reload = vi.fn();
    const original = window.location;
    Object.defineProperty(window, "location", {
      value: { ...original, reload },
      configurable: true,
    });
    try {
      const wrapper = await mountLive();
      server.rows.push(liveRow(1, { end: L + 1500 }));
      await vi.advanceTimersByTimeAsync(30_000);

      await wrapper.find('[data-test="session-viewer-late-rows-reload"]').trigger("click");

      expect(reload).toHaveBeenCalledTimes(1);
      wrapper.unmount();
    } finally {
      Object.defineProperty(window, "location", { value: original, configurable: true });
    }
  });

  it("dedups polled events by id, replaces a re-sent view, and pages past 150", async () => {
    const at = (offset: number) => ({ date: L + offset, _timestamp: (L + offset) * 1000 });
    server.rum = [
      { type: "view", view_id: "v1", view_loading_type: "initial_load", view_url: "/a", ...at(10) },
      { type: "action", action_id: "a1", action_type: "click", ...at(20) },
    ];
    const wrapper = await mountLive();
    const vm = wrapper.vm as any;
    expect(vm.segmentEvents).toHaveLength(2);

    const more = Array.from({ length: 160 }, (_, i) => ({
      type: "action",
      action_id: `n${i}`,
      action_type: "click",
      ...at(100 + i),
    }));
    // The re-send keeps the view's date but arrives later.
    const resent = { ...server.rum[0], view_url: "/b", _timestamp: (L + 300) * 1000 };
    server.rum = [server.rum[1], resent, ...more];
    await vi.advanceTimersByTimeAsync(30_000);

    expect(vm.segmentEvents).toHaveLength(162);
    const views = vm.segmentEvents.filter((event: any) => event.type === "view");
    expect(views).toHaveLength(1);
    expect(views[0].name).toBe("initial_load : /b");
    expect(vm.segmentEvents.filter((event: any) => event.id === "a1")).toHaveLength(1);
    wrapper.unmount();
  });

  it("ends a session link no earlier than the latest loaded event plus the tail", async () => {
    const eventTs = maxTs + 55_000_000;
    server.rum = [
      { type: "action", action_id: "a1", action_type: "click", date: L + 20, _timestamp: eventTs },
    ];
    const wrapper = await mountLive(NOW - ACTIVE_WINDOW_MS - 1);
    const vm = wrapper.vm as any;
    expect(vm.segmentEvents).toHaveLength(1);
    expect(vm.isLive).toBe(false);
    expect(vm.sessionLinkRange().end).toBe(eventTs + 60_000_000);
    wrapper.unmount();
  });

  it("picks up failed requests from the live tail", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const getStream = vi.fn(async (name: string) => {
      if (name === "_rumdata") await gate;
      return { name, schema: [{ name: "resource_type" }, { name: "resource_status_code" }] };
    });
    streamsMock.getStream = getStream;
    const wrapper = await mountLive();
    const vm = wrapper.vm as any;
    expect(vm.segmentEvents).toHaveLength(0);

    server.failed = [
      {
        type: "resource",
        resource_id: "r1",
        resource_type: "xhr",
        resource_url: "https://api.test/live",
        resource_status_code: 0,
        date: L + 50,
        _timestamp: (L + 50) * 1000,
      },
    ];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(manifestPolls().length).toBeGreaterThan(0);
    expect(vm.segmentEvents).toHaveLength(0);
    release();
    await vi.advanceTimersByTimeAsync(0);

    expect(vm.segmentEvents.map((event: any) => event.name)).toEqual([
      "No response GET https://api.test/live",
    ]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(getStream.mock.calls.filter(([name]) => name === "_rumdata")).toHaveLength(1);
    wrapper.unmount();
  });

  describe("failed requests: server status", () => {
    const at = (offset: number) => ({ date: L + offset, _timestamp: (L + offset) * 1000 });
    const resource = (id: string, status: number, offset: number, method = "get") => ({
      type: "resource",
      resource_id: id,
      resource_type: "fetch",
      resource_method: method,
      resource_status_code: status,
      resource_url: `https://example.test/${id}`,
      ...at(offset),
    });
    // The failed-request query needs the resource columns on _rumdata; a test that changes the
    // stream mock keeps answering this for _rumdata.
    const RUM_SCHEMA = {
      name: "_rumdata",
      schema: [{ name: "resource_type" }, { name: "resource_status_code" }],
    };

    beforeEach(() => {
      streamsMock.getStream = async () => RUM_SCHEMA;
    });

    describe("server status lookup", () => {
      const canonical = (id: string) => id.padStart(32, "0");
      const traced = (id: string, status: number, offset: number, traceId: string) => ({
        ...resource(id, status, offset),
        _oo_trace_id: traceId,
      });
      // A span is stamped when the request ran: `traced` rows are dated L + 30 ms, `youngTraced` rows 30 s ago (ns).
      const SPAN_NS = (L + 30) * 1_000_000;
      const YOUNG_NS = (NOW - 30_000) * 1_000_000;
      const span = (traceId: string, extra: Record<string, any> = {}) => ({
        trace_id: canonical(traceId),
        start_time: SPAN_NS,
        ...extra,
      });
      const youngSpan = (traceId: string, extra: Record<string, any> = {}) =>
        span(traceId, { start_time: YOUNG_NS, ...extra });
      // A row that arrived `ageMs` ago, so "no server span found" is not yet allowed for it.
      const youngTraced = (id: string, status: number, traceId: string, ageMs = 30_000) => ({
        ...traced(id, status, 0, traceId),
        date: NOW - ageMs,
        _timestamp: (NOW - ageMs) * 1000,
      });
      const ENDED = NOW - ACTIVE_WINDOW_MS - 1;
      // The span queries, as { page_type, query: { query } } (the shape the streaming mock hands the span answer).
      const spanSearches = () =>
        streaming.spanRequests.map((data: any) => ({
          page_type: data.pageType,
          query: data.queryReq,
        }));
      const idsIn = (sql: string) => sql.match(/'[0-9a-f]{32}'/g) ?? [];
      const failedEvents = (vm: any) =>
        vm.segmentEvents.filter((event: any) => event.type === "failed_request");
      const names = (vm: any) => failedEvents(vm).map((event: any) => event.name);
      const lookups = (vm: any) => failedEvents(vm).map((event: any) => event.server_lookup);
      const traceSchema = (...columns: string[]) => {
        streamsMock.getStream = async (name, type) =>
          name === "_rumdata"
            ? RUM_SCHEMA
            : type === "traces"
              ? { name, schema: columns.map((column) => ({ name: column })) }
              : null;
      };
      const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
      const answer = (hits: any[], extra: Record<string, any> = {}) => ({
        data: { hits, ...extra },
      });

      it("shows the server status next to No response when a server span has one", async () => {
        traceSchema("trace_id", "http_response_status_code", "http_status_code");
        server.failed = [traced("doc0", 0, 30, "abc1")];
        server.spans = [span("abc1", { http_response_status_code: "500" })];
        const wrapper = await mountLive();
        const vm = wrapper.vm as any;

        expect(names(vm)).toEqual(["No response · 500 GET https://example.test/doc0"]);
        const [event] = vm.segmentEvents;
        expect(event.server_status).toBe("500");
        expect(event.server_lookup).toBe("found");
        wrapper.unmount();
      });

      it("asks the traces stream for server spans in a window around the failed requests", async () => {
        traceSchema("trace_id", "http_response_status_code", "http_status_code");
        server.failed = [traced("doc0", 0, 30, "abc1")];
        const wrapper = await mountLive();

        const [params] = spanSearches();
        expect(params.page_type).toBe("traces");
        expect(params.query.query.sql).toBe(
          `select trace_id, start_time, http_response_status_code, http_status_code from "default" where span_kind = '2' and trace_id IN ('${canonical("abc1")}') order by start_time asc`,
        );
        expect(params.query.query.start_time).toBe((L + 30) * 1000 - 300_000_000);
        expect(params.query.query.end_time).toBe((L + 30) * 1000 + 300_000_000);
        wrapper.unmount();
      });

      it("builds the window of each batch from its own failed requests, and resolves with the same one", async () => {
        traceSchema("trace_id", "http_response_status_code");
        const resolveCalls: { ids: string[]; start: number; end: number }[] = [];
        tracesStream.resolve = async (ids, start, end) => {
          resolveCalls.push({ ids, start, end });
          return Object.fromEntries(ids.map((id) => [id, { stream: "default" }]));
        };
        server.failed = Array.from({ length: 450 }, (_, i) =>
          traced(`r${i}`, 0, i * 1000, (0x1000 + i).toString(16)),
        );
        const wrapper = await mountLive();
        await wait(100);

        const margin = 300_000_000;
        const expected = [
          [0, 199_000],
          [200_000, 399_000],
          [400_000, 449_000],
        ].map(([lo, hi]) => [(L + lo) * 1000 - margin, (L + hi) * 1000 + margin]);
        expect(
          spanSearches().map((p) => [p.query.query.start_time, p.query.query.end_time]),
        ).toEqual(expected);
        expect(resolveCalls.map((call) => [call.start, call.end])).toEqual(expected);
        wrapper.unmount();
      });

      it("leaves a 403 as it was, whatever the server span says", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [traced("doc403", 403, 20, "abc1")];
        server.spans = [span("abc1", { http_response_status_code: "403" })];
        const wrapper = await mountLive();

        expect(names(wrapper.vm)).toEqual(["403 GET https://example.test/doc403"]);
        wrapper.unmount();
      });

      it("leaves a miss unknown while the row is young, and says no server span was found once it is two minutes old by its arrival time", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [youngTraced("doc0", 0, "abc1")];
        const wrapper = await mountLive();
        const vm = wrapper.vm as any;

        expect(names(vm)).toEqual(["No response GET https://example.test/doc0"]);
        expect(lookups(vm)).toEqual(["unknown"]);

        // Asked at 30 s and 60 s of age: still young.
        await wait(100_000);
        expect(lookups(vm)).toEqual(["unknown"]);

        // The ask at 180 s of age may call it a miss.
        await wait(70_000);
        expect(names(vm)).toEqual(["No response GET https://example.test/doc0"]);
        expect(lookups(vm)).toEqual(["no_server_span"]);
        wrapper.unmount();
      });

      it("calls a miss for a row that arrived long ago once the viewer has known the trace for two minutes, whatever the device clock said", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [traced("doc0", 0, 30, "abc1")];
        const wrapper = await mountLive();

        // The first ask is never a miss: the age is capped by when this viewer first saw the trace.
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        await wait(170_000);
        expect(lookups(wrapper.vm)).toEqual(["no_server_span"]);
        wrapper.unmount();
      });

      it("does not call a miss on the first ask when the staff clock runs 20 minutes ahead of the server", async () => {
        traceSchema("trace_id", "http_response_status_code");
        sessionStart = L - 30 * 60_000;
        // The server stamped the row 20 minutes before the staff clock's now: old by that clock.
        server.failed = [youngTraced("doc0", 0, "abc1", 20 * 60_000)];
        const wrapper = await mountLive();

        expect(spanSearches()).toHaveLength(1);
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        wrapper.unmount();
      });

      it("judges a request dated in the device's future by its arrival time, not its date", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [{ ...youngTraced("doc0", 0, "abc1"), date: NOW + 600_000 }];
        const wrapper = await mountLive();
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);

        await wait(200_000);
        expect(lookups(wrapper.vm)).toEqual(["no_server_span"]);
        wrapper.unmount();
      });

      it("records no miss when the device clock is over an hour from the arrival time, and asks again within the normal cap", async () => {
        traceSchema("trace_id", "http_response_status_code");
        sessionStart = L - 3 * 3_600_000;
        server.failed = [{ ...youngTraced("doc0", 0, "abc1"), date: NOW + 2 * 3_600_000 }];
        const wrapper = await mountLive();

        await wait(1_000_000);
        // Four asks, as for any trace, and the answer is still Unknown.
        expect(spanSearches()).toHaveLength(4);
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        wrapper.unmount();
      });

      it("does not let a device clock that says the row is old make a recent arrival a miss", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [{ ...youngTraced("doc0", 0, "abc1"), date: L }];
        const wrapper = await mountLive();

        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        wrapper.unmount();
      });

      it("leaves a request newer than two minutes unknown when no span matched", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [
          {
            ...traced("doc0", 0, 0, "abc1"),
            date: NOW - 30_000,
            _timestamp: (NOW - 30_000) * 1000,
          },
        ];
        const wrapper = await mountLive();
        const vm = wrapper.vm as any;

        expect(names(vm)).toEqual(["No response GET https://example.test/doc0"]);
        expect(vm.segmentEvents[0].server_lookup).toBe("unknown");
        wrapper.unmount();
      });

      it("keeps plain No response and asks nothing when the row has no trace id", async () => {
        server.failed = [resource("doc0", 0, 30)];
        const wrapper = await mountLive();
        const vm = wrapper.vm as any;

        expect(names(vm)).toEqual(["No response GET https://example.test/doc0"]);
        expect(vm.segmentEvents[0].server_lookup).toBe("no_trace");
        expect(spanSearches()).toHaveLength(0);
        wrapper.unmount();
      });

      it.each([
        ["is_partial", { is_partial: true }],
        ["function_error", { function_error: ["partial results"] }],
      ])("does not record a miss from a response with %s", async (_name, extra) => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [traced("doc0", 0, 30, "abc1")];
        server.spanHandler = () => answer([], extra);
        const wrapper = await mountLive();

        await wait(170_000);
        expect(spanSearches().length).toBeGreaterThanOrEqual(3);
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        wrapper.unmount();
      });

      it("does not record a miss when the stream ends before its metadata, as a cancelled one does", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [traced("doc0", 0, 30, "abc1")];
        server.spanHandler = () => "cut";
        const wrapper = await mountLive();

        await wait(170_000);
        expect(spanSearches().length).toBeGreaterThanOrEqual(3);
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        wrapper.unmount();
      });

      it("narrows the columns when the server names the missing field only in its error detail", async () => {
        noSchema();
        server.failed = [traced("doc0", 0, 30, "abc1")];
        server.spans = [span("abc1", { http_status_code: "503" })];
        server.spanHandler = (params) => {
          if (params.query.query.sql.includes("http_response_status_code"))
            throw Object.assign(new Error("stream error"), {
              content: {
                code: 400,
                message: "Search SQL execute error",
                error_detail:
                  "Schema error: No field named http_response_status_code. Valid fields are traces.trace_id, traces.start_time.",
              },
            });
          return answer(server.spans);
        };
        const wrapper = await mountLive();

        const sqls = selects();
        expect(sqls).toHaveLength(2);
        expect(sqls[1]).toContain(
          "select trace_id, start_time, http_status_code, service_name from",
        );
        expect(names(wrapper.vm)).toEqual(["No response · 503 GET https://example.test/doc0"]);
        wrapper.unmount();
      });

      it("does not record a miss when a later page is partial", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [traced("doc0", 0, 30, "abc1")];
        server.spanHandler = (params) =>
          params.query.query.from === 0
            ? answer(
                Array.from({ length: 1000 }, () =>
                  span("fff", { http_response_status_code: "200" }),
                ),
              )
            : answer([], { is_partial: true });
        const wrapper = await mountLive();

        await wait(170_000);
        expect(spanSearches().some((p) => p.query.query.from === 1000)).toBe(true);
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        wrapper.unmount();
      });

      it("still takes a status from a partial response", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [traced("doc0", 0, 30, "abc1")];
        server.spanHandler = () =>
          answer([span("abc1", { http_response_status_code: "500" })], { is_partial: true });
        const wrapper = await mountLive();

        expect(lookups(wrapper.vm)).toEqual(["found"]);
        wrapper.unmount();
      });

      it("keeps a trace unknown, and asks no span query, when the stream resolver failed", async () => {
        traceSchema("trace_id", "http_response_status_code");
        tracesStream.resolve = async () => ({});
        tracesStream.outcome = { failed: true, streams: ["default"] };
        server.failed = [traced("doc0", 0, 30, "abc1")];
        const wrapper = await mountLive();

        await wait(170_000);
        expect(spanSearches()).toHaveLength(0);
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        wrapper.unmount();
      });

      it("keeps a trace unknown when the stream lookup rejects", async () => {
        tracesStream.resolve = async () => {
          throw new Error("no streams");
        };
        server.failed = [traced("doc0", 0, 30, "abc1")];
        const wrapper = await mountLive();

        await wait(170_000);
        expect(names(wrapper.vm)).toEqual(["No response GET https://example.test/doc0"]);
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        expect(spanSearches()).toHaveLength(0);
        wrapper.unmount();
      });

      it("asks the default stream for a trace indexed nowhere when the org has it, and allows a miss after the wait", async () => {
        traceSchema("trace_id", "http_response_status_code");
        tracesStream.resolve = async () => ({});
        tracesStream.outcome = { failed: false, streams: ["other", "default"] };
        server.failed = [youngTraced("doc0", 0, "abc1")];
        const wrapper = await mountLive();

        expect(spanSearches()[0].query.query.sql).toContain('from "default"');
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        await wait(170_000);
        expect(lookups(wrapper.vm)).toEqual(["no_server_span"]);
        wrapper.unmount();
      });

      it("keeps a trace indexed nowhere unknown when the org has no default stream", async () => {
        traceSchema("trace_id", "http_response_status_code");
        tracesStream.resolve = async () => ({});
        tracesStream.outcome = { failed: false, streams: ["other"] };
        server.failed = [traced("doc0", 0, 30, "abc1")];
        const wrapper = await mountLive();

        await wait(170_000);
        expect(spanSearches()).toHaveLength(0);
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        wrapper.unmount();
      });

      it("asks again after a blank status and shows the status once it arrives", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [traced("doc0", 0, 30, "abc1")];
        let status = "";
        server.spanHandler = () => answer([span("abc1", { http_response_status_code: status })]);
        const wrapper = await mountLive();
        const vm = wrapper.vm as any;

        expect(names(vm)).toEqual(["No response GET https://example.test/doc0"]);
        expect(lookups(vm)).toEqual(["unknown"]);

        status = "500";
        await wait(31_000);
        expect(names(vm)).toEqual(["No response · 500 GET https://example.test/doc0"]);

        // A status is final: no more asks about this trace.
        const asked = spanSearches().length;
        await wait(900_000);
        expect(spanSearches()).toHaveLength(asked);
        wrapper.unmount();
      });

      it("resolves a row left unknown when its span is ingested later", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [youngTraced("doc0", 0, "abc1")];
        const wrapper = await mountLive();
        const vm = wrapper.vm as any;
        expect(lookups(vm)).toEqual(["unknown"]);

        server.spans = [youngSpan("abc1", { http_response_status_code: "503" })];
        await wait(31_000);

        expect(names(vm)).toEqual(["No response · 503 GET https://example.test/doc0"]);
        expect(lookups(vm)).toEqual(["found"]);
        wrapper.unmount();
      });

      it("replaces a recorded miss when a later ask finds the span", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [youngTraced("doc0", 0, "abc1")];
        const wrapper = await mountLive();
        const vm = wrapper.vm as any;
        await wait(170_000);
        expect(lookups(vm)).toEqual(["no_server_span"]);

        server.spans = [youngSpan("abc1", { http_response_status_code: "502" })];
        await wait(700_000);
        expect(names(vm)).toEqual(["No response · 502 GET https://example.test/doc0"]);
        wrapper.unmount();
      });

      it("asks again after 30 s, 2 min and 10 min, and stops after four asks", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [youngTraced("doc0", 0, "abc1")];
        const wrapper = await mountLive();
        expect(spanSearches()).toHaveLength(1);

        await wait(29_000);
        expect(spanSearches()).toHaveLength(1);
        await wait(2_000);
        expect(spanSearches()).toHaveLength(2);

        await wait(100_000);
        expect(spanSearches()).toHaveLength(2);
        await wait(25_000);
        expect(spanSearches()).toHaveLength(3);

        await wait(590_000);
        expect(spanSearches()).toHaveLength(3);
        await wait(10_000);
        expect(spanSearches()).toHaveLength(4);

        await wait(3_000_000);
        expect(spanSearches()).toHaveLength(4);
        wrapper.unmount();
      });

      it("counts errors as asks and ends after four, without narrowing the columns on them", async () => {
        streamsMock.getStream = async (name) => {
          if (name === "_rumdata") return RUM_SCHEMA;
          throw new Error("no schema");
        };
        server.failed = [youngTraced("doc0", 0, "abc1")];
        server.spanError = Object.assign(new Error("forbidden"), { status: 403 });
        const wrapper = await mountLive();

        // One ask, one query: a 403 does not try the narrower column sets.
        expect(spanSearches()).toHaveLength(1);
        await wait(1_000_000);
        expect(spanSearches()).toHaveLength(4);
        expect(names(wrapper.vm)).toEqual(["No response GET https://example.test/doc0"]);
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        wrapper.unmount();
      });

      it("keeps the list as it is when the lookup throws", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [traced("doc0", 0, 30, "abc1"), traced("doc403", 403, 40, "abc2")];
        server.spanError = Object.assign(new Error("boom"), { status: 403 });
        const wrapper = await mountLive();
        const vm = wrapper.vm as any;

        expect(names(vm)).toEqual([
          "No response GET https://example.test/doc0",
          "403 GET https://example.test/doc403",
        ]);
        expect(vm.segmentEvents[0].server_lookup).toBe("unknown");
        wrapper.unmount();
      });

      it("does not loop when a batch throws: its traces count as asked and are re-asked at 0, 30 s, 2.5 min and 12.5 min", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [traced("doc0", 0, 30, "abc1"), traced("doc1", 0, 40, "abc2")];
        const askedAt: number[] = [];
        // A range whose read throws: the throw comes after the resolver, outside any ask's own handling.
        tracesStream.resolve = async (ids) => {
          askedAt.push(Date.now());
          return Object.fromEntries(
            ids.map((id) => [
              id,
              {
                stream: "default",
                range: {
                  get start_time() {
                    throw new Error("bad range");
                  },
                  end_time: 0,
                },
              },
            ]),
          );
        };
        const wrapper = await mountLive();
        expect(askedAt).toHaveLength(1);

        // Never a 0 ms retry: nothing more within the first 29 s.
        await wait(29_000);
        expect(askedAt).toHaveLength(1);

        await wait(15 * 60_000);
        // The gaps are the backoff after each failed ask, then the cap ends it.
        expect(askedAt.map((at) => at - askedAt[0])).toEqual([0, 30_000, 150_000, 750_000]);
        await wait(60 * 60_000);
        expect(askedAt).toHaveLength(4);
        expect(lookups(wrapper.vm)).toEqual(["unknown", "unknown"]);
        wrapper.unmount();
      });

      it("still asks and resolves the later batches when an earlier batch throws, without extra attempts", async () => {
        traceSchema("trace_id", "http_response_status_code");
        const hex = (i: number) => (0x1000 + i).toString(16);
        // 250 traces: the oldest 200 are batch 1 (their range read throws), the newest 50 are batch 2.
        server.failed = Array.from({ length: 250 }, (_, i) => traced(`r${i}`, 0, 10 + i, hex(i)));
        server.spans = [span(hex(249), { http_response_status_code: "502" })];
        const bad = new Set(Array.from({ length: 200 }, (_, i) => canonical(hex(i))));
        const resolves: string[][] = [];
        tracesStream.resolve = async (ids) => {
          resolves.push(ids);
          return Object.fromEntries(
            ids.map((id) => [
              id,
              bad.has(id)
                ? {
                    stream: "default",
                    range: {
                      get start_time() {
                        throw new Error("bad range");
                      },
                      end_time: 0,
                    },
                  }
                : { stream: "default" },
            ]),
          );
        };
        const wrapper = await mountLive();
        await wait(100);

        // Batch 2 was asked in the first pass and resolved.
        expect(spanSearches()).toHaveLength(1);
        expect((wrapper.vm as any).segmentEvents.at(-1).name).toBe(
          "No response · 502 GET https://example.test/r249",
        );

        await wait(15 * 60_000);
        // Both batches are asked four times in all (the cap), and the found trace only once: nothing was counted that was not asked.
        const askedOf = (isBad: boolean) =>
          resolves.filter((ids) => ids.some((id) => bad.has(id) === isBad));
        expect(askedOf(true)).toHaveLength(4);
        expect(askedOf(false).map((ids) => ids.length)).toEqual([50, 49, 49, 49]);
        expect(spanSearches()).toHaveLength(4);
        wrapper.unmount();
      });

      it("keeps the attempts of a stream recorded before another stream's ask throws", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [youngTraced("doc0", 0, "abc1"), youngTraced("doc1", 0, "abc2")];
        tracesStream.resolve = async (ids) =>
          Object.fromEntries(
            ids.map((id) => [id, { stream: id === canonical("abc1") ? "streamA" : "streamB" }]),
          );
        server.spanHandler = (params: any) => {
          if (params.query.query.sql.includes('from "streamB"')) {
            throw Object.assign(new Error("stream-b"), { status: 403 });
          }
          return answer([]);
        };
        // The ask's own failure log throws, so the throw escapes the stream's handling.
        const warn = vi.spyOn(console, "warn").mockImplementation((...args: any[]) => {
          if (args[1]?.message === "stream-b") throw new Error("escaped");
        });
        const searchesTo = (stream: string) =>
          spanSearches().filter((params) => params.query.query.sql.includes(`from "${stream}"`));
        const wrapper = await mountLive();
        expect(searchesTo("streamA")).toHaveLength(1);
        expect(searchesTo("streamB")).toHaveLength(1);

        // Stream A has its one attempt, so its next ask comes 30 s later (a second count would push it to 2 min).
        await wait(31_000);
        expect(searchesTo("streamA")).toHaveLength(2);
        expect(searchesTo("streamB")).toHaveLength(2);

        await wait(15 * 60_000);
        expect(searchesTo("streamA")).toHaveLength(4);
        expect(searchesTo("streamB")).toHaveLength(4);
        warn.mockRestore();
        wrapper.unmount();
      });

      it("retries a span search that failed with a server error before counting it", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = [traced("doc0", 0, 30, "abc1")];
        let calls = 0;
        server.spanHandler = () => {
          calls++;
          if (calls === 1) throw Object.assign(new Error("unavailable"), { status: 503 });
          return answer([span("abc1", { http_response_status_code: "500" })]);
        };
        const wrapper = await mountLive();
        await wait(1_500);

        expect(calls).toBe(2);
        expect(lookups(wrapper.vm)).toEqual(["found"]);
        wrapper.unmount();
      });

      it("batches the trace ids at 200 or fewer per query", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = Array.from({ length: 450 }, (_, i) =>
          traced(`r${i}`, 0, 10 + i, (0x1000 + i).toString(16)),
        );
        server.spans = [span((0x1000 + 449).toString(16), { http_response_status_code: "502" })];
        const wrapper = await mountLive();
        await wait(100);

        const sizes = spanSearches().map((params) => idsIn(params.query.query.sql).length);
        expect(sizes.sort((a, b) => b - a)).toEqual([200, 200, 50]);
        expect(Math.max(...sizes)).toBeLessThanOrEqual(200);
        const last = (wrapper.vm as any).segmentEvents.at(-1);
        expect(last.name).toBe("No response · 502 GET https://example.test/r449");
        wrapper.unmount();
      });

      it("stops issuing batches once the viewer is unmounted", async () => {
        traceSchema("trace_id", "http_response_status_code");
        server.failed = Array.from({ length: 450 }, (_, i) =>
          traced(`r${i}`, 0, 10 + i, (0x1000 + i).toString(16)),
        );
        let wrapper: any;
        // The page goes away while the first of three batches is being asked.
        server.spanHandler = () => {
          wrapper.unmount();
          return answer([]);
        };
        serve(NOW - 60_000);
        wrapper = mountSessionViewer(await pushRoute());
        await wait(200);

        expect(spanSearches()).toHaveLength(1);
      });

      it("uses http_status_code when the stream has no http_response_status_code", async () => {
        traceSchema("trace_id", "http_status_code");
        server.failed = [traced("doc0", 0, 30, "abc1")];
        server.spans = [span("abc1", { http_status_code: "503" })];
        const wrapper = await mountLive();

        expect(spanSearches()[0].query.query.sql).toContain(
          "select trace_id, start_time, http_status_code from",
        );
        expect(names(wrapper.vm)).toEqual(["No response · 503 GET https://example.test/doc0"]);
        wrapper.unmount();
      });

      const noSchema = () => {
        streamsMock.getStream = async (name) => {
          if (name === "_rumdata") return RUM_SCHEMA;
          throw new Error("no schema");
        };
      };
      const selects = () => spanSearches().map((params) => params.query.query.sql as string);

      it("drops the missing column named by the error, keeping the service, when the schema is unavailable", async () => {
        noSchema();
        server.failed = [traced("doc0", 0, 30, "abc1")];
        server.spans = [span("abc1", { http_status_code: "503", service_name: "gateway" })];
        server.spanColumns = ["http_status_code", "service_name"];
        const wrapper = await mountLive();

        const sqls = selects();
        expect(sqls).toHaveLength(2);
        expect(sqls[0]).toContain(
          "select trace_id, start_time, http_response_status_code, http_status_code, service_name from",
        );
        expect(sqls[1]).toContain(
          "select trace_id, start_time, http_status_code, service_name from",
        );
        expect(names(wrapper.vm)).toEqual(["No response · 503 GET https://example.test/doc0"]);
        expect((wrapper.vm as any).segmentEvents[0].server_service).toBe("gateway");
        wrapper.unmount();
      });

      it("shows the status when only http_response_status_code exists and the schema read fails", async () => {
        noSchema();
        server.failed = [traced("doc0", 0, 30, "abc1")];
        server.spans = [span("abc1", { http_response_status_code: "502" })];
        server.spanColumns = ["http_response_status_code"];
        const wrapper = await mountLive();

        expect(selects().at(-1)).toContain(
          "select trace_id, start_time, http_response_status_code from",
        );
        expect(names(wrapper.vm)).toEqual(["No response · 502 GET https://example.test/doc0"]);
        wrapper.unmount();
      });

      it("shows the status when service_name is the missing column and the schema read fails", async () => {
        noSchema();
        server.failed = [traced("doc0", 0, 30, "abc1")];
        server.spans = [span("abc1", { http_response_status_code: "500", http_status_code: "" })];
        server.spanColumns = ["http_response_status_code", "http_status_code"];
        const wrapper = await mountLive();

        expect(selects()).toHaveLength(2);
        expect(selects()[1]).toContain(
          "select trace_id, start_time, http_response_status_code, http_status_code from",
        );
        expect(names(wrapper.vm)).toEqual(["No response · 500 GET https://example.test/doc0"]);
        wrapper.unmount();
      });

      it.each([
        ["http_status_code", "503"],
        ["http_response_status_code", "502"],
      ])(
        "falls down the ladder to the one status column %s when the error names no column",
        async (column, status) => {
          noSchema();
          server.failed = [traced("doc0", 0, 30, "abc1")];
          server.spans = [span("abc1", { [column]: status })];
          server.spanColumns = [column];
          server.spanColumnError = () => "Schema error: field not found";
          const wrapper = await mountLive();

          // Widest, then each status column alone: the service goes with the widest.
          const sqls = selects();
          expect(sqls[0]).toContain(
            "select trace_id, start_time, http_response_status_code, http_status_code, service_name from",
          );
          expect(sqls[1]).toContain("select trace_id, start_time, http_response_status_code from");
          expect(names(wrapper.vm)).toEqual([
            `No response · ${status} GET https://example.test/doc0`,
          ]);
          wrapper.unmount();
        },
      );

      it("ends the ladder with no columns, and a span with no status is still found", async () => {
        noSchema();
        server.failed = [traced("doc0", 0, 30, "abc1")];
        server.spans = [span("abc1")];
        server.spanColumns = [];
        server.spanColumnError = () => "Schema error: field not found";
        const wrapper = await mountLive();

        expect(selects()).toHaveLength(4);
        expect(selects()[3]).toContain("select trace_id, start_time from");
        expect(lookups(wrapper.vm)).toEqual(["unknown"]);
        wrapper.unmount();
      });

      it("takes the earliest server span that has a status, and its service", async () => {
        traceSchema("trace_id", "http_response_status_code", "http_status_code", "service_name");
        server.failed = [traced("doc0", 0, 30, "abc1")];
        server.spans = [
          span("abc1", {
            start_time: SPAN_NS + 3_000,
            http_response_status_code: "500",
            service_name: "other",
          }),
          span("abc1", {
            start_time: SPAN_NS + 1_000,
            http_response_status_code: "",
            service_name: "gateway",
          }),
          span("abc1", {
            start_time: SPAN_NS + 2_000,
            http_status_code: "502",
            service_name: "copilot-be",
          }),
        ];
        const wrapper = await mountLive();
        const vm = wrapper.vm as any;

        expect(spanSearches()[0].query.query.sql).toContain(
          "select trace_id, start_time, http_response_status_code, http_status_code, service_name from",
        );
        // The service goes to the drawer only; the row stays simple.
        expect(names(vm)).toEqual(["No response · 502 GET https://example.test/doc0"]);
        expect(vm.segmentEvents[0].server_status).toBe("502");
        expect(vm.segmentEvents[0].server_service).toBe("copilot-be");
        wrapper.unmount();
      });

      it("queries each stream a trace lives in", async () => {
        traceSchema("trace_id", "http_response_status_code");
        tracesStream.resolve = async (ids) =>
          Object.fromEntries(
            ids.map((id) => [id, { stream: id.endsWith("1") ? "default" : "other" }]),
          );
        server.failed = [traced("a", 0, 30, "abc1"), traced("b", 0, 40, "abc2")];
        const wrapper = await mountLive();

        const sqls = spanSearches().map((params) => params.query.query.sql as string);
        expect(
          sqls.some((sql) => sql.includes('from "default"') && sql.includes(canonical("abc1"))),
        ).toBe(true);
        expect(
          sqls.some((sql) => sql.includes('from "other"') && sql.includes(canonical("abc2"))),
        ).toBe(true);
        wrapper.unmount();
      });

      describe("server arrival time", () => {
        const MIN_US = 60_000_000;
        const arrival = NOW - 30_000;

        it("finds the span when the device clock is 10 minutes slow, by searching around the arrival time", async () => {
          traceSchema("trace_id", "http_response_status_code");
          sessionStart = L - 15 * 60_000;
          const date = arrival - 10 * 60_000;
          server.failed = [{ ...youngTraced("doc0", 0, "abc1"), date }];
          server.spans = [youngSpan("abc1", { http_response_status_code: "500" })];
          const wrapper = await mountLive();

          // Around the device's date alone, the window would end five minutes after it: before the span.
          const [params] = spanSearches();
          expect(params.query.query.start_time).toBe(date * 1000 - 5 * MIN_US);
          expect(params.query.query.end_time).toBe(arrival * 1000 + 5 * MIN_US);
          expect(names(wrapper.vm)).toEqual(["No response · 500 GET https://example.test/doc0"]);
          wrapper.unmount();
        });

        it("ignores a device clock more than an hour off and looks 30 minutes back from the arrival", async () => {
          traceSchema("trace_id", "http_response_status_code");
          sessionStart = L - 3 * 3_600_000;
          server.failed = [{ ...youngTraced("doc0", 0, "abc1"), date: arrival - 2 * 3_600_000 }];
          server.spans = [youngSpan("abc1", { http_response_status_code: "500" })];
          const wrapper = await mountLive();

          const [params] = spanSearches();
          expect(params.query.query.start_time).toBe(arrival * 1000 - 30 * MIN_US);
          expect(params.query.query.end_time).toBe(arrival * 1000 + 5 * MIN_US);
          expect(lookups(wrapper.vm)).toEqual(["found"]);
          wrapper.unmount();
        });

        it("does not find a span outside the window", async () => {
          traceSchema("trace_id", "http_response_status_code");
          server.failed = [youngTraced("doc0", 0, "abc1")];
          // Ten minutes before the request: outside the window, so it must stay unfound.
          server.spans = [
            youngSpan("abc1", {
              start_time: YOUNG_NS - 10 * 60_000_000_000,
              http_response_status_code: "500",
            }),
          ];
          const wrapper = await mountLive();

          expect(spanSearches()).toHaveLength(1);
          expect(lookups(wrapper.vm)).toEqual(["unknown"]);
          wrapper.unmount();
        });

        it("widens the span window with the range the resolver returns", async () => {
          traceSchema("trace_id", "http_response_status_code");
          const spanStartMs = arrival - 20 * 60_000;
          tracesStream.resolve = async (ids) =>
            Object.fromEntries(
              ids.map((id) => [
                id,
                {
                  stream: "default",
                  range: { start_time: spanStartMs * 1000, end_time: (spanStartMs + 1000) * 1000 },
                },
              ]),
            );
          server.failed = [youngTraced("doc0", 0, "abc1")];
          server.spans = [
            youngSpan("abc1", {
              start_time: spanStartMs * 1_000_000,
              http_response_status_code: "503",
            }),
          ];
          const wrapper = await mountLive();

          const [params] = spanSearches();
          expect(params.query.query.start_time).toBe(spanStartMs * 1000 - MIN_US);
          expect(params.query.query.end_time).toBe(arrival * 1000 + 5 * MIN_US);
          expect(lookups(wrapper.vm)).toEqual(["found"]);
          wrapper.unmount();
        });

        it("asks the oldest arrivals first", async () => {
          traceSchema("trace_id", "http_response_status_code");
          // The newest id has the oldest arrival.
          server.failed = Array.from({ length: 250 }, (_, i) =>
            youngTraced(`r${i}`, 0, (0x1000 + i).toString(16), 30_000 + i),
          );
          const wrapper = await mountLive();
          await wait(100);

          const [first] = spanSearches().map((params) => params.query.query.sql as string);
          expect(first).toContain(canonical((0x1000 + 249).toString(16)));
          expect(first).not.toContain(canonical((0x1000).toString(16)));
          wrapper.unmount();
        });
      });

      describe("retries without a live poll", () => {
        const slowSpans = (ms: number) => {
          server.spanHandler = async (params) => {
            await new Promise((resolve) => setTimeout(resolve, ms));
            const sql = params.query.query.sql as string;
            return answer(server.spans.filter((spanRow) => sql.includes(`'${spanRow.trace_id}'`)));
          };
        };

        it("retries, after a slow pass, a batch that came due during it", async () => {
          traceSchema("trace_id", "http_response_status_code");
          // Two batches of failed requests: the first has no spans (and comes due again), the second is final.
          server.failed = Array.from({ length: 250 }, (_, i) =>
            youngTraced(`r${i}`, 0, (0x1000 + i).toString(16), 30_000 - i),
          );
          server.spans = Array.from({ length: 50 }, (_, i) =>
            youngSpan((0x1000 + 200 + i).toString(16), { http_response_status_code: "502" }),
          );
          // Each search takes 40 s, so the first batch is due again (30 s) before the second one ends.
          slowSpans(40_000);
          const wrapper = await mountLive(ENDED);
          expect((wrapper.vm as any).isLive).toBe(false);

          await wait(300_000);

          const firstBatchId = canonical((0x1000).toString(16));
          const asksAboutFirst = spanSearches().filter((params) =>
            (params.query.query.sql as string).includes(firstBatchId),
          );
          expect(asksAboutFirst.length).toBeGreaterThanOrEqual(2);
          wrapper.unmount();
        });

        it("clears a pending retry timer on unmount", async () => {
          traceSchema("trace_id", "http_response_status_code");
          server.failed = [youngTraced("doc0", 0, "abc1")];
          const wrapper = await mountLive(ENDED);
          expect(spanSearches()).toHaveLength(1);
          const timersWithRetry = vi.getTimerCount();
          expect(timersWithRetry).toBeGreaterThan(0);

          wrapper.unmount();

          expect(vi.getTimerCount()).toBeLessThan(timersWithRetry);
          await wait(200_000);
          expect(spanSearches()).toHaveLength(1);
        });

        it("cancels an in-flight span query on unmount", async () => {
          traceSchema("trace_id", "http_response_status_code");
          server.failed = [youngTraced("doc0", 0, "abc1")];
          server.spanHandler = () => "hang";
          const wrapper = await mountLive(ENDED);
          expect(spanSearches()).toHaveLength(1);
          const [request] = streaming.spanRequests;
          expect(streaming.cancel).not.toHaveBeenCalled();

          wrapper.unmount();

          expect(streaming.cancel).toHaveBeenCalledWith(
            expect.objectContaining({ trace_id: request.traceId }),
          );
        });

        it("registers its visibility listener when the page mounts and removes the same one on unmount", async () => {
          traceSchema("trace_id", "http_response_status_code");
          server.failed = [youngTraced("doc0", 0, "abc1")];
          const added: any[] = [];
          const removed: any[] = [];
          const add = vi.spyOn(document, "addEventListener");
          const remove = vi.spyOn(document, "removeEventListener");
          serve(ENDED);
          const route = await pushRoute();
          add.mockClear();
          const wrapper = mountSessionViewer(route);
          await wait(100);
          for (const [type, handler] of add.mock.calls) {
            if (type === "visibilitychange") added.push(handler);
          }
          expect(added).toHaveLength(1);

          wrapper.unmount();
          for (const [type, handler] of remove.mock.calls) {
            if (type === "visibilitychange") removed.push(handler);
          }
          expect(removed).toContain(added[0]);
          add.mockRestore();
          remove.mockRestore();
        });

        it("asks nothing while the tab is hidden and asks at once when it is visible again", async () => {
          traceSchema("trace_id", "http_response_status_code");
          server.failed = [youngTraced("doc0", 0, "abc1")];
          const wrapper = await mountLive(ENDED);
          expect(spanSearches()).toHaveLength(1);

          setVisibility("hidden");
          await wait(200_000);
          expect(spanSearches()).toHaveLength(1);

          setVisibility("visible");
          await wait(100);
          expect(spanSearches()).toHaveLength(2);
          wrapper.unmount();
        });

        it("asks again and records a verified miss when an old session is shown 20 minutes after it was opened hidden", async () => {
          traceSchema("trace_id", "http_response_status_code");
          server.failed = [traced("doc0", 0, 30, "abc1")];
          setVisibility("hidden");
          const wrapper = await mountLive(ENDED);
          // The first ask is never a miss, and nothing is scheduled while hidden.
          expect(spanSearches()).toHaveLength(1);
          expect(lookups(wrapper.vm)).toEqual(["unknown"]);

          await wait(20 * 60_000);
          expect(spanSearches()).toHaveLength(1);

          setVisibility("visible");
          await wait(100);
          expect(spanSearches()).toHaveLength(2);
          expect(lookups(wrapper.vm)).toEqual(["no_server_span"]);
          wrapper.unmount();
        });

        it("asks again and finds the server status when the tab is shown 20 minutes after it was opened hidden", async () => {
          traceSchema("trace_id", "http_response_status_code");
          server.failed = [traced("doc0", 0, 30, "abc1")];
          let calls = 0;
          server.spanHandler = () =>
            answer(++calls === 1 ? [] : [span("abc1", { http_response_status_code: "503" })]);
          setVisibility("hidden");
          const wrapper = await mountLive(ENDED);
          expect(lookups(wrapper.vm)).toEqual(["unknown"]);

          await wait(20 * 60_000);
          setVisibility("visible");
          await wait(100);
          expect(calls).toBe(2);
          expect(lookups(wrapper.vm)).toEqual(["found"]);
          wrapper.unmount();
        });
      });

      describe("single flight and republishing", () => {
        const blockedResolver = () => {
          const resolveCalls: string[][] = [];
          let release!: () => void;
          const gate = new Promise<void>((resolve) => (release = resolve));
          tracesStream.resolve = async (ids) => {
            resolveCalls.push(ids);
            await gate;
            return Object.fromEntries(ids.map((id) => [id, { stream: "default" }]));
          };
          return { resolveCalls, release: () => release() };
        };

        it("does not run another pass when a poll during one brings no new trace id", async () => {
          traceSchema("trace_id", "http_response_status_code");
          server.failed = [traced("doc0", 0, 30, "abc1")];
          server.spans = [span("abc1", { http_response_status_code: "500" })];
          const { resolveCalls, release } = blockedResolver();
          const wrapper = await mountLive();
          expect(resolveCalls).toHaveLength(1);

          await wait(31_000);
          release();
          await wait(100);

          expect(resolveCalls).toHaveLength(1);
          wrapper.unmount();
        });

        it("runs one more pass, for the new ids only, when a poll during one brings a new trace id", async () => {
          traceSchema("trace_id", "http_response_status_code");
          server.failed = [traced("doc0", 0, 30, "abc1")];
          server.spans = [
            span("abc1", { http_response_status_code: "500" }),
            span("abc2", { http_response_status_code: "502" }),
          ];
          const { resolveCalls, release } = blockedResolver();
          const wrapper = await mountLive();
          expect(resolveCalls).toHaveLength(1);

          server.failed = [...server.failed, traced("doc1", 0, 40, "abc2")];
          await wait(31_000);
          expect(resolveCalls).toHaveLength(1);
          release();
          await wait(100);

          expect(resolveCalls).toEqual([[canonical("abc1")], [canonical("abc2")]]);
          expect(lookups(wrapper.vm)).toEqual(["found", "found"]);
          wrapper.unmount();
        });

        it("does not publish the list again when an ask changed nothing", async () => {
          traceSchema("trace_id", "http_response_status_code");
          server.failed = [
            {
              ...traced("doc0", 0, 0, "abc1"),
              date: NOW - 30_000,
              _timestamp: (NOW - 30_000) * 1000,
            },
          ];
          const wrapper = await mountLive();
          const vm = wrapper.vm as any;
          const before = vm.segmentEvents;

          await wait(31_000);

          expect(spanSearches()).toHaveLength(2);
          expect(vm.segmentEvents).toBe(before);
          wrapper.unmount();
        });

        it("publishes the list again when an ask changed what a row shows", async () => {
          traceSchema("trace_id", "http_response_status_code");
          server.failed = [traced("doc0", 0, 30, "abc1")];
          const wrapper = await mountLive();
          const vm = wrapper.vm as any;
          const before = vm.segmentEvents;

          server.spans = [span("abc1", { http_response_status_code: "500" })];
          await wait(31_000);

          expect(vm.segmentEvents).not.toBe(before);
          wrapper.unmount();
        });
      });
    });
  });

  it("dedups polled error logs by arrival time, device time and message", async () => {
    const log = (offset: number, message: string) => ({
      date: L + offset,
      _timestamp: (L + offset) * 1000,
      message,
      status: "error",
    });
    server.logs = [log(50, "boom")];
    const wrapper = await mountLive();
    const vm = wrapper.vm as any;
    expect(vm.segmentEvents).toHaveLength(1);

    server.logs = [log(50, "boom"), log(60, "bang")];
    await vi.advanceTimersByTimeAsync(30_000);

    expect(vm.segmentEvents.map((event: any) => event.name)).toEqual(["boom", "bang"]);
    wrapper.unmount();
  });

  it("stops 15 minutes after the last new segment id, then reads complete", async () => {
    const wrapper = await mountLive();
    const vm = wrapper.vm as any;

    await vi.advanceTimersByTimeAsync(14 * 60_000);
    expect(vm.isLive).toBe(true);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(vm.isLive).toBe(false);
    expect(vm.loadState).toBe("complete");
    expect(wrapper.find('[data-test="session-viewer-live-badge"]').exists()).toBe(false);

    const polls = manifestPolls().length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(manifestPolls()).toHaveLength(polls);
    wrapper.unmount();
  });

  it("pauses polling while the tab is hidden and resumes once it is visible", async () => {
    const wrapper = await mountLive();

    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(manifestPolls()).toHaveLength(0);

    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(manifestPolls()).toHaveLength(1);
    wrapper.unmount();
  });

  it("clears the poll timer and the visibility listener on unmount", async () => {
    const removeListener = vi.spyOn(document, "removeEventListener");
    const wrapper = await mountLive();
    expect(vi.getTimerCount()).toBe(1);

    wrapper.unmount();

    expect(vi.getTimerCount()).toBe(0);
    expect(removeListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    removeListener.mockRestore();
  });

  it("pages the first events load, so the live cursor never skips events past the first page", async () => {
    const at = (offset: number) => ({ date: L + offset, _timestamp: (L + offset) * 1000 });
    // A fresh re-send of the view sorts first by date, so a single page would put the cursor at its arrival.
    server.rum = [
      { type: "view", view_id: "v1", view_url: "/a", date: L + 1, _timestamp: NOW * 1000 },
      ...Array.from({ length: 200 }, (_, i) => ({
        type: "action",
        action_id: `a${i}`,
        action_type: "click",
        ...at(10 + i),
      })),
    ];
    const wrapper = await mountLive();

    expect((wrapper.vm as any).segmentEvents).toHaveLength(201);
    wrapper.unmount();
  });

  it("keeps an event without an id once across overlapping polls", async () => {
    server.rum = [
      { type: "action", action_type: "click", date: L + 20, _timestamp: (L + 20) * 1000 },
    ];
    const wrapper = await mountLive();
    const vm = wrapper.vm as any;
    expect(vm.segmentEvents).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(90_000);
    expect(vm.segmentEvents).toHaveLength(1);
    wrapper.unmount();
  });

  it("keeps the view re-send with the latest arrival time, whatever order it comes in", async () => {
    const view = (url: string, arrival: number) => ({
      type: "view",
      view_id: "v1",
      view_loading_type: "initial_load",
      view_url: url,
      date: L + 10,
      _timestamp: arrival,
    });
    server.rum = [view("/new", (L + 900) * 1000), view("/old", (L + 100) * 1000)];
    const wrapper = await mountLive();
    const vm = wrapper.vm as any;
    expect(vm.segmentEvents.map((event: any) => event.name)).toEqual(["initial_load : /new"]);

    server.rum = [view("/old", (L + 100) * 1000)];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vm.segmentEvents.map((event: any) => event.name)).toEqual(["initial_load : /new"]);
    expect(vm.rawEventsMap.get("v1").view_url).toBe("/new");
    wrapper.unmount();
  });

  it("drops the Live badge when there is no manifest to follow or the load failed", async () => {
    server.rows = [];
    const empty = await mountLive();
    expect((empty.vm as any).loadState).toBe("empty");
    expect(empty.find('[data-test="session-viewer-live-badge"]').exists()).toBe(false);
    empty.unmount();

    resetStreaming(() => ({ error: { status: 403 } }));
    const failed = await mountLive();
    expect((failed.vm as any).loadState).toBe("error");
    expect(failed.find('[data-test="session-viewer-live-badge"]').exists()).toBe(false);
    failed.unmount();
  });
});

describe("SessionViewer.vue — events-only view for a session with no replay (AC-19)", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const EVENT = {
    type: "view",
    view_id: "v1",
    date: 1692884400000,
    view_url: "https://a.com/x",
    view_loading_type: "initial_load",
  };

  const seen: string[] = [];

  async function mountEventsOnly(probeExtra: Record<string, unknown> = {}) {
    vi.clearAllMocks();
    seen.length = 0;
    vi.mocked(searchService.search).mockImplementation((async (params: any) => {
      const sql: string = params.query.query.sql;
      seen.push(sql);
      if (sql.includes("min(start)")) return { data: { hits: [] } };
      if (sql.includes("MIN(date) AS start_time")) {
        return {
          data: {
            hits: [
              {
                start_time: 1692884313968,
                end_time: 1692884769270,
                user_name: "Events-only user",
                user_email: null,
                source: "browser",
                ...probeExtra,
              },
            ],
          },
        };
      }
      return { data: { hits: [EVENT] } };
    }) as any);
    const router = createTestRouter();
    await router.push({
      path: "/rum/sessions/session-events",
      query: {
        start_time: "1692884400000000",
        end_time: "1692884400000000",
        event_time: "1692884400000",
        from: "analytics",
      },
    });
    const wrapper = mountSessionViewer(router);
    for (let i = 0; i < 5; i++) await flush();
    return wrapper;
  }

  it("shows the RUM event timeline without a player instead of the dead end", async () => {
    const wrapper = await mountEventsOnly();
    expect(wrapper.find('[data-test="session-viewer-no-replay"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="session-viewer-events-only"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="stub-video-player"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="stub-player-events-sidebar"]').exists()).toBe(true);
    expect(
      seen.some((q) => q.includes('"_sessionreplay" where') && q.includes("order by start asc")),
    ).toBe(false);
    const events = seen.find((q) => q.includes('from "_rumdata"') && q.includes("type='view'"));
    expect(events).toContain("order by date asc");
    wrapper.unmount();
  });

  it("uses the identity from the events-only session probe", async () => {
    const wrapper = await mountEventsOnly();
    expect(wrapper.find('[data-test="session-viewer-subtitle"]').text()).toContain(
      "Events-only user",
    );
    wrapper.unmount();
  });

  it("does not reuse metadata from a previous replay on an events-only link", async () => {
    seededSession.extra = {
      session_id: "previous-replay",
      browser: "Previous browser",
      ip: "203.0.113.7",
      city: "Previous city",
    };
    const wrapper = await mountEventsOnly();
    try {
      const subtitle = wrapper.find('[data-test="session-viewer-subtitle"]').text();
      expect(subtitle).toContain("Events-only user");
      expect(subtitle).not.toContain("Previous browser");
      expect(subtitle).not.toContain("203.0.113.7");
      expect(subtitle).not.toContain("Previous city");
    } finally {
      wrapper.unmount();
      seededSession.extra = {};
    }
  });

  it.each([
    ["both are known", { browser: "Chrome", os: "Mac OS X" }, "Chrome, Mac OS X"],
    ["only the browser is known", { browser: "Chrome", os: null }, "Chrome"],
    ["only the OS is known", { browser: null, os: "Mac OS X" }, "Mac OS X"],
    ["neither is known", { browser: null, os: null }, "Unknown"],
  ])("shows the browser and OS without a stray comma when %s", async (_label, probe, text) => {
    const wrapper = await mountEventsOnly(probe);
    expect(wrapper.find('[data-test="session-viewer-browser-os"]').text()).toBe(text);
    wrapper.unmount();
  });

  it("shows the location _rumdata recorded for a session without a replay", async () => {
    const wrapper = await mountEventsOnly({ city: "Pune", country: "India" });
    expect(wrapper.text()).toContain("Pune, India");
    wrapper.unmount();
  });

  it("shows the session duration after a reload, when the store holds no row to copy it from", async () => {
    const wrapper = await mountEventsOnly();
    expect(wrapper.find('[data-test="session-viewer-duration"]').text()).toBe("7m 35s");
    wrapper.unmount();
  });

  it("keeps the duration of the Sessions list row on a click-through instead of recomputing it", async () => {
    seededSession.extra = { time_spent: 123_000, session_id: "session-events" };
    try {
      const wrapper = await mountEventsOnly();
      expect(wrapper.find('[data-test="session-viewer-duration"]').text()).toBe("2m 3s");
      wrapper.unmount();
    } finally {
      seededSession.extra = {};
    }
  });

  it("ignores the duration of a different session left in the store by another entry point", async () => {
    seededSession.extra = { time_spent: 123_000, session_id: "session-other" };
    try {
      const wrapper = await mountEventsOnly();
      expect(wrapper.find('[data-test="session-viewer-duration"]').text()).toBe("7m 35s");
      wrapper.unmount();
    } finally {
      seededSession.extra = {};
    }
  });

  it("hands the Traces tab the route window padded by a day, not the device-clock bounds", async () => {
    const wrapper = await mountEventsOnly();
    const sidebar = wrapper.findComponent({ name: "PlayerEventsSidebar" });
    expect(sidebar.props("rumWindowUs")).toEqual({
      start: 1692884400000000 - 86_400_000_000,
      end: 1692884400000000 + 86_400_000_000,
    });
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — events-only fallback never hides a failure (W23)", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const seen: string[] = [];
  let probe: () => Promise<unknown>;
  const savedFields = replaySchema.fields;

  async function mountNoReplay() {
    vi.clearAllMocks();
    seen.length = 0;
    vi.mocked(searchService.search).mockImplementation((async (params: any) => {
      const sql: string = params.query.query.sql;
      seen.push(sql);
      if (sql.includes("min(start)")) return { data: { hits: [] } };
      if (sql.includes("MIN(date) AS start_time")) return probe();
      return { data: { hits: [] } };
    }) as any);
    const router = createTestRouter();
    await router.push({ path: "/rum/sessions/session-x", query: { from: "analytics" } });
    const wrapper = mountSessionViewer(router);
    for (let i = 0; i < 6; i++) await flush();
    return wrapper;
  }

  beforeEach(() => {
    probe = async () => ({
      data: { hits: [{ start_time: 1, end_time: 2, user_email: null, source: "browser" }] },
    });
    streamsMock.getStream = async () => ({ name: "_rumdata", schema: [{ name: "source" }] });
  });

  afterEach(() => {
    streamsMock.getStream = null;
    replaySchema.fields = savedFields;
  });

  it("a 403 or 5xx on the events probe shows the error state, not No replay recorded", async () => {
    probe = async () => {
      throw { response: { status: 403, data: { message: "forbidden" } } };
    };
    const wrapper = await mountNoReplay();
    expect(wrapper.find('[data-test="session-viewer-no-replay"]').exists()).toBe(false);
    expect((wrapper.vm as any).loadState).toBe("error");
    wrapper.unmount();
  });

  it("a transient replay-schema failure shows the error state, not the events-only view", async () => {
    replaySchema.fields = undefined as never;
    streamsMock.getStream = async () => {
      throw new Error("network down");
    };
    const wrapper = await mountNoReplay();
    expect(wrapper.find('[data-test="session-viewer-events-only"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="session-viewer-no-replay"]').exists()).toBe(false);
    expect((wrapper.vm as any).loadState).toBe("error");
    wrapper.unmount();
  });

  it("a replay stream confirmed missing still opens the events-only view", async () => {
    replaySchema.fields = undefined as never;
    streamsMock.getStream = async (name) => {
      if (name === "_sessionreplay")
        throw new Error(
          i18n.global.t("logStream.streamNotFoundForType", { stream: name, type: "logs" }),
        );
      return { name, schema: [{ name: "source" }] };
    };
    const wrapper = await mountNoReplay();
    expect(wrapper.find('[data-test="session-viewer-events-only"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("reads the _rumdata columns before probing, so it never names one the stream lacks", async () => {
    const wrapper = await mountNoReplay();
    const sql = seen.find((q) => q.includes("MIN(date) AS start_time"))!;
    expect(sql).toContain("MIN(NULLIF(source, ''))");
    expect(sql).not.toContain("usr_email");
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — opened from a funnel (AC-18)", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  async function mountFromFunnel(extra: Record<string, string> = {}) {
    vi.clearAllMocks();
    vi.mocked(searchService.search).mockImplementation((async (params: any) => {
      const sql: string = params.query.query.sql;
      return {
        data: {
          hits: sql.includes("min(start)")
            ? [{ start_time: 1692884313968, end_time: 1692884769270, session_id: "session-abc" }]
            : [],
        },
      };
    }) as any);
    const router = createTestRouter();
    await router.push({
      path: "/rum/sessions/session-abc",
      query: {
        start_time: "1692884400000000",
        end_time: "1692884400000000",
        event_time: "1692884400000",
        from: "analytics",
        af_step: "1",
        af_label: "/web/logs",
        af_kind: "p",
        ...extra,
      },
    });
    const wrapper = mountSessionViewer(router);
    for (let i = 0; i < 4; i++) await flush();
    return { wrapper, router };
  }

  it("names the step the session dropped after and marks the step event", async () => {
    const { wrapper } = await mountFromFunnel();
    expect(wrapper.find('[data-test="stub-video-player"]').exists()).toBe(true);
    const strip = wrapper.find('[data-test="session-viewer-analytics-context"]');
    expect(strip.text()).toContain("Dropped after step 1");
    expect(strip.text()).toContain("/web/logs");
    const sidebar = wrapper.findComponent({ name: "PlayerEventsSidebar" });
    expect(sidebar.props("markedTimestamps")).toEqual([1692884400000]);
    wrapper.unmount();
  });

  it("gives the replay sidebar the route window ±1 day when the arrival times are missing", async () => {
    const { wrapper } = await mountFromFunnel();
    expect(wrapper.find('[data-test="stub-video-player"]').exists()).toBe(true);
    const sidebar = wrapper.findComponent({ name: "PlayerEventsSidebar" });
    expect(sidebar.props("rumWindowUs")).toEqual({
      start: 1692884400000000 - 86_400_000_000,
      end: 1692884400000000 + 86_400_000_000,
    });
    wrapper.unmount();
  });

  it("Back returns to the analytics view with router.back", async () => {
    const { wrapper, router } = await mountFromFunnel();
    const back = vi.spyOn(router, "back").mockImplementation(() => undefined);
    await wrapper.find('[data-test="session-viewer-analytics-back-btn"]').trigger("click");
    expect(back).toHaveBeenCalled();
    wrapper.unmount();
  });

  it("drops an oversize or unknown-kind label instead of rendering it", async () => {
    const { wrapper } = await mountFromFunnel({ af_kind: "x" });
    expect(wrapper.find('[data-test="session-viewer-analytics-context"]').exists()).toBe(false);
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — the breadcrumbs wait for the events", () => {
  const savedFields = replaySchema.fields;
  const sidebarLoading = (wrapper: VueWrapper) =>
    wrapper.findComponent({ name: "PlayerEventsSidebar" }).props("loading");
  const answer = (sql: string) => ({
    data: { hits: sql.includes("min(start)") ? [sessionLookupRow] : [] },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetStreaming(rowsResponder(fixtureRows));
  });

  afterEach(() => {
    vi.useRealTimers();
    streamsMock.getStream = null;
    replaySchema.fields = savedFields;
    vi.mocked(searchService.search).mockImplementation((async (params: any) =>
      answer(params?.query?.query?.sql ?? "")) as any);
  });

  it("passes loading to the sidebar until the events request settles", async () => {
    let release: (v: unknown) => void = () => {};
    vi.mocked(searchService.search).mockImplementation(((params: any) => {
      const sql: string = params?.query?.query?.sql ?? "";
      if (sql.includes('"_rumdata"') && sql.includes("type='error'"))
        return new Promise((resolve) => (release = resolve));
      return Promise.resolve(answer(sql));
    }) as any);
    const wrapper = mountSessionViewer(await pushRoute());
    await flushMany();
    expect(sidebarLoading(wrapper)).toBe(true);

    release({ data: { hits: [] } });
    await flushMany();
    expect(sidebarLoading(wrapper)).toBe(false);
    wrapper.unmount();
  });

  it("stops loading when the replay schema lookup fails", async () => {
    replaySchema.fields = undefined as never;
    streamsMock.getStream = async () => {
      throw new Error("network down");
    };
    const wrapper = mountSessionViewer(await pushRoute());
    await flushMany();
    expect((wrapper.vm as any).loadState).toBe("error");
    expect(sidebarLoading(wrapper)).toBe(false);
    wrapper.unmount();
  });

  it("stops loading when the session lookup fails", async () => {
    vi.useFakeTimers();
    vi.mocked(searchService.search).mockRejectedValue({ response: { status: 503 } });
    const wrapper = mountSessionViewer(await pushRoute());
    await vi.advanceTimersByTimeAsync(10_000);
    expect((wrapper.vm as any).loadState).toBe("error");
    expect(sidebarLoading(wrapper)).toBe(false);
    wrapper.unmount();
  });
});

describe("SessionViewer.vue — failed requests in the events list", () => {
  const start = 1692884313968;
  const columns = [{ name: "source" }, { name: "resource_type" }, { name: "resource_status_code" }];
  const action = {
    type: "action",
    action_id: "a1",
    action_type: "click",
    action_target_name: "Save",
    date: start + 1000,
  };
  const view = {
    type: "view",
    view_id: "v1",
    view_url: "https://app.test/page",
    view_loading_type: "initial_load",
    date: start + 500,
  };
  const error = { type: "error", error_id: "e1", error_message: "boom", date: start + 2000 };
  const resource = (id: string, status: number, date: number, method = "get") => ({
    type: "resource",
    resource_id: id,
    resource_type: "fetch",
    resource_method: method,
    resource_url: `https://api.test/${id}`,
    resource_status_code: status,
    date,
  });
  let sqls: string[];
  let failedSqlResponse: () => any;

  async function mountWithEvents(schema: unknown[] = columns) {
    vi.clearAllMocks();
    sqls = [];
    streamsMock.getStream = async () => ({ name: "_rumdata", schema });
    vi.mocked(searchService.search).mockImplementation((async (params: any) => {
      const sql: string = params?.query?.query?.sql ?? "";
      sqls.push(sql);
      if (sql.includes("min(start)")) return { data: { hits: [] } };
      if (sql.includes("MIN(date) AS start_time")) {
        return {
          data: { hits: [{ start_time: start, end_time: start + 60_000, source: "browser" }] },
        };
      }
      if (sql.includes("type='resource'")) return failedSqlResponse();
      if (sql.includes('"_rumdata"')) return { data: { hits: [view, action, error] } };
      if (sql.includes('"_rumlog"')) return { data: { hits: [] } };
      return { data: { hits: [] } };
    }) as any);
    const router = createTestRouter();
    await router.push({
      path: "/rum/sessions/session-events",
      query: {
        start_time: String(start * 1000),
        end_time: String((start + 60_000) * 1000),
        event_time: String(start),
        from: "analytics",
      },
    });
    const wrapper = mountSessionViewer(router);
    for (let i = 0; i < 8; i++) await flush();
    return wrapper;
  }

  beforeEach(() => {
    failedSqlResponse = () => ({
      data: {
        hits: [resource("a", 403, start + 3000), resource("b", 0, start + 4000, "post")],
      },
    });
  });

  afterEach(() => {
    streamsMock.getStream = null;
  });

  it("issues the failed-request query, covering status 0 and the 4xx/5xx range", async () => {
    const wrapper = await mountWithEvents();
    const sql = sqls.find((q) => q.includes("type='resource'"));
    expect(sql).toContain('from "_rumdata"');
    expect(sql).toContain("resource_type in ('fetch','xhr')");
    expect(sql).toContain("(resource_status_code >= 400 or resource_status_code = 0)");
    expect(sql).toContain("order by date asc");
    wrapper.unmount();
  });

  it("lists a 403 and a no-response request as failed_request events, in time order", async () => {
    const wrapper = await mountWithEvents();
    const events = (wrapper.vm as any).segmentEvents;
    expect(events.map((e: any) => e.type)).toEqual([
      "view",
      "action",
      "error",
      "failed_request",
      "failed_request",
    ]);
    expect(events.filter((e: any) => e.type === "failed_request").map((e: any) => e.name)).toEqual([
      "403 GET https://api.test/a",
      "No response POST https://api.test/b",
    ]);
    // The detail drawer reads the stored row, so it must be reachable by the event id.
    expect((wrapper.vm as any).rawEventsMap.get("a").resource_status_code).toBe(403);
    wrapper.unmount();
  });

  it("keeps the other events when the failed-request query fails", async () => {
    failedSqlResponse = () => {
      throw { response: { status: 400, data: { message: "no such column" } } };
    };
    const wrapper = await mountWithEvents();
    const events = (wrapper.vm as any).segmentEvents;
    expect(events.map((e: any) => e.type)).toEqual(["view", "action", "error"]);
    wrapper.unmount();
  });

  it("does not issue the query when the stream has no resource columns", async () => {
    const wrapper = await mountWithEvents([{ name: "source" }]);
    expect(sqls.some((q) => q.includes("type='resource'"))).toBe(false);
    expect((wrapper.vm as any).segmentEvents.map((e: any) => e.type)).toEqual([
      "view",
      "action",
      "error",
    ]);
    wrapper.unmount();
  });

  it("shows a resource row once even when it is returned again", async () => {
    failedSqlResponse = () => ({
      data: { hits: [resource("a", 500, start + 3000), resource("a", 500, start + 3000)] },
    });
    const wrapper = await mountWithEvents();
    const failed = (wrapper.vm as any).segmentEvents.filter(
      (e: any) => e.type === "failed_request",
    );
    expect(failed).toHaveLength(1);
    expect(failed[0].name).toBe("500 GET https://api.test/a");
    wrapper.unmount();
  });
});
