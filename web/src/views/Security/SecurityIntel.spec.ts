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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { computed, ref, shallowRef } from "vue";
import type { Router } from "vue-router";
import store from "@/test/unit/helpers/store";
import threatIntel from "@/services/threat_intel";
import securityIntel from "@/services/securityIntel";
import { b64DecodeUnicode } from "@/utils/formatters";
import type { Indicator, IndicatorMatch } from "@/utils/security/intel";
import {
  ATTACKER_IP,
  C2_IP,
  HOUR_US,
  authorOnly,
  grantAll,
  makeSecurityRouter,
  nowMicros,
  okResponse,
  readOnly,
  settle,
  triageOnly,
} from "./__fixtures__/securityFixtures";

const confirmMock = vi.hoisted(() => vi.fn());
const toastMock = vi.hoisted(() => vi.fn());
const sweepRun = vi.hoisted(() => vi.fn());

const matchesRef = shallowRef<IndicatorMatch[]>([]);
const accessLoaded = ref(true);

vi.mock("@/services/threat_intel", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/threat_intel")>());
});
vi.mock("@/services/securityIntel", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityIntel")>());
});
vi.mock("@/composables/security/useIntelSweep", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/security/useIntelSweep")>()),
  useIntelSweep: () => ({
    matches: matchesRef,
    coverage: shallowRef([]),
    streams: shallowRef(["aws_cloudtrail", "okta_auth", "vpc_flow"]),
    unreadStreams: shallowRef([]),
    running: ref(false),
    done: ref(0),
    planned: ref(0),
    partial: ref(false),
    failed: ref(0),
    partialResults: ref(false),
    checked: ref(3),
    total: ref(3),
    lastRunAt: ref(Date.now()),
    run: sweepRun,
  }),
}));
vi.mock("@/composables/security/useSecurityAccess", async (importOriginal) => {
  const f = await import("./__fixtures__/securityFixtures");
  return {
    ...(await importOriginal<typeof import("@/composables/security/useSecurityAccess")>()),
    useSecurityAccess: () => ({
      ...f.mockSecurityAccess(),
      loaded: computed(() => accessLoaded.value),
      canAuthor: computed(() => accessLoaded.value && f.accessGrants.author),
    }),
    loadSecurityAccess: async () => ({ read: true, ...f.accessGrants }),
    isSecurityGated: () => false,
  };
});
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: confirmMock }),
}));
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: (...args: unknown[]) => toastMock(...args),
}));
vi.mock("@/components/security/SecuritySeverityChart.vue", () => ({
  default: { name: "SecuritySeverityChart", template: "<div />" },
}));
vi.mock("@/components/security/SecurityIntelAddDialog.vue", () => ({
  default: { name: "SecurityIntelAddDialog", template: "<div />" },
}));
vi.mock("@/components/security/SecurityIntelImportDialog.vue", () => ({
  default: { name: "SecurityIntelImportDialog", template: "<div />" },
}));
vi.mock("@/lib/overlay/Drawer/ODrawer.vue", async () => {
  const f = await import("./__fixtures__/securityFixtures");
  return f.drawerStubModule;
});

import SecurityIntel from "./SecurityIntel.vue";

const indicator = (over: Partial<Indicator>): Indicator => ({
  indicator: ATTACKER_IP,
  type: "ip",
  severity: "critical",
  confidence: 95,
  source: "abuse.ch Feodo",
  description: "Tor exit node used for the password spray",
  addedAt: "2026-11-01T00:00:00Z",
  expiresAt: "",
  table: "intel_tor_exits",
  ...over,
});

const attacker = indicator({});
const c2 = indicator({
  indicator: C2_IP,
  severity: "high",
  source: "internal-ir",
  description: "Payload host from the certutil download",
});

const sighting = (stream: string, column: string, count: number) => ({
  stream,
  column,
  mode: "exact" as const,
  raw: ATTACKER_IP,
  count,
  first: nowMicros() - 8 * HOUR_US,
  last: nowMicros() - HOUR_US,
});

