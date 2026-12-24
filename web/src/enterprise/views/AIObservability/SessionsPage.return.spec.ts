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

/** The Sessions page with its real list, table, date range and router over a fake server: what a return shows and asks for. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { h, reactive } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createMemoryHistory, createRouter, RouterView, type Router } from "vue-router";
import i18n from "@/locales";
import { purgeOrgQueries, queryClient } from "@/composables/query/queryClient";
import { rememberScope } from "@/enterprise/composables/useAgentScope";

interface ListRequest {
  streamName: string;
  startTime: number;
  endTime: number;
}
const list = vi.hoisted(() => vi.fn());
const store = vi.hoisted(() => ({ state: {} as Record<string, unknown> }));
vi.mock("@/services/sessions", () => ({ default: { list, details: vi.fn() } }));
vi.mock("vuex", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vuex")>()),
  useStore: () => store,
}));
vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "false", isCloud: "false" } }));
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: async () => ({ list: [{ name: "a" }, { name: "b" }] }),
    getStream: async () => ({ schema: [] }),
  }),
}));
vi.mock("@/enterprise/components/AIObservability/AiPageShell.vue", () => ({
  default: {
    name: "AiPageShell",
    emits: ["date-change"],
    // The time picker reports its range once when it mounts, and that starts the first load.
    mounted(this: { $emit: (event: string, value: object) => void }) {
      this.$emit("date-change", { valueType: "relative", relativeTimePeriod: "15m" });
    },
    template: "<div><slot /></div>",
  },
}));

import SessionsPage from "./SessionsPage.vue";

const MINUTE = 60_000;
const page = { data: { hits: [{ session_id: "s", user_ids: [] }], total: 40, has_more: true } };
let orgs = 0;
let router: Router;
let wrapper: VueWrapper;
async function settle() {
  for (let i = 0; i < 8; i++) await flushPromises();
}
async function go(name: string, query = {}) {
  await router.push({ name, query: { org_identifier: `org-${orgs}`, ...query } });
  await settle();
}
const lastRequest = () => list.mock.lastCall![0] as ListRequest;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-01-01T10:00:00Z") });
  localStorage.clear();
  queryClient.clear();
  // The loaded rows outlive a page; a switch is what drops them.
  purgeOrgQueries(`org-${orgs}`, `org-${orgs + 1}`);
  store.state = reactive({
    selectedOrganization: { identifier: `org-${++orgs}` },
    timezone: "UTC",
    zoConfig: {},
  });
  rememberScope({ stream: "a", agent: "", env: "", version: "" });
  list.mockReset().mockResolvedValue(page);
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/sessions", name: "aiSessions", component: SessionsPage },
      { path: "/other", name: "other", component: { template: "<p>other</p>" } },
      { path: "/session", name: "aiSessionDetails", component: { template: "<p>session</p>" } },
    ],
  });
});
afterEach(() => {
  wrapper.unmount();
  vi.useRealTimers();
});
async function open(query = {}) {
  await router.push({ name: "aiSessions", query: { org_identifier: `org-${orgs}`, ...query } });
  await mountPage();
}
async function mountPage() {
  wrapper = mount(
    { render: () => h(RouterView) },
    { global: { plugins: [i18n, router], stubs: { OTooltip: true } } },
  );
  await settle();
}

const scroller = () =>
  wrapper.get('.sessions-list [data-test="o2-table-scroll-container"]').element;
const showsRow = () => wrapper.find('[data-test="sessions-list-copy-id-s"]').exists();
const emitFromTable = async (event: string, value: object) => {
  wrapper.getComponent({ name: "OTable" }).vm.$emit(event, value);
  await settle();
};
/** The time picker reports the range it already has, as after a time zone change. */
const replayDate = async () => {
  wrapper
    .getComponent({ name: "AiPageShell" })
    .vm.$emit("date-change", { valueType: "relative", relativeTimePeriod: "15m" });
  await settle();
};
/** Opens a session from the list at this offset, then goes back. */
async function thereAndBack(top: number, meanwhile = async () => {}) {
  scroller().scrollTop = top;
  await go("aiSessionDetails");
  await meanwhile();
  router.back();
  await settle();
}

