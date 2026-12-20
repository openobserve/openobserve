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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import { createStore } from "vuex";
import i18n from "@/locales";
import { queryClient } from "@/composables/query/queryClient";
import { mcpOAuthKeys } from "@/services/mcp_oauth.querykeys";
import { ConfirmDialogStub, OTableStub, axiosError } from "@/test/unit/helpers/slack";
import type { McpGrantRow, McpRegionNote } from "@/types/mcpOAuth";
import ConnectedApps from "./ConnectedApps.vue";

const { get, del, patch } = vi.hoisted(() => ({ get: vi.fn(), del: vi.fn(), patch: vi.fn() }));
vi.mock("@/services/http", () => ({ default: () => ({ get, delete: del, patch }) }));
const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  return { default: () => ({ isMobile: computed(() => viewport.mobile) }) };
});

const grant = (id: string, access: McpGrantRow["access"] = "role"): McpGrantRow => ({
  id,
  user_id: "u1",
  email: "ana@acme.example",
  name: "Ana",
  client_name: "Code Agent",
  client_domain: "",
  label: "unverified_local",
  app_class: "local",
  access,
  consented_at: 1_760_000_000_000_000,
  last_used_at: 0,
});

/** Answers `GET /api/{org}/mcp_oauth/grants/me` from pages per org; "fail" rejects, "hang" never answers. */
type Page = McpGrantRow[] | "fail" | "hang" | { held: McpGrantRow[] };
let release: (() => void) | undefined;
let region: McpRegionNote | null = null;
const serve = (pages: Record<string, Page[]>) =>
  get.mockImplementation((url: string, config?: { params?: { cursor?: string } }) => {
    const list = pages[url.split("/")[2]] ?? [[]];
    const at = Number(config?.params?.cursor ?? 0);
    const page = list[at] ?? [];
    if (page === "hang") return new Promise(() => {});
    if (page === "fail") return Promise.reject(axiosError(500));
    const next_cursor = at + 1 < list.length ? String(at + 1) : null;
    if ("held" in page) {
      return new Promise((resolve) => {
        release = () => resolve({ data: { grants: page.held, next_cursor, region } });
      });
    }
    return Promise.resolve({ data: { grants: page, next_cursor, region } });
  });

const mountPage = async (query: Record<string, string> = {}, orgsLoaded = true) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/connected-apps", component: ConnectedApps }],
  });
  await router.push({ path: "/connected-apps", query });
  await router.isReady();
  const store = createStore({
    state: {
      selectedOrganization: { identifier: "acme", label: orgsLoaded ? "Acme Prod" : undefined },
      organizations: orgsLoaded
        ? [
            { identifier: "acme", name: "Acme Prod" },
            { identifier: "lab", name: "Lab" },
          ]
        : [],
      timezone: "UTC",
      theme: "light",
      zoConfig: {},
    },
  });
  const w = mount(ConnectedApps, {
    global: {
      plugins: [i18n, router, store],
      stubs: {
        OTable: OTableStub,
        ConfirmDialog: ConfirmDialogStub,
        OPopover: { template: "<div><slot name='trigger' /><slot /></div>" },
      },
    },
  });
  await flushPromises();
  const switchTo = async (identifier: string, label: string) => {
    store.state.selectedOrganization = { identifier, label };
    await flushPromises();
  };
  return { w, router, switchTo };
};

const confirmOk = async (w: Awaited<ReturnType<typeof mountPage>>["w"]) => {
  await w.get('[data-test-stub="confirm-ok"]').trigger("click");
  await flushPromises();
};

const rowCount = (w: Awaited<ReturnType<typeof mountPage>>["w"]) =>
  w.findAll('[data-test-stub="otable-row"]').length;

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  release = undefined;
  region = null;
  viewport.mobile = false;
  del.mockResolvedValue({});
  patch.mockResolvedValue({});
});

