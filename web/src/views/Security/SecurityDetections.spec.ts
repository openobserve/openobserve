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

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import type { Router } from "vue-router";
import store from "@/test/unit/helpers/store";
import alertsService from "@/services/alerts";
import securityCases from "@/services/securityCases";
import { invalidateSiemDetections } from "@/composables/security/useSiemDetections";
import {
  RULE_ACCESS_KEY,
  RULE_STOP_LOGGING,
  alertListResponse,
  authorOnly,
  grantAll,
  historyResponse,
  historySummaryResponse,
  makeSecurityRouter,
  okResponse,
  settle,
  triageOnly,
} from "./__fixtures__/securityFixtures";

const toastMock = vi.hoisted(() => vi.fn());
const confirmMock = vi.hoisted(() => vi.fn());
const lookupGate = vi.hoisted(() => ({ wait: null as Promise<void> | null }));

vi.mock("@/services/alerts", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/alerts")>());
});
vi.mock("@/services/securityCases", async (importOriginal) => {
  const { automockService } = await import("@/test/unit/helpers/mockService");
  return automockService(await importOriginal<typeof import("@/services/securityCases")>());
});
vi.mock("@/composables/security/useSecurityAccess", async (importOriginal) => {
  const f = await import("./__fixtures__/securityFixtures");
  return {
    ...(await importOriginal<typeof import("@/composables/security/useSecurityAccess")>()),
    useSecurityAccess: f.mockSecurityAccess,
    loadSecurityAccess: async () => ({ read: true, ...f.accessGrants }),
    isSecurityGated: () => false,
  };
});
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: (...args: unknown[]) => toastMock(...args),
}));
vi.mock("@/composables/useConfirmDialog", () => ({
  useConfirmDialog: () => ({ confirm: confirmMock }),
}));
vi.mock("@/composables/security/useDetectionAutoResolve", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/composables/security/useDetectionAutoResolve")>();
  return {
    ...real,
    useDetectionAutoResolve: (...args: Parameters<typeof real.useDetectionAutoResolve>) => {
      const one = real.useDetectionAutoResolve(...args);
      return {
        ...one,
        confirmDelete: async (...ask: Parameters<typeof one.confirmDelete>) => {
          await lookupGate.wait;
          return one.confirmDelete(...ask);
        },
      };
    },
  };
});
vi.mock("@/components/security/SecurityNewDetectionDialog.vue", () => ({
  default: { name: "SecurityNewDetectionDialog", template: "<div />" },
}));
vi.mock("@/components/security/SecurityTuningDrawer.vue", () => ({
  default: {
    name: "SecurityTuningDrawer",
    props: ["open", "canAuthor", "canAdmin", "detectionNames", "addAllowlist"],
    template: '<div data-test="tuning-drawer-stub" />',
  },
}));
vi.mock("@/lib/overlay/Drawer/ODrawer.vue", async () => {
  const f = await import("./__fixtures__/securityFixtures");
  return f.drawerStubModule;
});

import SecurityDetections from "./SecurityDetections.vue";

let wrapper: VueWrapper | null = null;
let router: Router;

const mountView = async (start = "/security/detections") => {
  router = await makeSecurityRouter(start);
  wrapper = mount(SecurityDetections, { global: { provide: { store }, plugins: [store, router] } });
  await settle();
  return wrapper;
};

const rowOf = (w: VueWrapper, title: string) =>
  w.findAll('[data-test="security-detections-table"] tr').find((tr) => tr.text().includes(title));

beforeEach(() => {
  grantAll();
  invalidateSiemDetections();
  vi.mocked(alertsService.listByFolderId).mockResolvedValue(alertListResponse() as never);
  vi.mocked(alertsService.getHistorySummary).mockResolvedValue(historySummaryResponse() as never);
  vi.mocked(alertsService.getHistory).mockResolvedValue(historyResponse() as never);
  vi.mocked(alertsService.toggle_state_by_alert_id).mockResolvedValue(okResponse({}) as never);
  vi.mocked(alertsService.delete_by_alert_id).mockResolvedValue(okResponse({}) as never);
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  vi.clearAllMocks();
});