it("comes back to its rows, page and scroll offset without a list request, however late", async () => {
  await open();
  await emitFromTable("pagination-change", { page: 2, size: 20 });
  expect(list).toHaveBeenCalledTimes(2);
  const before = lastRequest();
  await thereAndBack(120, async () => void vi.setSystemTime(Date.now() + 60 * MINUTE));
  expect(list).toHaveBeenCalledTimes(2);
  expect(showsRow()).toBe(true);
  expect(scroller().scrollTop).toBe(120);
  expect(wrapper.getComponent({ name: "OTable" }).props("currentPage")).toBe(2);
  // The next step in the list still asks for the window that its rows were read for.
  await emitFromTable("pagination-change", { page: 3, size: 20 });
  expect(lastRequest()).toMatchObject({ startTime: before.startTime, endTime: before.endTime });
});

it("restores the offset once, so a later date replay does not move the reader", async () => {
  await open();
  await thereAndBack(120);
  scroller().scrollTop = 40;
  await replayDate();
  expect(scroller().scrollTop).toBe(40);
});

it("starts at the top, and stays where the reader scrolls, when a link opens another scope", async () => {
  await open();
  scroller().scrollTop = 120;
  await go("aiSessionDetails");
  await go("aiSessions", { type: "stream", stream: "b" });
  expect(lastRequest().streamName).toBe("b");
  expect(scroller().scrollTop).toBe(0);
  scroller().scrollTop = 40;
  await replayDate();
  expect(scroller().scrollTop).toBe(40);
});

it("loads again, from the top, when it was left while another page loaded", async () => {
  await open();
  list.mockReturnValueOnce(new Promise(() => {}));
  await emitFromTable("pagination-change", { page: 2, size: 20 });
  await thereAndBack(120);
  expect(list).toHaveBeenCalledTimes(3);
  expect(lastRequest()).toMatchObject({ page: 1 });
  expect(scroller().scrollTop).toBe(0);
});

/** What the main layout does on a switch: purge, then build every page again. */
function switchOrg(from: string, to: string) {
  if (wrapper.exists()) wrapper.unmount();
  store.state.selectedOrganization = { identifier: to };
  purgeOrgQueries(from, to);
}

it("shows nothing of the organization that was left while the new one loads", async () => {
  await open();
  expect(showsRow()).toBe(true);
  const left = `org-${orgs}`;
  switchOrg(left, `org-${++orgs}`);
  list.mockReturnValue(new Promise(() => {}));
  await open();
  expect(showsRow()).toBe(false);
  expect(list).toHaveBeenCalledTimes(2);
  expect(wrapper.getComponent({ name: "AiPageShell" }).attributes("last-run-at")).toBeUndefined();
});

it.each([
  ["was not opened", false],
  ["was still loading", true],
])("reads page 1 again after a switch there and back when the other %s", async (_name, opened) => {
  await open();
  await emitFromTable("pagination-change", { page: 2, size: 20 });
  scroller().scrollTop = 120;
  const org = `org-${orgs}`;
  switchOrg(org, "another");
  if (opened) {
    list.mockReturnValueOnce(new Promise(() => {}));
    await open({ org_identifier: "another" });
    expect(lastRequest()).toMatchObject({ orgId: "another" });
  }
  switchOrg("another", org);
  const before = list.mock.calls.length;
  await open();
  expect(list).toHaveBeenCalledTimes(before + 1);
  expect(lastRequest()).toMatchObject({ orgId: org, page: 0 });
  expect(showsRow()).toBe(true);
  expect(scroller().scrollTop).toBe(0);
});

const LEFT = "that names the last organization";
const BARE = "that names no organization";
it.each([
  [LEFT, "before", {}],
  [LEFT, "after", {}],
  [BARE, "before", { org_identifier: undefined }],
  [BARE, "after", { org_identifier: undefined }],
])("does not ask with a filter %s when built %s the URL changes", async (_link, built, org) => {
  const filter = "service_name = 'api'";
  await open();
  await go("aiSessionDetails");
  await go("aiSessions", { filter, ...org });
  expect(lastRequest()).toMatchObject({ filter });
  const from = `org-${orgs}`;
  switchOrg(from, `org-${++orgs}`);
  const next = { name: "aiSessions", query: { org_identifier: `org-${orgs}` } };
  if (built === "after") await router.push(next);
  await mountPage();
  if (built === "before") await router.push(next);
  await settle();
  expect(list).toHaveBeenCalledTimes(3);
  expect(lastRequest()).toMatchObject({ orgId: `org-${orgs}`, filter: "" });
});