describe("ConnectedApps", () => {
  it.each([
    { name: "revoked", answer: null, after: [], rows: 0, notice: null },
    {
      name: "already gone while the app connected again",
      answer: 404,
      after: [grant("g1")],
      rows: 1,
      notice: "gone",
    },
  ])("a revoke that comes back $name shows the list the server returns", async (row) => {
    serve({ acme: [[grant("g1")]] });
    const { w } = await mountPage();
    await w.get('[data-test="connected-apps-revoke-g1"]').trigger("click");
    if (row.answer) del.mockRejectedValueOnce(axiosError(row.answer));
    serve({ acme: [row.after] });
    await confirmOk(w);

    expect(del).toHaveBeenCalledWith("/api/acme/mcp_oauth/grants/me/g1");
    expect(rowCount(w)).toBe(row.rows);
    expect(w.find(`[data-test="connected-apps-notice-${row.notice}"]`).exists()).toBe(!!row.notice);
  });

  it.each([
    { name: "made read-only", access: "role", answer: null, after: "read", notice: null },
    { name: "already read-only", access: "read", answer: undefined, after: "read", notice: null },
    { name: "gone meanwhile", access: "role", answer: 404, after: null, notice: "gone" },
    { name: "failing", access: "role", answer: 500, after: "role", notice: "narrowFailed" },
  ] as const)("Make read-only on a connection $name", async (row) => {
    serve({ acme: [[grant("g1", row.access)]] });
    const { w } = await mountPage();
    const action = '[data-test="connected-apps-make-read-only-g1"]';
    expect(w.get('[data-test="connected-apps-access-g1"]').text()).toBe(
      row.access === "read" ? "Read only" : "Your role",
    );
    expect(w.find(action).exists()).toBe(row.access === "role");
    if (row.answer === undefined) return;
    if (row.answer) patch.mockRejectedValueOnce(axiosError(row.answer));
    serve({ acme: [row.after ? [grant("g1", row.after)] : []] });
    await w.get(action).trigger("click");
    await flushPromises();

    expect(patch).toHaveBeenCalledWith("/api/acme/mcp_oauth/grants/me/g1", { access: "read" });
    const cell = w.find('[data-test="connected-apps-access-g1"]');
    expect(cell.exists() ? cell.text() : null).toBe(
      row.after && (row.after === "read" ? "Read only" : "Your role"),
    );
    expect(w.find(action).exists()).toBe(row.after === "role");
    expect(w.find(`[data-test="connected-apps-notice-${row.notice}"]`).exists()).toBe(!!row.notice);
    if (row.notice === "narrowFailed") {
      expect(w.get('[data-test="connected-apps-retry"]').exists()).toBe(true);
    }
  });

  it("the access says when an admin set it, not when the person did", async () => {
    serve({ acme: [[{ ...grant("g1", "read"), admin_read_only: true }, grant("g2", "read")]] });
    const { w } = await mountPage();
    const access = (id: string) => w.get(`[data-test="connected-apps-access-${id}"]`).text();
    expect(access("g1")).toMatch(/^Read only\s*Set by an admin$/);
    expect(access("g2")).toBe("Read only");
  });

  it.each([
    { on: "a phone, which has room for one column more", mobile: true, next: "access" },
    { on: "a wider screen", mobile: false, next: "type" },
  ])("the $next comes right after the app on $on", async (row) => {
    viewport.mobile = row.mobile;
    serve({ acme: [[grant("g1")]] });
    const { w } = await mountPage();
    expect(w.findAll("[data-col]")[1].attributes("data-col")).toBe(row.next);
  });

  it("never shows the org id while the org's name is loading", async () => {
    serve({ acme: [[]] });
    const { w, switchTo } = await mountPage({}, false);
    expect(w.text()).toContain("Apps you connected to this organization");
    expect(w.text()).not.toContain("acme");
    await switchTo("acme", "Acme Prod");
    expect(w.text()).toContain("Apps you connected to Acme Prod");
  });

  it("a confirm opened in one org revokes there after an org switch", async () => {
    serve({ acme: [[grant("g1")]], lab: [[grant("g1")]] });
    const { w, switchTo } = await mountPage();
    await w.get('[data-test="connected-apps-revoke-g1"]').trigger("click");
    await switchTo("lab", "Lab");
    expect(w.get('[data-test-stub="confirm-message"]').text()).toContain(
      "connection to Acme Prod?",
    );
    await confirmOk(w);

    expect(del).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith("/api/acme/mcp_oauth/grants/me/g1");
  });

  it.each([
    {
      name: "on the selected org's first page",
      pages: { acme: [[grant("g1")]], lab: [[grant("g1")]] },
      confirm: "connection to Acme Prod?",
      notice: null,
    },
    {
      name: "on a later page of the selected org",
      pages: { acme: [[grant("g9")], [grant("g1")]] },
      confirm: "connection to Acme Prod?",
      notice: null,
    },
    {
      name: "only in another org",
      pages: { acme: [[grant("g9")]], lab: [[grant("g1")]] },
      confirm: null,
      notice: ["notHere", "This connection isn't in Acme Prod."],
    },
    {
      name: "behind a page that fails to load, then a retry finds it",
      pages: { acme: [[grant("g9")], "fail"] as Page[] },
      confirm: null,
      notice: ["lookupFailed", "Couldn't look up the connection from your email."],
      then: { click: ["retry"], pages: { acme: [[grant("g9")], [grant("g1")]] }, confirm: true },
    },
    {
      name: "behind a page that fails to load, then dismissed",
      pages: { acme: [[grant("g9")], "fail"] as Page[] },
      confirm: null,
      notice: ["lookupFailed", "Couldn't look up the connection from your email."],
      then: { click: ["dismiss"], pages: null, confirm: false },
    },
    {
      name: "behind a page that fails to load, then dismissed while a retry finds it",
      pages: { acme: [[grant("g9")], "fail"] as Page[] },
      confirm: null,
      notice: ["lookupFailed", "Couldn't look up the connection from your email."],
      then: {
        click: ["retry", "dismiss"],
        pages: { acme: [[grant("g9")], { held: [grant("g1")] }] as Page[] },
        confirm: false,
      },
    },
  ])("an email revoke link resolves in the selected org only: $name", async (row) => {
    serve(row.pages);
    const { w, router } = await mountPage({ revoke: "g1" });

    expect(router.currentRoute.value.query.revoke).toBe(row.then ? "g1" : undefined);
    expect(get.mock.calls.some(([url]) => String(url).includes("/api/lab/"))).toBe(false);
    const dialog = w.find('[data-test-stub="confirm-message"]');
    expect(dialog.exists()).toBe(row.confirm !== null);
    if (row.confirm) {
      expect(dialog.text()).toContain(row.confirm);
      await confirmOk(w);
      expect(del).toHaveBeenCalledWith("/api/acme/mcp_oauth/grants/me/g1");
    }
    if (row.notice) {
      expect(w.get(`[data-test="connected-apps-notice-${row.notice[0]}"]`).text()).toContain(
        row.notice[1],
      );
    }
    if (row.then) {
      if (row.then.pages) serve(row.then.pages);
      for (const click of row.then.click) {
        await w.get(`[data-test="connected-apps-${click}"]`).trigger("click");
      }
      release?.();
      await flushPromises();
      expect(w.find('[data-test^="connected-apps-notice-"]').exists()).toBe(false);
      expect(w.find('[data-test-stub="confirm-message"]').exists()).toBe(row.then.confirm);
      expect(router.currentRoute.value.query.revoke).toBeUndefined();
    }
  });

  it.each([
    { name: "the first lookup", first: "hang" as Page, retry: false },
    { name: "a retry after a failed page", first: "fail" as Page, retry: true },
  ])(
    "an email revoke link cut short by an org switch resolves in the new org: $name",
    async (row) => {
      serve({ acme: [[grant("g9")], row.first], lab: [[grant("g1")]] });
      // Lab's list is already cached, so the switch alone must restart the lookup.
      queryClient.setQueryData(mcpOAuthKeys.myGrants("lab"), {
        pages: [{ grants: [grant("g1")], next_cursor: null }],
        pageParams: [""],
      });
      const { w, router, switchTo } = await mountPage({ revoke: "g1" });
      expect(router.currentRoute.value.query.revoke).toBe("g1");
      if (row.retry) {
        serve({ acme: [[grant("g9")], "hang"], lab: [[grant("g1")]] });
        await w.get('[data-test="connected-apps-retry"]').trigger("click");
      }
      await switchTo("lab", "Lab");

      expect(router.currentRoute.value.query.revoke).toBeUndefined();
      expect(w.get('[data-test-stub="confirm-message"]').text()).toContain("connection to Lab?");
    },
  );

  it("a second revoke link during a running lookup opens the confirm for the second grant", async () => {
    serve({ acme: [[grant("g9")], { held: [grant("g1")] }] });
    const { w, router } = await mountPage({ revoke: "g1" });
    await router.replace({ path: "/connected-apps", query: { revoke: "g9" } });
    await flushPromises();
    release?.();
    await flushPromises();

    expect(router.currentRoute.value.query.revoke).toBeUndefined();
    await confirmOk(w);
    expect(del.mock.calls).toEqual([["/api/acme/mcp_oauth/grants/me/g9"]]);
  });

  const eu1 = { name: "eu1", web_url: "https://eu1.example.com" };
  it.each([
    { name: "outside a super cluster", region: null, regions: null, links: [] },
    { name: "with no other region", region: { name: "us1", others: [] }, regions: null, links: [] },
    {
      name: "with one other region",
      region: { name: "us1", others: [eu1] },
      regions: ["us1", "eu1"],
      links: ["https://eu1.example.com/web/connected-apps?org_identifier=acme"],
    },
    {
      name: "with three other regions",
      region: {
        name: "us1",
        others: [
          { name: "ap1", web_url: "https://ap1.example.com" },
          eu1,
          { name: "in1", web_url: "http://in1.example.com" },
        ],
      },
      regions: ["us1", "ap1", "eu1", "in1"],
      links: [
        "https://ap1.example.com/web/connected-apps?org_identifier=acme",
        "https://eu1.example.com/web/connected-apps?org_identifier=acme",
        "http://in1.example.com/web/connected-apps?org_identifier=acme",
      ],
    },
    {
      name: "with four other regions, counted and listed in the popover",
      region: {
        name: "us1",
        others: [
          { name: "ap1", web_url: "https://ap1.example.com" },
          { name: "eu1", web_url: null },
          { name: "in1", web_url: "https://in1.example.com" },
          { name: "jp1", web_url: "https://jp1.example.com" },
        ],
      },
      summary: 4,
      regions: ["us1", "ap1", "eu1", "in1", "jp1"],
      links: [
        "https://ap1.example.com/web/connected-apps?org_identifier=acme",
        "https://in1.example.com/web/connected-apps?org_identifier=acme",
        "https://jp1.example.com/web/connected-apps?org_identifier=acme",
      ],
    },
    {
      name: "with regions that have no usable address",
      region: {
        name: "us1",
        others: [
          { name: "ap1", web_url: null },
          { name: "eu1", web_url: "javascript:alert(1)" },
          { name: "in1", web_url: "/in1" },
        ],
      },
      regions: ["us1", "ap1", "eu1", "in1"],
      links: [],
    },
    {
      name: "while a notice holds the slot",
      region: { name: "us1", others: [eu1] },
      query: { revoke: "g7" },
      regions: null,
      links: [],
    },
  ])("the region note $name", async (row) => {
    region = row.region;
    serve({ acme: [[grant("g1")]] });
    const { w } = await mountPage(row.query);

    const note = w.find('[data-test="connected-apps-region-note"]');
    expect(note.exists()).toBe(!!row.regions);
    expect(w.find('[data-test^="connected-apps-notice-"]').exists()).toBe(!!row.query);
    if (!row.regions) return;
    const more = note.find('[data-test="connected-apps-region-more"]');
    expect(more.exists() && more.text().includes(String(row.summary))).toBe(!!row.summary);
    const text = note.text();
    const at = row.regions.map((name) => text.indexOf(name));
    expect(at.every((i, n) => i >= 0 && (n === 0 || i > at[n - 1]))).toBe(true);
    const links = note.findAll("a");
    expect(links.map((a) => a.attributes("href"))).toEqual(row.links);
    for (const a of links) {
      expect([a.attributes("target"), a.attributes("rel")]).toEqual([
        "_blank",
        "noopener noreferrer",
      ]);
    }
  });
});