const torExitsRead = {
  raw: [{}, {}],
  indicators: [attacker, c2],
  rowCount: 2,
  skipped: 0,
  blank: 0,
  columns: ["indicator", "type", "severity", "confidence", "source", "description"],
  hasIndicatorColumn: true,
  complete: true,
  truncated: false,
};

let wrapper: VueWrapper | null = null;
let router: Router;

const mountView = async (start = "/security/intel") => {
  router = await makeSecurityRouter(start);
  wrapper = mount(SecurityIntel, { global: { provide: { store }, plugins: [store, router] } });
  await settle();
  return wrapper;
};

const rowOf = (w: VueWrapper, table: string, text: string) =>
  w.findAll(`[data-test="${table}"] tr`).find((tr) => tr.text().includes(text));

beforeEach(() => {
  grantAll();
  matchesRef.value = [
    {
      indicator: attacker,
      sightings: [
        sighting("aws_cloudtrail", "sourceipaddress", 11),
        sighting("okta_auth", "client_ipaddress", 41),
      ],
      hits: 52,
      first: nowMicros() - 8 * HOUR_US,
      last: nowMicros() - HOUR_US,
    },
  ];
  vi.mocked(threatIntel.listTables).mockResolvedValue([
    {
      name: "intel_tor_exits",
      docs: 2,
      createdAt: Date.now() - 86_400_000,
      feed: null,
      feedUnknown: false,
    },
  ]);
  vi.mocked(threatIntel.readTable).mockResolvedValue(torExitsRead);
  vi.mocked(threatIntel.removeIndicator).mockResolvedValue({ removed: 1 } as never);
  vi.mocked(securityIntel.sightings).mockResolvedValue(okResponse({ series: [] }) as never);
  sweepRun.mockResolvedValue(undefined);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityIntel", () => {
  it("shows the attacker IP as a match with its total sightings", async () => {
    const w = await mountView();
    const row = rowOf(w, "security-intel-matches-table", ATTACKER_IP);
    expect(row?.text()).toContain("52");
    expect(rowOf(w, "security-intel-matches-table", C2_IP)).toBeUndefined();
    expect(sweepRun).toHaveBeenCalledWith(
      "default",
      [attacker, c2],
      expect.objectContaining({ start: expect.any(Number), end: expect.any(Number) }),
      expect.any(AbortSignal),
    );
  });

  it("follows the tab a command palette pick puts in the URL while the page stays open", async () => {
    const w = await mountView();
    expect(w.find('[data-test="security-intel-indicators-table"]').exists()).toBe(false);
    await router.push({ query: { tab: "indicators" } });
    await settle();
    expect(w.find('[data-test="security-intel-indicators-table"]').exists()).toBe(true);
    await router.push({ query: {} });
    await settle();
    expect(w.find('[data-test="security-intel-indicators-table"]').exists()).toBe(false);
  });

  it("lists every loaded indicator on the indicators tab", async () => {
    const w = await mountView("/security/intel?tab=indicators");
    expect(rowOf(w, "security-intel-indicators-table", C2_IP)?.text()).toContain("internal-ir");
    expect(rowOf(w, "security-intel-indicators-table", ATTACKER_IP)?.text()).toContain(
      "abuse.ch Feodo",
    );
  });

  it("hunts a sighting in Events filtered to the matched column", async () => {
    const w = await mountView();
    await rowOf(w, "security-intel-matches-table", ATTACKER_IP)!.trigger("click");
    await flushPromises();
    expect(w.find('[data-test="security-intel-drawer"]').text()).toContain(ATTACKER_IP);
    expect(securityIntel.sightings).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({
        type: "ip",
        indicator: ATTACKER_IP,
        sightings: [
          { stream: "aws_cloudtrail", column: "sourceipaddress", mode: "exact" },
          { stream: "okta_auth", column: "client_ipaddress", mode: "exact" },
        ],
      }),
    );
    const push = vi.spyOn(router, "push");
    await w.find('[data-test="security-intel-hunt-okta_auth-client_ipaddress"]').trigger("click");
    const call = push.mock.calls[0][0] as { path: string; query: Record<string, string> };
    expect(call.path).toBe("/security/events");
    expect(call.query.stream).toBe("okta_auth");
    expect(JSON.parse(b64DecodeUnicode(call.query.filters) ?? "")).toEqual([
      { field: "client_ipaddress", op: "=", value: ATTACKER_IP },
    ]);
  });

  it("removes an indicator from its list after confirmation", async () => {
    confirmMock.mockResolvedValue(true);
    const w = await mountView();
    await rowOf(w, "security-intel-matches-table", ATTACKER_IP)!.trigger("click");
    await flushPromises();
    await w.find('[data-test="security-intel-drawer-remove"]').trigger("click");
    await flushPromises();
    expect(threatIntel.removeIndicator).toHaveBeenCalledWith("default", attacker);
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });
});

