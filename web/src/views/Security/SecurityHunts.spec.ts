// Copyright 2026 OpenObserve Inc.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import store from "@/test/unit/helpers/store";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import securityHunts, { type Hunt, type HuntTemplate } from "@/services/securityHunts";
import {
  authorOnly,
  makeSecurityRouter,
  okResponse,
  readOnly,
} from "@/views/Security/__fixtures__/securityFixtures";

const confirmMock = vi.hoisted(() => vi.fn());

vi.mock("@/services/securityHunts", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityHunts")>());
});
vi.mock("@/composables/security/useSecurityAccess", async (importOriginal) => {
  const f = await import("./__fixtures__/securityFixtures");
  return {
    ...(await importOriginal<typeof import("@/composables/security/useSecurityAccess")>()),
    useSecurityAccess: f.mockSecurityAccess,
  };
});
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: confirmMock }),
}));
vi.mock("@/lib/overlay/Dropdown/ODropdown.vue", () => ({
  default: { name: "ODropdown", template: `<div><slot name="trigger" /><slot /></div>` },
}));
vi.mock("@/lib/overlay/Dropdown/ODropdownItem.vue", () => ({
  default: {
    name: "ODropdownItem",
    emits: ["select"],
    template: `<button type="button" @click="$emit('select')"><slot /></button>`,
  },
}));

import SecurityHunts from "./SecurityHunts.vue";

let wrapper: VueWrapper | null = null;

const hunt = (over: Partial<Hunt> = {}): Hunt => ({
  id: "h1",
  name: "LOLBins on finance hosts",
  hypothesis: "Living-off-the-land binaries run on WIN-FIN-07",
  techniques: ["T1218"],
  status: "active",
  outcome: null,
  owner: "hunter@acme.io",
  timeRange: { relativeMinutes: 1440 },
  queries: [{ kind: "sql", sql: `SELECT * FROM "sysmon_process"`, stream: "sysmon_process" }],
  schedule: { intervalMinutes: 360, onNew: "notify" },
  lastRun: {
    at: 1_700_000_000_000_000,
    status: "succeeded",
    results: 9,
    new: 1,
    error: null,
    caseId: null,
  },
  templateId: null,
  bookmarkCount: 2,
  createdAt: 1,
  updatedAt: 1,
  canEdit: true,
  ...over,
});

const TEMPLATE: HuntTemplate = {
  id: "password_spray",
  name: "Password spray",
  hypothesis: "One address fails against many users",
  techniques: ["T1110.003"],
  timeRange: { relativeMinutes: 1440 },
  queries: [{ kind: "sql", sql: "SELECT 1", stream: "okta_auth" }],
};

const mountPage = async () => {
  const router = await makeSecurityRouter("/security/hunts");
  wrapper = mount(SecurityHunts, {
    global: {
      provide: { store },
      plugins: [store, router, withQueryClient()],
      stubs: { SecurityNewDetectionDialog: true, SecurityHuntDrawer: true },
    },
  });
  await flushPromises();
  return { w: wrapper, router };
};

const byTest = (w: VueWrapper, test: string) => w.find(`[data-test="${test}"]`);

beforeEach(() => {
  authorOnly();
  vi.mocked(securityHunts.list).mockResolvedValue(
    okResponse({
      hunts: [hunt(), hunt({ id: "h2", name: "Someone else's", canEdit: false, lastRun: null })],
    }) as never,
  );
  vi.mocked(securityHunts.templates).mockResolvedValue(
    okResponse({ templates: [TEMPLATE] }) as never,
  );
  vi.mocked(securityHunts.remove).mockResolvedValue(okResponse({}) as never);
  confirmMock.mockResolvedValue(true);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityHunts", () => {
  it("lists the org's hunts with status, schedule and the new-results tag", async () => {
    const { w } = await mountPage();
    const table = byTest(w, "security-hunts-table").text();
    expect(table).toContain("LOLBins on finance hosts");
    expect(table).toContain("hunter@acme.io");
    expect(table).toContain("Every 6h");
    expect(byTest(w, "security-hunts-new-h1").text()).toBe("1 new");
    expect(byTest(w, "security-hunts-status-h1").text()).toBe("Active");
  });

  it("offers edit and delete only on hunts the caller owns or administers", async () => {
    const { w } = await mountPage();
    expect(w.find('[data-test^="security-hunts-row-edit-h1"]').exists()).toBe(true);
    expect(w.find('[data-test^="security-hunts-row-delete-h1"]').exists()).toBe(true);
    expect(w.find('[data-test^="security-hunts-row-edit-h2"]').exists()).toBe(false);
    expect(w.find('[data-test^="security-hunts-row-delete-h2"]').exists()).toBe(false);
    expect(w.find('[data-test^="security-hunts-row-open-h2"]').exists()).toBe(true);
  });

  it("deletes a hunt after a confirm", async () => {
    const { w } = await mountPage();
    await w.find('[data-test^="security-hunts-row-delete-h1"]').trigger("click");
    await flushPromises();
    expect(confirmMock).toHaveBeenCalled();
    expect(securityHunts.remove).toHaveBeenCalledWith("default", "h1");
  });

  it("opens Events on the hunt's first query with the hunt kept active", async () => {
    const { w, router } = await mountPage();
    await w.find('[data-test^="security-hunts-row-open-h1"]').trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.name).toBe("securityEvents");
    expect(router.currentRoute.value.query).toMatchObject({
      stream: "sysmon_process",
      sql_mode: "true",
      period: "1d",
      hunt_id: "h1",
    });
  });

  it("pre-fills a new hunt from a template", async () => {
    const { w } = await mountPage();
    await byTest(w, "security-hunts-template-password_spray").trigger("click");
    await flushPromises();
    const dialog = w.findComponent({ name: "SecurityHuntDialog" });
    expect(dialog.props("open")).toBe(true);
    expect(dialog.props("draft")).toMatchObject({
      name: "Password spray",
      templateId: "password_spray",
      techniques: ["T1110.003"],
      status: "active",
      schedule: null,
    });
  });

  it("hides creating hunts from a reader", async () => {
    readOnly();
    const { w } = await mountPage();
    expect(byTest(w, "security-hunts-new").exists()).toBe(false);
    expect(byTest(w, "security-hunts-templates").exists()).toBe(false);
    expect(securityHunts.templates).not.toHaveBeenCalled();
  });
});