describe("SecurityDetections", () => {
  it("lists only SIEM detections with their stream, technique and 24h firings", async () => {
    const w = await mountView();
    const table = w.find('[data-test="security-detections-table"]');
    expect(table.text()).not.toContain("High_CPU_on_web-01");
    const stop = rowOf(w, RULE_STOP_LOGGING.title);
    expect(stop?.text()).toContain("aws_cloudtrail");
    expect(stop?.text()).toContain("T1562.008");
    expect(stop?.text()).toContain("3");
    expect(rowOf(w, RULE_ACCESS_KEY.title)?.text()).toContain("T1098.001");
    expect(w.find('[data-test="security-detections-stat-all"]').text()).toContain("2");
    expect(w.find('[data-test="security-detections-stat-fired"]').text()).toContain("1");
  });

  it("opens Tuning with each detection's name for scoped suppressions", async () => {
    const w = await mountView();
    expect(w.find('[data-test="tuning-drawer-stub"]').exists()).toBe(false);
    await w.find('[data-test="security-detections-tuning"]').trigger("click");
    const drawer = w.findComponent({ name: "SecurityTuningDrawer" });
    expect(drawer.props("open")).toBe(true);
    expect(drawer.props("detectionNames")).toMatchObject({
      "alert-access-key": expect.any(String),
    });
  });

  it("opens Tuning on arrival from the bulk-install allowlists prompt", async () => {
    const w = await mountView("/security/detections?tuning=allowlists");
    expect(w.findComponent({ name: "SecurityTuningDrawer" }).props("open")).toBe(true);
  });

  it("disables a detection from its row switch", async () => {
    const w = await mountView();
    await w.find('[data-test="security-detections-toggle-alert-stop-logging"]').trigger("click");
    await flushPromises();
    expect(alertsService.toggle_state_by_alert_id).toHaveBeenCalledWith(
      "default",
      "alert-stop-logging",
      false,
      "default",
    );
    expect(toastMock).toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });

  it("opens the drawer from the URL and deletes the detection after confirmation", async () => {
    confirmMock.mockResolvedValue(true);
    const w = await mountView("/security/detections?detection=alert-access-key");
    const drawer = w.find('[data-test="security-detection-drawer"]');
    expect(drawer.text()).toContain(RULE_ACCESS_KEY.title);
    await w.find('[data-test="security-detection-drawer-delete"]').trigger("click");
    await flushPromises();
    expect(confirmMock).toHaveBeenCalled();
    expect(alertsService.delete_by_alert_id).toHaveBeenCalledWith(
      "default",
      "alert-access-key",
      "default",
    );
    expect(rowOf(w, RULE_ACCESS_KEY.title)).toBeUndefined();
  });

  it("ORs two picked stat chips", async () => {
    const w = await mountView();
    await w.get('[data-test="security-detections-stat-fired"]').trigger("click");
    await flushPromises();
    expect(rowOf(w, RULE_STOP_LOGGING.title)).toBeDefined();
    expect(rowOf(w, RULE_ACCESS_KEY.title)).toBeUndefined();
    await w.get('[data-test="security-detections-stat-enabled"]').trigger("click");
    await flushPromises();
    expect(rowOf(w, RULE_STOP_LOGGING.title)).toBeDefined();
    expect(rowOf(w, RULE_ACCESS_KEY.title)).toBeDefined();
  });

  it("disables and deletes the selected detections in bulk, per folder", async () => {
    confirmMock.mockResolvedValue(true);
    vi.mocked(alertsService.bulkToggleState).mockResolvedValue(
      okResponse({ successful: ["alert-stop-logging", "alert-access-key"] }) as never,
    );
    vi.mocked(alertsService.bulkDelete).mockResolvedValue(
      okResponse({ successful: ["alert-access-key"] }) as never,
    );
    const w = await mountView();
    const table = w.findComponent('[data-test="security-detections-table"]');
    table.vm.$emit("update:selectedIds", ["alert-stop-logging", "alert-access-key"]);
    await flushPromises();
    await w.find('[data-test="security-detections-bulk-disable"]').trigger("click");
    await flushPromises();
    expect(alertsService.bulkToggleState).toHaveBeenCalledWith(
      "default",
      false,
      expect.objectContaining({ ids: ["alert-stop-logging", "alert-access-key"] }),
      "default",
    );

    table.vm.$emit("update:selectedIds", ["alert-access-key"]);
    await flushPromises();
    await w.find('[data-test="security-detections-bulk-delete"]').trigger("click");
    await flushPromises();
    expect(confirmMock).toHaveBeenCalled();
    expect(alertsService.bulkDelete).toHaveBeenCalledWith(
      "default",
      { ids: ["alert-access-key"] },
      "default",
    );
    expect(rowOf(w, RULE_ACCESS_KEY.title)).toBeUndefined();
  });

  it("drops the detections a 503 bulk delete reports as already deleted", async () => {
    confirmMock.mockResolvedValue(true);
    vi.mocked(alertsService.bulkDelete).mockRejectedValue({
      response: { status: 503, data: { successful: ["alert-access-key"] } },
    });
    const w = await mountView();
    const table = w.findComponent('[data-test="security-detections-table"]');
    table.vm.$emit("update:selectedIds", ["alert-stop-logging", "alert-access-key"]);
    await flushPromises();
    await w.find('[data-test="security-detections-bulk-delete"]').trigger("click");
    await flushPromises();
    expect(rowOf(w, RULE_ACCESS_KEY.title)).toBeUndefined();
    expect(rowOf(w, RULE_STOP_LOGGING.title)).toBeDefined();
  });

  describe("bulk selection under filters", () => {
    const BOTH = ["alert-stop-logging", "alert-access-key"];
    const select = async (w: VueWrapper, ids: string[]) => {
      w.findComponent('[data-test="security-detections-table"]').vm.$emit(
        "update:selectedIds",
        ids,
      );
      await flushPromises();
    };
    const tableSelection = (w: VueWrapper) =>
      w.findComponent({ name: "OTable" }).props("selectedIds") as string[];

    beforeEach(() => {
      confirmMock.mockResolvedValue(true);
      vi.mocked(alertsService.bulkDelete).mockResolvedValue(okResponse({}) as never);
      vi.mocked(alertsService.bulkToggleState).mockResolvedValue(okResponse({}) as never);
    });

    it("drops selected detections a search hides, so bulk delete confirms and sends only visible ones", async () => {
      const w = await mountView();
      await select(w, BOTH);
      await w.find('[data-test="security-detections-search"] input').setValue("T1098");
      await flushPromises();
      expect(tableSelection(w)).toEqual(["alert-access-key"]);
      await w.find('[data-test="security-detections-bulk-delete"]').trigger("click");
      await flushPromises();
      expect(confirmMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: expect.stringMatching(/\b1\b/) }),
      );
      expect(alertsService.bulkDelete).toHaveBeenCalledWith(
        "default",
        { ids: ["alert-access-key"] },
        "default",
      );
    });

    it("drops selected detections a stat facet hides before a bulk disable", async () => {
      const w = await mountView();
      await select(w, BOTH);
      await w.get('[data-test="security-detections-stat-fired"]').trigger("click");
      await flushPromises();
      expect(tableSelection(w)).toEqual(["alert-stop-logging"]);
      await w.find('[data-test="security-detections-bulk-disable"]').trigger("click");
      await flushPromises();
      expect(alertsService.bulkToggleState).toHaveBeenCalledWith(
        "default",
        false,
        expect.objectContaining({ ids: ["alert-stop-logging"] }),
        "default",
      );
    });

    it("drops selected detections the severity filter hides", async () => {
      const w = await mountView();
      await select(w, BOTH);
      w.findComponent('[data-test="security-detections-severity"]').vm.$emit(
        "update:modelValue",
        "high",
      );
      await flushPromises();
      expect(tableSelection(w)).toEqual(["alert-stop-logging"]);
      await w.find('[data-test="security-detections-bulk-delete"]').trigger("click");
      await flushPromises();
      expect(alertsService.bulkDelete).toHaveBeenCalledWith(
        "default",
        { ids: ["alert-stop-logging"] },
        "default",
      );
    });

    it("keeps a selection that stays visible through a filter change", async () => {
      const w = await mountView();
      await select(w, ["alert-access-key"]);
      await w.find('[data-test="security-detections-search"] input').setValue("T1098");
      await flushPromises();
      expect(tableSelection(w)).toEqual(["alert-access-key"]);
    });

    it("clears the selection when a failed firings load empties the table, and keeps it from coming back", async () => {
      const w = await mountView();
      await w.get('[data-test="security-detections-stat-fired"]').trigger("click");
      await flushPromises();
      await select(w, ["alert-stop-logging"]);
      vi.mocked(alertsService.getHistorySummary).mockRejectedValue(new Error("summary failed"));
      await w.find('[data-test="security-detections-refresh"]').trigger("click");
      await flushPromises();
      expect(w.findComponent({ name: "OTable" }).props("data")).toEqual([]);
      expect(w.find('[data-test="security-detections-firings-error"]').exists()).toBe(true);
      expect(tableSelection(w)).toEqual([]);
      vi.mocked(alertsService.getHistorySummary).mockResolvedValue(
        historySummaryResponse() as never,
      );
      await w.find('[data-test="security-detections-refresh"]').trigger("click");
      await flushPromises();
      expect(w.find('[data-test="security-detections-firings-error"]').exists()).toBe(false);
      expect(tableSelection(w)).toEqual([]);
    });

    it("keeps the selection while a refresh is in flight, and when the same rows return", async () => {
      const w = await mountView();
      await select(w, BOTH);
      let finish: (value: unknown) => void = () => {};
      vi.mocked(alertsService.listByFolderId).mockReturnValue(
        new Promise((resolve) => (finish = resolve)) as never,
      );
      await w.find('[data-test="security-detections-refresh"]').trigger("click");
      await flushPromises();
      expect(tableSelection(w)).toEqual(BOTH);
      finish(alertListResponse());
      await flushPromises();
      expect(tableSelection(w)).toEqual(BOTH);
    });

    it("deletes nothing when the list load fails and the table shows only the error", async () => {
      const w = await mountView();
      await select(w, BOTH);
      vi.mocked(alertsService.listByFolderId).mockRejectedValue(new Error("list failed"));
      await w.find('[data-test="security-detections-refresh"]').trigger("click");
      await flushPromises();
      expect(w.findComponent({ name: "OTable" }).props("error")).toBeTruthy();
      expect(tableSelection(w)).toEqual([]);
      const button = w.find('[data-test="security-detections-bulk-delete"]');
      if (button.exists()) await button.trigger("click");
      await flushPromises();
      expect(alertsService.bulkDelete).not.toHaveBeenCalled();
    });

    it("prunes a row disabled under the Enabled facet even while the firings summary failed", async () => {
      const w = await mountView();
      await w.get('[data-test="security-detections-stat-enabled"]').trigger("click");
      await flushPromises();
      await select(w, BOTH);
      vi.mocked(alertsService.getHistorySummary).mockRejectedValue(new Error("summary failed"));
      await w.find('[data-test="security-detections-refresh"]').trigger("click");
      await flushPromises();
      expect(w.find('[data-test="security-detections-firings-error"]').exists()).toBe(true);
      await w.find('[data-test="security-detections-toggle-alert-stop-logging"]').trigger("click");
      await flushPromises();
      expect(tableSelection(w)).toEqual(["alert-access-key"]);
      await w.get('[data-test="security-detections-stat-enabled"]').trigger("click");
      await flushPromises();
      expect(tableSelection(w)).toEqual(["alert-access-key"]);
    });

    it("drops a detection disabled from its row switch under the Enabled facet, for good", async () => {
      const w = await mountView();
      await w.get('[data-test="security-detections-stat-enabled"]').trigger("click");
      await flushPromises();
      await select(w, BOTH);
      await w.find('[data-test="security-detections-toggle-alert-stop-logging"]').trigger("click");
      await flushPromises();
      expect(tableSelection(w)).toEqual(["alert-access-key"]);
      await w.get('[data-test="security-detections-stat-enabled"]').trigger("click");
      await flushPromises();
      expect(tableSelection(w)).toEqual(["alert-access-key"]);
    });

    it("deletes nothing a search hid while the delete confirm was open", async () => {
      let answer: (ok: boolean) => void = () => {};
      confirmMock.mockReturnValue(new Promise<boolean>((resolve) => (answer = resolve)));
      const w = await mountView();
      await select(w, BOTH);
      await w.find('[data-test="security-detections-bulk-delete"]').trigger("click");
      await flushPromises();
      await w.find('[data-test="security-detections-search"] input').setValue("T1098");
      await flushPromises();
      answer(true);
      await flushPromises();
      expect(alertsService.bulkDelete).not.toHaveBeenCalled();
      expect(tableSelection(w)).toEqual(["alert-access-key"]);
    });

    it("shows no confirm and deletes nothing when a search narrows the selection during the AutoResolve lookup", async () => {
      let release: () => void = () => {};
      lookupGate.wait = new Promise<void>((resolve) => (release = resolve));
      onTestFinished(() => {
        lookupGate.wait = null;
      });
      const w = await mountView();
      await select(w, BOTH);
      await w.find('[data-test="security-detections-bulk-delete"]').trigger("click");
      await flushPromises();
      await w.find('[data-test="security-detections-search"] input').setValue("T1098");
      await flushPromises();
      release();
      await flushPromises();
      expect(confirmMock).not.toHaveBeenCalled();
      expect(alertsService.bulkDelete).not.toHaveBeenCalled();
      expect(tableSelection(w)).toEqual(["alert-access-key"]);
    });
  });

  it("marks a detection whose notifications fail instead of showing it healthy", async () => {
    const listed = alertListResponse() as { data: { list: Record<string, unknown>[] } };
    listed.data.list[0].last_outcome = "notify_failed";
    vi.mocked(alertsService.listByFolderId).mockResolvedValue(listed as never);
    const w = await mountView();
    expect(w.find('[data-test="security-detections-stat-notify-failing"]').text()).toContain("1");
    expect(
      rowOf(w, RULE_STOP_LOGGING.title)
        ?.find('[data-test="security-detections-notify-failing-icon"]')
        .exists(),
    ).toBe(true);
    expect(
      rowOf(w, RULE_ACCESS_KEY.title)
        ?.find('[data-test="security-detections-notify-failing-icon"]')
        .exists(),
    ).toBe(false);
  });

  it("filters the list by search text", async () => {
    const w = await mountView();
    await w.find('[data-test="security-detections-search"] input').setValue("T1098");
    await flushPromises();
    expect(rowOf(w, RULE_ACCESS_KEY.title)).toBeDefined();
    expect(rowOf(w, RULE_STOP_LOGGING.title)).toBeUndefined();
  });
});