describe("SecurityIntel list loading", () => {
  it("shows the readable lists and flags an unreadable one instead of loading forever", async () => {
    vi.mocked(threatIntel.listTables).mockResolvedValue([
      {
        name: "intel_tor_exits",
        docs: 2,
        createdAt: Date.now() - 86_400_000,
        feed: null,
        feedUnknown: false,
      },
      {
        name: "ioc_stuck",
        docs: 9,
        createdAt: Date.now() - 86_400_000,
        feed: null,
        feedUnknown: false,
      },
    ]);
    vi.mocked(threatIntel.readTable).mockImplementation(async (_org, table) => {
      if (table === "ioc_stuck") throw new DOMException("The search was aborted", "AbortError");
      return torExitsRead;
    });
    const w = await mountView("/security/intel?tab=indicators");
    expect(rowOf(w, "security-intel-indicators-table", C2_IP)).toBeDefined();
    expect(w.find('[data-test="security-intel-unread-tables"]').text()).toContain("ioc_stuck");
    expect(w.find('[data-test="security-intel-run-sweep"]').attributes("disabled")).toBeUndefined();
    expect(threatIntel.readTable).toHaveBeenCalledWith("default", "ioc_stuck", {
      signal: expect.any(AbortSignal),
    });
  });

  it("shows a viewer every list's indicators, read through the Security routes", async () => {
    readOnly();
    const w = await mountView("/security/intel?tab=indicators");
    expect(w.find('[data-test="security-intel-access-lock"]').exists()).toBe(false);
    expect(rowOf(w, "security-intel-indicators-table", C2_IP)).toBeDefined();
    expect(w.find('[data-test="security-intel-unread-tables"]').exists()).toBe(false);
  });

  it("opens for a viewer whose list rows are refused, naming the lists instead of locking", async () => {
    readOnly();
    vi.mocked(threatIntel.readTable).mockRejectedValue({
      response: { status: 403, data: { code: 403, message: "Unauthorized Access" } },
      config: { method: "post", url: "/api/default/_search_stream" },
    });
    const w = await mountView("/security/intel?tab=indicators");
    expect(w.find('[data-test="security-intel-access-lock"]').exists()).toBe(false);
    expect(w.find('[data-test="security-intel-tabs"]').exists()).toBe(true);
    expect(w.find('[data-test="security-intel-unread-tables"]').text()).toContain(
      "intel_tor_exits",
    );
  });

  it("points a refused Security list read at the viewer preset", async () => {
    vi.mocked(threatIntel.listTables).mockRejectedValue({
      response: { status: 403, data: { code: 403, message: "Unauthorized Access" } },
      config: { method: "get", url: "/api/default/security/intel/lists" },
    });
    const w = await mountView();
    const lock = w.find('[data-test="security-intel-access-lock"]');
    expect(lock.exists()).toBe(true);
    expect(lock.text()).toContain("Security Viewer");
  });

  it("aborts list reads still in flight when the page closes", async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(threatIntel.readTable).mockImplementation((_org, _table, opts) => {
      signal = opts?.signal;
      return new Promise(() => {});
    });
    await mountView();
    expect(signal?.aborted).toBe(false);
    wrapper!.unmount();
    wrapper = null;
    expect(signal?.aborted).toBe(true);
  });
});

