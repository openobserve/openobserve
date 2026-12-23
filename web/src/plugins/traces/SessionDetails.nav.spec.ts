// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * The session page behind a real router and the real `useSessions`, over a server whose answers can be
 * held back, so what the page shows is checked against the URL after every kind of navigation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reactive, ref } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import config from "@/aws-exports";
import i18n from "@/locales";
import { purgeAllQueries } from "@/composables/query/queryClient";

interface DetailsRequest {
  orgId: string;
  sessionId: string;
  streamName: string;
  startTime: number;
  signal: AbortSignal;
}
const api = vi.hoisted(() => ({
  details: vi.fn(),
  list: vi.fn(),
  toast: vi.fn(),
  spans: [] as string[],
}));
const store = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));

vi.mock("@/services/sessions", () => ({ default: { details: api.details, list: api.list } }));
vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => store,
}));
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: api.toast,
}));
vi.mock("@/services/gen-ai-agent-mapping.service", () => ({
  default: { get: vi.fn().mockRejectedValue(new Error("not enterprise")), stripHarness: vi.fn() },
}));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: (
      payload: { queryReq: { query: { sql: string } } },
      handlers: { complete: (p: unknown, r: unknown) => void },
    ) => {
      api.spans.push(payload.queryReq.query.sql);
      queueMicrotask(() => handlers.complete(payload, {}));
    },
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));
vi.mock("@/enterprise/components/AIObservability/TraceAnnotateMenu.vue", () => ({
  __esModule: true,
  default: { name: "TraceAnnotateMenu", template: "<button />" },
}));
vi.mock("./TurnPreviewCard.vue", () => ({
  default: { name: "TurnPreviewCard", template: "<span><slot /></span>" },
}));
vi.mock("./SessionRibbon.vue", () => ({
  default: { name: "SessionRibbon", emits: ["jump"], template: "<div />" },
}));
vi.mock("./AiTraceDrawer.vue", () => ({
  default: {
    name: "AiTraceDrawer",
    props: ["open", "trace"],
    template: `<div v-if="open" data-test="drawer">{{ trace.traceId }}</div>`,
  },
}));

import { resetPendingNavigationForTests } from "@/utils/pendingNavigation";
import AiRefreshControls from "@/enterprise/components/AIObservability/AiRefreshControls.vue";
import SessionDetails from "./SessionDetails.vue";
import { clearSessionNavContext, registerSessionList } from "./composables/useSessionNavContext";

const FROM = 1_700_000_000_000_000;
const TO = FROM + 1_000_000_000;

/** One turn per session, named after it, so a row on screen says whose data it is. */
const answer = ({ sessionId, orgId, streamName }: DetailsRequest) => ({
  data: {
    hits: [
      {
        trace_id: `${orgId}/${streamName}/${sessionId}`,
        start_time: FROM * 1000,
        end_time: FROM * 1000 + 5_000_000,
        spans: [1, 0],
        models: ["model-a"],
      },
    ],
    total: 1,
  },
});
/** Holds a session's answer back; like axios, an aborted request rejects unless `late` lets it through. */
function hold(sessionId: string, late = false) {
  let release = () => {};
  api.details.mockImplementation((req: DetailsRequest) => {
    if (req.sessionId !== sessionId) return Promise.resolve(answer(req));
    return new Promise((resolve, reject) => {
      release = () => resolve(answer(req));
      if (!late)
        req.signal.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
    });
  });
  return () => release();
}

const query = (session_id: string, extra: Record<string, string> = {}) => ({
  org_identifier: "org",
  stream: "llm",
  from: String(FROM),
  to: String(TO),
  session_id,
  ...extra,
});
function openedFrom(ids: string[], extra: Partial<Parameters<typeof registerSessionList>[0]> = {}) {
  registerSessionList({
    orgId: "org",
    stream: "llm",
    startTime: FROM,
    endTime: TO,
    pageSize: ids.length,
    filter: "gen_ai_agent_name = 'a'",
    sortBy: "duration",
    sortOrder: "asc",
    page: 1,
    sessions: ids.map((id) => ({ id, userId: "" })),
    total: ids.length,
    hasMore: false,
    ...extra,
  });
}
const listPage = (ids: string[], has_more = false, total = 9) => ({
  data: { hits: ids.map((session_id) => ({ session_id, user_ids: ["ann"] })), has_more, total },
});