describe("SecurityDetections authoring access", () => {
  const sel = (id: string) => `[data-test="${id}"]`;

  it("shows a triage-only analyst no authoring or delete controls", async () => {
    triageOnly();
    const w = await mountView("/security/detections?detection=alert-access-key");
    expect(w.find(sel("security-detections-new")).attributes("disabled")).toBeDefined();
    expect(
      w.find(sel("security-detections-toggle-alert-stop-logging-btn")).attributes("disabled"),
    ).toBeDefined();
    await w.find(sel("security-detections-toggle-alert-stop-logging")).trigger("click");
    await flushPromises();
    expect(alertsService.toggle_state_by_alert_id).not.toHaveBeenCalled();
    expect(w.find(sel("security-detection-drawer-toggle")).exists()).toBe(false);
    expect(w.find(sel("security-detection-drawer-delete")).exists()).toBe(false);
    expect(w.find(sel("security-detection-drawer-view-matches")).exists()).toBe(true);
  });

  it("lets an author create and enable a detection but not delete it", async () => {
    authorOnly();
    const w = await mountView("/security/detections?detection=alert-access-key");
    expect(w.find(sel("security-detections-new")).attributes("disabled")).toBeUndefined();
    expect(
      w.find(sel("security-detections-toggle-alert-stop-logging-btn")).attributes("disabled"),
    ).toBeUndefined();
    expect(w.find(sel("security-detection-drawer-toggle")).exists()).toBe(true);
    expect(w.find(sel("security-detection-drawer-delete")).exists()).toBe(false);
  });
});