describe("SecurityIntel load lifecycle", () => {
  const STUCK_IP = "203.0.113.66";
  const stuck = indicator({ indicator: STUCK_IP, table: "ioc_stuck" });
  const matchOf = (i: Indicator, hits: number): IndicatorMatch => ({
    indicator: i,
    sightings: [sighting("aws_cloudtrail", "sourceipaddress", hits)],
    hits,
    first: nowMicros() - 8 * HOUR_US,
    last: nowMicros() - HOUR_US,
  });
  const twoLists = () =>
    vi.mocked(threatIntel.listTables).mockResolvedValue([
      { name: "intel_tor_exits", docs: 2, createdAt: null, feed: null, feedUnknown: false },
      { name: "ioc_stuck", docs: 1, createdAt: null, feed: null, feedUnknown: false },
    ]);
  const dialogProp = (w: VueWrapper, name: string) => {
    const attrs = w.findComponent({ name }).vm.$attrs;
    return attrs["unwritable-tables"] ?? attrs.unwritableTables;
  };

  it("drops only the unread list's matches and keeps the readable list's", async () => {
    twoLists();
    matchesRef.value = [matchOf(attacker, 52), matchOf(stuck, 7)];
    vi.mocked(threatIntel.readTable).mockImplementation(async (_org, table) => {
      if (table === "ioc_stuck") throw new DOMException("The search was aborted", "AbortError");
      return torExitsRead;
    });
    const w = await mountView();
    expect(rowOf(w, "security-intel-matches-table", ATTACKER_IP)?.text()).toContain("52");
    expect(rowOf(w, "security-intel-matches-table", STUCK_IP)).toBeUndefined();
    expect(w.find('[data-test="security-intel-stat-matched"]').text()).toMatch(/\D1$/);
    expect(dialogProp(w, "SecurityIntelAddDialog")).toEqual(["ioc_stuck"]);
  });

  it("flags a list read only in part and keeps writes off it", async () => {
    twoLists();
    vi.mocked(threatIntel.readTable).mockImplementation(async (_org, table) =>
      table === "ioc_stuck"
        ? { ...torExitsRead, raw: [{}], indicators: [stuck], rowCount: 1, complete: false }
        : torExitsRead,
    );
    const w = await mountView("/security/intel?tab=indicators");
    expect(rowOf(w, "security-intel-indicators-table", STUCK_IP)).toBeDefined();
    expect(w.find('[data-test="security-intel-incomplete-tables"]').text()).toContain("ioc_stuck");
    expect(w.find('[data-test="security-intel-unread-tables"]').exists()).toBe(false);
    expect(dialogProp(w, "SecurityIntelAddDialog")).toEqual(["ioc_stuck"]);
  });

  it("keeps a list whose feed status is unknown from being written", async () => {
    vi.mocked(threatIntel.listTables).mockResolvedValue([
      { name: "intel_tor_exits", docs: 2, createdAt: null, feed: null, feedUnknown: true },
    ]);
    confirmMock.mockResolvedValue(true);
    const w = await mountView();
    expect(dialogProp(w, "SecurityIntelAddDialog")).toEqual(["intel_tor_exits"]);
    await rowOf(w, "security-intel-matches-table", ATTACKER_IP)!.trigger("click");
    await flushPromises();
    const remove = w.find('[data-test="security-intel-drawer-remove"]');
    expect(remove.attributes("disabled")).toBeDefined();
    await remove.trigger("click");
    await flushPromises();
    expect(threatIntel.removeIndicator).not.toHaveBeenCalled();
  });

  const refreshVia = async (w: VueWrapper) => {
    w.findComponent({ name: "SecurityIntelAddDialog" }).vm.$emit("saved", "intel_tor_exits");
    await settle();
  };

  const writeButtons = (w: VueWrapper) =>
    ["security-intel-add", "security-intel-import"].map(
      (id) => w.find(`[data-test="${id}"]`).attributes("disabled") !== undefined,
    );

  it("keeps Add and Import off while the lists load and after loading them failed", async () => {
    let fail!: (e: Error) => void;
    vi.mocked(threatIntel.listTables).mockReturnValue(new Promise((_r, reject) => (fail = reject)));
    const w = await mountView();
    expect(writeButtons(w)).toEqual([true, true]);
    fail(new Error("streams unavailable"));
    await settle();
    expect(writeButtons(w)).toEqual([true, true]);
    expect(dialogProp(w, "SecurityIntelAddDialog")).toEqual([]);
    expect(w.findComponent({ name: "SecurityIntelAddDialog" }).vm.$attrs.ready).toBe(false);
  });

  it("keeps the tabs, Feeds among them, for an org with no indicator list", async () => {
    vi.mocked(threatIntel.listTables).mockResolvedValue([]);
    const w = await mountView();
    expect(w.find('[data-test="security-intel-empty"]').exists()).toBe(true);
    expect(w.find('[data-test="security-intel-tab-feeds"]').exists()).toBe(true);
  });

  it("turns Add and Import on once the lists load", async () => {
    const w = await mountView();
    expect(writeButtons(w)).toEqual([false, false]);
    expect(w.findComponent({ name: "SecurityIntelAddDialog" }).vm.$attrs.ready).toBe(true);
  });

  it("closes the drawer and keeps Remove off when a refresh loses the list inventory", async () => {
    const w = await mountView();
    await rowOf(w, "security-intel-matches-table", ATTACKER_IP)!.trigger("click");
    await flushPromises();
    expect(w.find('[data-test="security-intel-drawer-remove"]').exists()).toBe(true);
    vi.mocked(threatIntel.listTables).mockRejectedValue(new Error("streams unavailable"));
    await refreshVia(w);
    expect(w.find('[data-test="security-intel-drawer-remove"]').exists()).toBe(false);
    expect(threatIntel.removeIndicator).not.toHaveBeenCalled();
  });

  it("keeps writes off a list read only up to the row limit", async () => {
    vi.mocked(threatIntel.readTable).mockResolvedValue({
      ...torExitsRead,
      rowCount: 10_001,
      complete: false,
      truncated: true,
    });
    const w = await mountView();
    expect(w.find('[data-test="security-intel-truncated"]').exists()).toBe(true);
    expect(dialogProp(w, "SecurityIntelAddDialog")).toEqual(["intel_tor_exits"]);
  });

  it("drops the previous load's warnings when a refresh fails", async () => {
    vi.mocked(threatIntel.readTable).mockResolvedValue({ ...torExitsRead, complete: false });
    const w = await mountView();
    expect(w.find('[data-test="security-intel-incomplete-tables"]').exists()).toBe(true);
    vi.mocked(threatIntel.listTables).mockRejectedValue(new Error("streams unavailable"));
    await refreshVia(w);
    expect(w.find('[data-test="security-intel-incomplete-tables"]').exists()).toBe(false);
    expect(dialogProp(w, "SecurityIntelAddDialog")).toEqual([]);
  });

  it("hides the last sweep's match of an indicator that has since expired", async () => {
    vi.mocked(threatIntel.readTable).mockResolvedValue({
      ...torExitsRead,
      indicators: [{ ...attacker, expiresAt: "2020-01-01T00:00:00Z" }, c2],
    });
    matchesRef.value = [matchOf({ ...attacker, expiresAt: "2020-01-01T00:00:00Z" }, 52)];
    const w = await mountView();
    expect(rowOf(w, "security-intel-matches-table", ATTACKER_IP)).toBeUndefined();
    expect(sweepRun.mock.calls[0][1]).toEqual([c2]);
  });

  it("starts no sweep and shows no stale match when the refresh after a removal fails", async () => {
    confirmMock.mockResolvedValue(true);
    const w = await mountView();
    expect(sweepRun).toHaveBeenCalledTimes(1);
    vi.mocked(threatIntel.listTables).mockRejectedValue(new Error("streams unavailable"));
    await rowOf(w, "security-intel-matches-table", ATTACKER_IP)!.trigger("click");
    await flushPromises();
    await w.find('[data-test="security-intel-drawer-remove"]').trigger("click");
    await settle();
    expect(threatIntel.removeIndicator).toHaveBeenCalled();
    expect(sweepRun).toHaveBeenCalledTimes(1);
    expect(rowOf(w, "security-intel-matches-table", ATTACKER_IP)).toBeUndefined();
  });

  it("cancels the pending read and sweeps nothing when the org is cleared", async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(threatIntel.readTable).mockImplementation((_org, _table, opts) => {
      signal = opts?.signal;
      return new Promise(() => {});
    });
    const org = store.state.selectedOrganization;
    try {
      await mountView();
      store.state.selectedOrganization = {} as never;
      await settle();
      expect(signal?.aborted).toBe(true);
      expect(sweepRun).not.toHaveBeenCalled();
    } finally {
      store.state.selectedOrganization = org;
    }
  });

  it("starts no reads when a removal finishes after the page closed", async () => {
    confirmMock.mockResolvedValue(true);
    let finish!: (v: { removed: number }) => void;
    vi.mocked(threatIntel.removeIndicator).mockReturnValue(
      new Promise((resolve) => (finish = resolve)) as never,
    );
    const w = await mountView();
    await rowOf(w, "security-intel-matches-table", ATTACKER_IP)!.trigger("click");
    await flushPromises();
    await w.find('[data-test="security-intel-drawer-remove"]').trigger("click");
    await flushPromises();
    const reads = vi.mocked(threatIntel.readTable).mock.calls.length;
    w.unmount();
    wrapper = null;
    finish({ removed: 1 });
    await flushPromises();
    expect(threatIntel.readTable).toHaveBeenCalledTimes(reads);
    expect(threatIntel.listTables).toHaveBeenCalledTimes(1);
  });
});

