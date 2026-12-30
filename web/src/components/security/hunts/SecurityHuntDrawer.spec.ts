// Copyright 2026 OpenObserve Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import securityHunts, { type Hunt } from "@/services/securityHunts";
import { authorOnly, okResponse } from "@/views/Security/__fixtures__/securityFixtures";

vi.mock("@/services/securityHunts", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityHunts")>());
});
vi.mock("@/composables/security/useSecurityAccess", async (importOriginal) => {
  const f = await import("@/views/Security/__fixtures__/securityFixtures");
  return {
    ...(await importOriginal<typeof import("@/composables/security/useSecurityAccess")>()),
    useSecurityAccess: f.mockSecurityAccess,
  };
});
vi.mock("@/lib/overlay/Drawer/ODrawer.vue", async () => {
  const f = await import("@/views/Security/__fixtures__/securityFixtures");
  return f.drawerStubModule;
});

import SecurityHuntDrawer from "./SecurityHuntDrawer.vue";

let wrapper: VueWrapper | null = null;

const hunt = (over: Partial<Hunt> = {}): Hunt => ({
  id: "h1",
  name: "LOLBins",
  hypothesis: "",
  techniques: [],
  status: "active",
  outcome: null,
  owner: "hunter@acme.io",
  timeRange: { relativeMinutes: 1440 },
  queries: [{ kind: "sql", sql: `SELECT * FROM "sysmon_process"`, stream: "sysmon_process" }],
  schedule: { intervalMinutes: 360, onNew: "notify" },
  lastRun: null,
  templateId: null,
  bookmarkCount: 2,
  createdAt: 1,
  updatedAt: 1,
  canEdit: true,
  ...over,
});

const mountDrawer = async (h: Hunt) => {
  wrapper = mount(SecurityHuntDrawer, {
    props: { open: true, orgId: "acme", hunt: h },
    global: { provide: { store }, plugins: [store, withQueryClient()] },
  });
  await flushPromises();
  return wrapper;
};

const byTest = (w: VueWrapper, test: string) => w.find(`[data-test="${test}"]`);

beforeEach(() => {
  authorOnly();
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityHuntDrawer", () => {
  it("says the bookmarks failed to load, with a retry, instead of calling the hunt empty", async () => {
    vi.mocked(securityHunts.bookmarks).mockRejectedValueOnce(new Error("503"));
    const w = await mountDrawer(hunt());
    const section = byTest(w, "security-hunt-drawer-bookmarks");
    expect(section.text()).toContain("2 bookmarks");
    expect(byTest(w, "security-hunt-drawer-no-bookmarks").exists()).toBe(false);
    expect(byTest(w, "security-hunt-drawer-bookmarks-error").exists()).toBe(true);

    vi.mocked(securityHunts.bookmarks).mockResolvedValue(okResponse({ bookmarks: [] }) as never);
    await byTest(w, "security-hunt-drawer-bookmarks-retry").trigger("click");
    await flushPromises();
    expect(byTest(w, "security-hunt-drawer-bookmarks-error").exists()).toBe(false);
    expect(byTest(w, "security-hunt-drawer-no-bookmarks").exists()).toBe(true);
  });

  it("warns when a scheduled run succeeded with partial results", async () => {
    vi.mocked(securityHunts.bookmarks).mockResolvedValue(okResponse({ bookmarks: [] }) as never);
    const lastRun = {
      at: 1_700_000_000_000_000,
      status: "succeeded" as const,
      results: 9,
      new: 0,
      error: "some results are partial",
      caseId: null,
    };
    const w = await mountDrawer(hunt({ lastRun }));
    expect(byTest(w, "security-hunt-drawer-run-problem").text()).toContain(
      "some results are partial",
    );
  });

  it("calls a run whose delivery failed a failure, not a search that never ran", async () => {
    vi.mocked(securityHunts.bookmarks).mockResolvedValue(okResponse({ bookmarks: [] }) as never);
    const run = (status: "error" | "skipped", error: string) => ({
      at: 1_700_000_000_000_000,
      status,
      results: status === "error" ? 9 : 0,
      new: 0,
      error,
      caseId: null,
    });
    const failed = run("error", "the new results could not be filed as a case: db down");
    const w = await mountDrawer(hunt({ lastRun: failed }));
    const text = byTest(w, "security-hunt-drawer-run-problem").text();
    expect(text).toContain("The last scheduled run failed");
    expect(text).not.toContain("did not search");
    await w.setProps({ hunt: hunt({ lastRun: run("skipped", "the owner may not read x") }) });
    expect(byTest(w, "security-hunt-drawer-run-problem").text()).toContain("did not search");
  });
});