describe("SecurityDetections Command K picks", () => {
  const dialog = (w: VueWrapper) => w.findComponent({ name: "SecurityNewDetectionDialog" });
  const drawer = (w: VueWrapper) => w.findComponent({ name: "SecurityTuningDrawer" });
  const pick = (action: string, intent: string) =>
    `/security/detections?org_identifier=default&action=${action}&palette_intent=${intent}`;

  it("opens the new detection dialog for a pick that arrives with the page, and drops the params", async () => {
    const w = await mountView(pick("add", "a"));
    expect(dialog(w).exists()).toBe(true);
    expect(router.currentRoute.value.query).toEqual({ org_identifier: "default" });
  });

  it("opens the dialog again on a repeat pick after it was closed", async () => {
    const w = await mountView();
    await router.push(pick("add", "a"));
    await settle();
    expect(dialog(w).exists()).toBe(true);
    (w.vm as unknown as { showNew: boolean }).showNew = false;
    await router.push(pick("add", "b"));
    await settle();
    expect(dialog(w).exists()).toBe(true);
  });

  it("opens nothing for a user who cannot author, as the disabled button does", async () => {
    triageOnly();
    const w = await mountView(pick("add", "a"));
    expect(dialog(w).exists()).toBe(false);
  });

  it("opens the tuning drawer on its new allowlist form for an allowlist pick", async () => {
    const w = await mountView(pick("addAllowlist", "a"));
    expect(drawer(w).props()).toMatchObject({ open: true, addAllowlist: true });
    expect(router.currentRoute.value.query.action).toBeUndefined();
  });

  it("opens the plain tuning drawer from its button after an allowlist pick was closed", async () => {
    const w = await mountView(pick("addAllowlist", "a"));
    drawer(w).vm.$emit("update:open", false);
    await settle();
    await w.find('[data-test="security-detections-tuning"]').trigger("click");
    expect(drawer(w).props()).toMatchObject({ open: true, addAllowlist: false });
  });

  it("opens no allowlist form for a user who cannot author", async () => {
    triageOnly();
    const w = await mountView(pick("addAllowlist", "a"));
    expect(drawer(w).exists()).toBe(false);
  });

  it("opens nothing for a link without a nonce", async () => {
    const w = await mountView("/security/detections?action=add");
    expect(dialog(w).exists()).toBe(false);
  });
});