/** A page whose code arrives when the test says so. */
let lazyPage = Promise.withResolvers<{ template: string }>();
let router: Router;
let wrapper: VueWrapper;
const onScreen = ref(true);
async function settle() {
  for (let i = 0; i < 6; i++) await flushPromises();
}
async function open(sessionId: string) {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/session", name: "aiSessionDetails", component: SessionDetails },
      { path: "/sessions", name: "aiSessions", component: { template: "<p>list</p>" } },
      { path: "/lazy", name: "lazy", component: () => lazyPage.promise },
    ],
  });
  await router.push({ name: "aiSessionDetails", query: query(sessionId) });
  wrapper = mount(
    { setup: () => ({ onScreen }), template: `<router-view v-if="onScreen" />` },
    { global: { plugins: [i18n, router], stubs: { OTooltip: true } } },
  );
  await settle();
}
const find = (name: string) => wrapper.find(`[data-test="${name}"]`);
const shown = () =>
  wrapper
    .findAll('[data-test^="session-turn-row-"]')
    .map((row) => row.attributes("data-test")!.split("/").at(-1));
const click = async (name: string) => {
  await find(name).trigger("click");
  await settle();
};
const urlSession = () => router.currentRoute.value.query.session_id;
const asked = () => api.details.mock.calls.map(([req]) => (req as DetailsRequest).sessionId);
const disabled = (name: string) => find(name).attributes("disabled") !== undefined;

beforeEach(() => {
  onScreen.value = true;
  clearSessionNavContext();
  store.state = reactive({
    selectedOrganization: { identifier: "org" },
    timezone: "UTC",
    zoConfig: {},
  });
  lazyPage = Promise.withResolvers();
  resetPendingNavigationForTests();
  api.spans.length = 0;
  api.toast.mockReset();
  api.list.mockReset();
  api.details.mockReset().mockImplementation(async (req: DetailsRequest) => answer(req));
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  wrapper.unmount();
  vi.restoreAllMocks();
});

describe("another session in the URL of an open page", () => {
  it("shows that session, and ends the request of the one before", async () => {
    hold("a");
    await open("a");
    const { signal } = api.details.mock.calls[0][0] as DetailsRequest;
    await router.push({ query: query("b") });
    await settle();
    expect(signal.aborted).toBe(true);
    expect(shown()).toEqual(["b"]);
    expect(find("session-detail-error").exists()).toBe(false);
  });

  it("drops the first session's answer when it arrives last", async () => {
    const release = hold("a", true);
    await open("a");
    await router.push({ query: query("b") });
    await settle();
    release();
    await settle();
    expect(shown()).toEqual(["b"]);
  });

  it("never shows the first session's turns while the second loads", async () => {
    hold("b");
    await open("a");
    expect(shown()).toEqual(["a"]);
    await router.push({ query: query("b") });
    await settle();
    expect(shown()).toEqual([]);
    expect(find("session-detail-skeleton").exists()).toBe(true);
  });

  it("follows the browser's back and forward", async () => {
    await open("a");
    await router.push({ query: query("b") });
    await settle();
    router.back();
    await settle();
    expect([urlSession(), shown()]).toEqual(["a", ["a"]]);
    router.forward();
    await settle();
    expect([urlSession(), shown()]).toEqual(["b", ["b"]]);
  });

  it.each([
    ["stream", { stream: "other" }],
    ["start of the time range", { from: String(FROM + 1) }],
    ["end of the time range", { to: String(TO + 1) }],
  ])("reads again when only the %s changes", async (_name, extra) => {
    await open("a");
    await router.push({ query: query("a", extra) });
    await settle();
    expect(api.details).toHaveBeenCalledTimes(2);
  });

  it("reads again for another organization, but not when the same one is stored again", async () => {
    await open("a");
    store.state.selectedOrganization = { identifier: "org", name: "renamed" };
    await settle();
    expect(api.details).toHaveBeenCalledTimes(1);
    store.state.selectedOrganization = { identifier: "org-2" };
    await settle();
    expect(api.details.mock.lastCall![0].orgId).toBe("org-2");
    expect(wrapper.find('[data-test="session-turn-row-org-2/llm/a"]').exists()).toBe(true);
  });

  it("closes what was open for the first session", async () => {
    await open("a");
    await click("session-turn-header-org/llm/a");
    await click("session-turn-view-trace-org/llm/a");
    expect(find("drawer").text()).toBe("org/llm/a");
    expect(urlSession()).toBe("a");
    await router.push({ query: query("b") });
    await settle();
    expect(find("drawer").exists()).toBe(false);
    router.back();
    await settle();
    expect(shown()).toEqual(["a"]);
    expect(wrapper.find('[data-test^="session-turn-body-"]').exists()).toBe(false);
  });

  it("shows no session when the URL names none", async () => {
    await open("a");
    await router.push({ query: { ...query("a"), session_id: undefined } });
    await settle();
    expect(shown()).toEqual([]);
    expect(find("session-detail-error").exists()).toBe(true);
    expect(asked()).toEqual(["a"]);
  });

  it("asks for nothing when the page is left", async () => {
    await open("a");
    await router.push({ name: "aiSessions" });
    await settle();
    expect(wrapper.text()).toBe("list");
    expect(asked()).toEqual(["a"]);
  });
});