describe("SecurityIntel removal across an org switch", () => {
  const startRemoval = async () => {
    let answer!: (ok: boolean) => void;
    confirmMock.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const w = await mountView();
    await rowOf(w, "security-intel-matches-table", ATTACKER_IP)!.trigger("click");
    await flushPromises();
    await w.find('[data-test="security-intel-drawer-remove"]').trigger("click");
    await flushPromises();
    expect(confirmMock).toHaveBeenCalled();
    return { w, answer };
  };

  it("removes nothing when the org changes before the removal is confirmed", async () => {
    const home = store.state.selectedOrganization;
    try {
      const { answer } = await startRemoval();
      store.state.selectedOrganization = { ...home, identifier: "other_org" };
      answer(true);
      await settle();
      expect(threatIntel.removeIndicator).not.toHaveBeenCalled();
    } finally {
      store.state.selectedOrganization = home;
    }
  });

  it("removes nothing when the page closes before the removal is confirmed", async () => {
    const { w, answer } = await startRemoval();
    w.unmount();
    wrapper = null;
    answer(true);
    await flushPromises();
    expect(threatIntel.removeIndicator).not.toHaveBeenCalled();
  });
});

describe("SecurityIntel authoring access", () => {
  const sel = (id: string) => `[data-test="${id}"]`;
  const openAttacker = async (w: VueWrapper) => {
    await rowOf(w, "security-intel-matches-table", ATTACKER_IP)!.trigger("click");
    await flushPromises();
  };

  it("leaves a triage-only analyst the sweep but no list writes", async () => {
    triageOnly();
    const w = await mountView();
    expect(w.find(sel("security-intel-add")).attributes("disabled")).toBeDefined();
    expect(w.find(sel("security-intel-import")).attributes("disabled")).toBeDefined();
    expect(w.find(sel("security-intel-run-sweep")).attributes("disabled")).toBeUndefined();
    await openAttacker(w);
    expect(w.find(sel("security-intel-drawer-remove")).exists()).toBe(false);
    expect(w.find(sel("security-intel-drawer-hunt")).exists()).toBe(true);
  });

  it("lets an author add, import and remove an indicator", async () => {
    authorOnly();
    const w = await mountView();
    expect(w.find(sel("security-intel-add")).attributes("disabled")).toBeUndefined();
    expect(w.find(sel("security-intel-import")).attributes("disabled")).toBeUndefined();
    await openAttacker(w);
    expect(w.find(sel("security-intel-drawer-remove")).exists()).toBe(true);
  });
  it("locks the page when an older server refuses the enrichment-table list, naming no preset", async () => {
    vi.mocked(threatIntel.listTables).mockRejectedValue({
      response: { status: 403, data: { code: 403, message: "Unauthorized Access" } },
      message: "Request failed with status code 403",
      config: { method: "get", url: "/api/default/streams" },
    });
    const w = await mountView();
    const lock = w.find('[data-test="security-intel-access-lock"]');
    expect(lock.exists()).toBe(true);
    expect(lock.text()).not.toContain("SOC Analyst");
    expect(w.text()).not.toContain("Request failed with status code 403");
    expect(w.find('[data-test="security-intel-tabs"]').exists()).toBe(false);
  });
});