describe("SecurityDetections false positive rate", () => {
  const verdicts = (by_detection: Record<string, unknown>) =>
    okResponse({ window: "30d", mtta: {}, mttr: {}, open: {}, closed: {}, by_detection });

  it("shows each detection's rate over 30 days from five verdicts, and n too small below", async () => {
    vi.mocked(securityCases.stats).mockResolvedValue(
      verdicts({
        "alert-stop-logging": { fp: 2, tp: 3, benign: 0, total: 5, fp_rate: 0.4 },
        "alert-access-key": { fp: 1, tp: 1, benign: 0, total: 2, fp_rate: 0.5 },
      }) as never,
    );
    const w = await mountView();
    expect(securityCases.stats).toHaveBeenCalledWith("default", "30d", true);
    expect(w.find('[data-test="security-detections-fp-rate-alert-stop-logging"]').text()).toBe(
      "40%",
    );
    expect(w.find('[data-test="security-detections-fp-rate-alert-access-key"]').text()).toBe(
      "n too small",
    );
  });

  it("sorts rates by value, ahead of detections with too few verdicts and those with none", async () => {
    vi.mocked(securityCases.stats).mockResolvedValue(
      verdicts({
        "alert-stop-logging": { fp: 0, tp: 6, benign: 0, total: 6, fp_rate: 0 },
        "alert-access-key": { fp: 1, tp: 0, benign: 0, total: 1, fp_rate: 1 },
      }) as never,
    );
    const w = await mountView();
    const table = w.findComponent({ name: "OTable" });
    const column = (table.props("columns") as any[]).find((c) => c.id === "fpRate");
    expect(column.sortable).toBe(true);
    const value = (id: string) =>
      column.accessorFn((table.props("data") as any[]).find((r) => r.id === id));
    expect(value("alert-stop-logging")).toBe(0);
    expect(value("alert-access-key")).toBe(-1);
    expect(column.accessorFn({ verdicts: null })).toBe(-2);
  });

  it("reads the verdicts again on refresh, as analysts may have closed cases since", async () => {
    vi.mocked(securityCases.stats).mockResolvedValue(verdicts({}) as never);
    const w = await mountView();
    expect(securityCases.stats).toHaveBeenCalledTimes(1);
    await w.find('[data-test="security-detections-refresh"]').trigger("click");
    await flushPromises();
    expect(securityCases.stats).toHaveBeenCalledTimes(2);
  });
});