describe("the stepper", () => {
  it("is not there for a session that was not opened from a list", async () => {
    await open("a");
    expect(find("session-nav-stepper").exists()).toBe(false);
  });

  it("goes away when a link opens a session outside the list, and on logout", async () => {
    openedFrom(["a", "b"]);
    await open("a");
    expect(find("session-nav-stepper").exists()).toBe(true);
    await router.push({ query: query("z") });
    await settle();
    expect(shown()).toEqual(["z"]);
    expect(find("session-nav-stepper").exists()).toBe(false);
    await router.push({ query: query("a") });
    await settle();
    expect(find("session-nav-stepper").exists()).toBe(true);
    purgeAllQueries();
    await settle();
    expect(find("session-nav-stepper").exists()).toBe(false);
  });

  it("stands between Annotate and Refresh in the header", async () => {
    vi.spyOn(config, "isEnterprise", "get").mockReturnValue("true");
    openedFrom(["a", "b"]);
    await open("a");
    await vi.waitFor(() => expect(find("session-detail-annotate-btn").exists()).toBe(true));
    const names = wrapper
      .findAll('[data-test="session-detail-header"] button')
      .map((button) => button.attributes("data-test"));
    expect(names.filter((name) => /annotate|nav|refresh/.test(name ?? ""))).toEqual([
      "session-detail-annotate-btn",
      "session-nav-prev",
      "session-nav-next",
      "session-detail-refresh-btn",
    ]);
  });

  it("reads one session per step, and none ahead", async () => {
    openedFrom(["a", "b", "c"]);
    await open("b");
    expect(asked()).toEqual(["b"]);
    expect(find("session-nav-position").text()).toBe("2 of 3");
    await click("session-nav-next");
    expect(asked()).toEqual(["b", "c"]);
    expect(shown()).toEqual(["c"]);
    expect([disabled("session-nav-prev"), disabled("session-nav-next")]).toEqual([false, true]);
    expect(api.list).not.toHaveBeenCalled();
  });

  it("shows no refresh time after a step until that session's answer lands", async () => {
    openedFrom(["a", "b"]);
    await open("a");
    const refreshedAt = () => wrapper.findComponent(AiRefreshControls).props("lastRunAt");
    const first = refreshedAt();
    expect(first).toEqual(expect.any(Number));
    const release = hold("b");
    await click("session-nav-next");
    expect(refreshedAt()).toBeNull();
    const now = vi.spyOn(Date, "now").mockReturnValue(first + 60_000);
    try {
      release();
      await settle();
      expect(refreshedAt()).toBe(first + 60_000);
    } finally {
      now.mockRestore();
    }
  });

  it("replaces the URL, so Back still leaves for the list", async () => {
    openedFrom(["a", "b"]);
    await open("a");
    const push = vi.spyOn(router, "push");
    await click("session-nav-next");
    expect(urlSession()).toBe("b");
    expect(push).not.toHaveBeenCalled();
  });

  it("ends the session's request when the reader steps on before it lands", async () => {
    openedFrom(["a", "b", "c"]);
    hold("b");
    await open("a");
    await click("session-nav-next");
    const { signal } = api.details.mock.lastCall![0] as DetailsRequest;
    await click("session-nav-next");
    expect(signal.aborted).toBe(true);
    expect(shown()).toEqual(["c"]);
  });

  it("reads the next list page with the list's own query, past a page of known sessions", async () => {
    openedFrom(["a", "b"], { hasMore: true, total: null });
    api.list
      .mockResolvedValueOnce(listPage(["a", "b"], true))
      .mockResolvedValueOnce(listPage(["b", "c"], false, 3));
    await open("b");
    expect(find("session-nav-position").exists()).toBe(false);
    await click("session-nav-next");
    expect(api.list.mock.calls.map(([req]) => req.page)).toEqual([1, 2]);
    expect(api.list.mock.calls[0][0]).toMatchObject({
      orgId: "org",
      streamName: "llm",
      startTime: FROM,
      endTime: TO,
      pageSize: 2,
      filter: "gen_ai_agent_name = 'a'",
      sortBy: "duration",
      sortOrder: "asc",
    });
    expect(shown()).toEqual(["c"]);
    expect(router.currentRoute.value.query.user_id).toBe("ann");
    expect(find("session-nav-position").text()).toBe("3 of 3");
  });

  it("goes back past the page the list was opened on", async () => {
    openedFrom(["c", "d"], { page: 2, total: 4 });
    api.list.mockResolvedValueOnce(listPage(["a", "b"], true));
    await open("c");
    expect(find("session-nav-position").text()).toBe("3 of 4");
    await click("session-nav-prev");
    expect(api.list.mock.calls[0][0].page).toBe(0);
    expect(shown()).toEqual(["b"]);
    expect(find("session-nav-position").text()).toBe("2 of 4");
  });

  it("says that a list page failed, and tries again on the next click", async () => {
    openedFrom(["a"], { hasMore: true, total: null });
    api.list.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce(listPage(["b"]));
    await open("a");
    await click("session-nav-next");
    expect(api.toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    expect(shown()).toEqual(["a"]);
    await click("session-nav-next");
    expect(shown()).toEqual(["b"]);
    expect(api.toast).toHaveBeenCalledTimes(1);
  });

  it("does not move a reader who left while a list page was read", async () => {
    openedFrom(["a"], { hasMore: true, total: null });
    let land = () => {};
    let signal: AbortSignal | undefined;
    api.list.mockImplementation((req: { signal: AbortSignal }) => {
      signal = req.signal;
      return new Promise((resolve) => (land = () => resolve(listPage(["b"]))));
    });
    await open("a");
    await click("session-nav-next");
    await router.push({ query: query("z") });
    await settle();
    expect(signal?.aborted).toBe(true);
    land();
    await settle();
    expect([urlSession(), shown()]).toEqual(["z", ["z"]]);
    expect(api.toast).not.toHaveBeenCalled();
  });

  it("changes nothing once the page is gone, even when the URL still names its session", async () => {
    openedFrom(["a"], { hasMore: true, total: null });
    let land = () => {};
    api.list.mockImplementation(
      () => new Promise((resolve) => (land = () => resolve(listPage(["b"])))),
    );
    await open("a");
    await click("session-nav-next");
    onScreen.value = false;
    await settle();
    land();
    await settle();
    expect(urlSession()).toBe("a");
  });

  it("says that a step failed when the router could not go there", async () => {
    openedFrom(["a", "b"]);
    await open("a");
    router.beforeEach(() => Promise.reject(new Error("no way")));
    await click("session-nav-next");
    expect(urlSession()).toBe("a");
    expect(api.toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ variant: "error" }),
    );
  });

  it("says that a step failed when a navigation guard refused it", async () => {
    openedFrom(["a", "b"]);
    await open("a");
    const allow = router.beforeEach(() => false);
    await click("session-nav-next");
    expect(urlSession()).toBe("a");
    expect(api.toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ variant: "error" }),
    );
    allow();
    await click("session-nav-next");
    expect(shown()).toEqual(["b"]);
    expect(api.toast).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["finds the next session", ["b"]],
    ["holds only known sessions", ["a"]],
  ])(
    "does not stop the way to a page that still loads when a late list page %s",
    async (_n, ids) => {
      openedFrom(["a"], { hasMore: true, total: null });
      let land = () => {};
      api.list.mockImplementation(
        () => new Promise((resolve) => (land = () => resolve(listPage(ids, true)))),
      );
      await open("a");
      await click("session-nav-next");
      const leaving = router.push({ name: "lazy" });
      await settle();
      land();
      await settle();
      expect(urlSession()).toBe("a");
      expect(api.list).toHaveBeenCalledTimes(1);
      lazyPage.resolve({ template: "<p>lazy page</p>" });
      await leaving;
      await settle();
      expect(wrapper.text()).toBe("lazy page");
    },
  );

  it("steps when the reader clicks Next while another page still loads", async () => {
    openedFrom(["a", "b"]);
    await open("a");
    void router.push({ name: "lazy" });
    await settle();
    await click("session-nav-next");
    expect([urlSession(), shown()]).toEqual(["b", ["b"]]);
  });

  it("says that a step was cancelled, as nothing of that session has loaded", async () => {
    openedFrom(["a", "b"]);
    await open("a");
    hold("b");
    await click("session-nav-next");
    await click("session-detail-refresh-btn");
    expect(find("session-detail-cancelled").exists()).toBe(true);
    expect(shown()).toEqual([]);
  });

  it("steps on after Cancel without building the page again", async () => {
    openedFrom(["a", "b"]);
    hold("a");
    await open("a");
    await click("session-detail-refresh-btn");
    expect(find("session-detail-cancelled").exists()).toBe(true);
    const page = wrapper.find(".session-details").element;
    await click("session-nav-next");
    expect(find("session-detail-cancelled").exists()).toBe(false);
    expect(shown()).toEqual(["b"]);
    expect(wrapper.find(".session-details").element).toBe(page);
  });
});