describe("SecurityIntel Command K picks", () => {
  const pick = (action: string, intent: string) =>
    `/security/intel?org_identifier=default&action=${action}&palette_intent=${intent}`;
  const addDialog = (w: VueWrapper) => w.findComponent({ name: "SecurityIntelAddDialog" });
  const importDialog = (w: VueWrapper) => w.findComponent({ name: "SecurityIntelImportDialog" });

  it("opens the add indicator dialog for a pick that arrives with the page, and drops the params", async () => {
    const w = await mountView(pick("add", "a"));
    expect(addDialog(w).vm.$attrs.open).toBe(true);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "default" });
  });

  it("opens the file and feed imports for their picks", async () => {
    const w = await mountView(pick("import", "a"));
    expect(importDialog(w).vm.$attrs.mode).toBe("file");
    wrapper?.unmount();
    const feed = await mountView(pick("importFeed", "a"));
    expect(importDialog(feed).vm.$attrs.mode).toBe("url");
  });

  it("opens the add dialog again on a repeat pick after it was closed", async () => {
    const w = await mountView();
    await router.push(pick("add", "a"));
    await settle();
    expect(addDialog(w).vm.$attrs.open).toBe(true);
    (w.vm as unknown as { showAdd: boolean }).showAdd = false;
    await router.push(pick("add", "b"));
    await settle();
    expect(addDialog(w).vm.$attrs.open).toBe(true);
  });

  it("waits for the access grant before it decides, so a grant that loads after the lists still opens the dialog", async () => {
    accessLoaded.value = false;
    try {
      const w = await mountView(pick("add", "a"));
      expect(addDialog(w).vm.$attrs.open).toBe(false);
      accessLoaded.value = true;
      await settle();
      expect(addDialog(w).vm.$attrs.open).toBe(true);
      expect(router.currentRoute.value.query).toEqual({ org_identifier: "default" });
    } finally {
      accessLoaded.value = true;
    }
  });

  it("opens nothing for a user who cannot author, as the disabled buttons do", async () => {
    triageOnly();
    const w = await mountView(pick("add", "a"));
    expect(addDialog(w).vm.$attrs.open).toBe(false);
    wrapper?.unmount();
    const imported = await mountView(pick("import", "a"));
    expect(importDialog(imported).exists()).toBe(false);
  });

  it("opens nothing while the lists are refused, as the disabled buttons do", async () => {
    vi.mocked(threatIntel.listTables).mockRejectedValue({ response: { status: 403 } });
    const w = await mountView(pick("add", "a"));
    expect(addDialog(w).vm.$attrs.open).toBe(false);
  });

  it("opens nothing for a link without a nonce", async () => {
    const w = await mountView("/security/intel?action=add");
    expect(addDialog(w).vm.$attrs.open).toBe(false);
  });
});
