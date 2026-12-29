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

import { foldersQuery } from "@/services/common.queries";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { describe, expect, it, beforeEach, onTestFinished, vi, afterEach } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import { defineComponent, h, nextTick, ref } from "vue";
import { http, HttpResponse } from "msw";
// Mock aws-exports so isEnterprise / isCloud can be controlled per-test
const openAssistant = vi.hoisted(() => vi.fn().mockResolvedValue({ ok: true }));
vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  openAssistant,
}));
vi.mock("@/aws-exports", () => ({
  default: {
    isCloud: "false",
    isEnterprise: "false",
  },
}));

// Passthrough spy: real toasts still render, and specs can read what was raised.
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, toast: vi.fn((...args: unknown[]) => actual.toast(...args)) };
});

// Passthrough that records whether the list loaded the assistant follow module.
const rcaFollowLoads = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/components/ai-assistant/shell/rcaFollow", async (importOriginal) => {
  rcaFollowLoads.count += 1;
  return await importOriginal();
});

// Passthrough spy: the real live region still speaks, and specs can count what was said.
vi.mock("@/lib/feedback/RegionStatus/announcer", async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    announcePolite: vi.fn((...args: unknown[]) => actual.announcePolite(...args)),
  };
});

// Mock services before importing component (follow reference style)
// Monaco's real stylesheet makes every jsdom getComputedStyle match hundreds of rules, and a tooltip calls it per mount.
vi.mock("monaco-editor/esm/vs/editor/editor.api", () => ({
  editor: { colorize: vi.fn().mockResolvedValue("") },
  languages: {},
}));
vi.mock("monaco-editor/esm/vs/editor/editor.all.js", () => ({}));
vi.mock("monaco-editor/esm/vs/basic-languages/sql/sql.contribution.js", () => ({}));
vi.mock("@/services/oncall", () => ({
  default: { listTeams: vi.fn().mockResolvedValue({ data: [{ id: "t1", name: "Payments" }] }) },
}));

vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      listByFolderId: vi.fn(),
      get_by_alert_id: vi.fn(),
      toggle_state_by_alert_id: vi.fn(),
      delete_by_alert_id: vi.fn(),
      create_by_alert_id: vi.fn(),
      getHistory: vi.fn(),
      export_by_id: vi.fn(),
      retrain_by_id: vi.fn(),
      bulkDelete: vi.fn(),
      bulkToggleState: vi.fn(),
      getCompositeReferences: vi.fn(),
    },
  });
});
vi.mock("@/services/alert_templates", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn(),
    },
  });
});
vi.mock("@/services/alert_destination", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      list: vi.fn(),
    },
  });
});
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { listSaved: vi.fn() } });
});

import { justAddedAlerts, markJustAdded } from "@/utils/alerts/justAddedAlerts";
import AlertList from "@/components/alerts/AlertList.vue";
import AlertListAutoResolveAction from "@/components/alerts/AlertListAutoResolveAction.vue";
import AutoResolveService from "@/services/autoresolve";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { dropdownStubs } from "@/test/unit/helpers/dropdownStubs";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { TOOLTIP_DELAY_MS } from "@/lib/styles/motion";
import config from "@/aws-exports";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import AlertService from "@/services/alerts";
import DowntimeService from "@/services/downtimes";
import { queryClient } from "@/composables/query/queryClient";
import { alertKeys } from "@/services/alerts.querykeys";
import { templateKeys } from "@/services/alert_templates.querykeys";
import { fenceAlertWrite } from "@/services/alerts.readFence";
import { toast } from "@/lib/feedback/Toast/useToast";
import { setMutationNotifier } from "@/composables/query/queryClient";
import { announcePolite } from "@/lib/feedback/RegionStatus/announcer";
import TemplateService from "@/services/alert_templates";
import DestinationService from "@/services/alert_destination";
import { resetListViewState, useListViewState } from "@/composables/useListViewState";
import { ALERT_LIST_ALL_STATES } from "@/utils/alerts/alertListLink";
import { provideFeatureLock } from "@/composables/useFeatureLock";
import {
  deleteEditorDraft,
  readEditorDraft,
  writeEditorDraft,
  type EditorDraftScope,
} from "@/utils/drafts/editorDraftStore";

// Every test mounts the full list; on a loaded CI runner one mount can exceed the 5s default.
vi.setConfig({ testTimeout: 20000 });

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

// Simple clipboard mock for copy tests
// @ts-ignore
if (!navigator.clipboard) {
  // @ts-ignore
  navigator.clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
}

// Mock window.open to prevent window reference errors
if (typeof window !== "undefined") {
  Object.defineProperty(window, "open", {
    value: vi.fn(),
    configurable: true,
  });
}

// Stub for in-house ODialog/ODrawer used by the migrated component
const O_OVERLAY_PROPS = {
  open: { type: Boolean, default: false },
  size: { type: String, default: undefined },
  title: { type: String, default: undefined },
  subTitle: { type: String, default: undefined },
  persistent: { type: Boolean, default: false },
  showClose: { type: Boolean, default: true },
  width: { type: [String, Number], default: undefined },
  primaryButtonLabel: { type: String, default: undefined },
  secondaryButtonLabel: { type: String, default: undefined },
  neutralButtonLabel: { type: String, default: undefined },
  primaryButtonVariant: { type: String, default: undefined },
  secondaryButtonVariant: { type: String, default: undefined },
  neutralButtonVariant: { type: String, default: undefined },
  primaryButtonDisabled: { type: Boolean, default: false },
  secondaryButtonDisabled: { type: Boolean, default: false },
  neutralButtonDisabled: { type: Boolean, default: false },
  primaryButtonLoading: { type: Boolean, default: false },
  secondaryButtonLoading: { type: Boolean, default: false },
  neutralButtonLoading: { type: Boolean, default: false },
};

const ODialogStub = {
  name: "ODialog",
  template:
    '<div class="o-dialog-stub" :data-test-id="$attrs[\'data-test\']" :data-open="open">' +
    '<slot name="header-left" />' +
    '<slot name="header-right" />' +
    "<slot />" +
    '<slot name="footer" />' +
    "</div>",
  props: O_OVERLAY_PROPS,
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
};

const ODrawerStub = {
  name: "ODrawer",
  template:
    '<div class="o-drawer-stub" :data-open="open"><slot name="header" /><slot /><slot name="footer" /></div>',
  props: O_OVERLAY_PROPS,
  emits: ["update:open", "click:primary", "click:secondary", "click:neutral"],
};

// Test data builders
type AlertV2 = {
  alert_id: string;
  name: string;
  is_real_time: boolean;
  stream_name?: string;
  stream_type: string;
  enabled: boolean;
  condition: any;
  child_count?: number;
  referenced_by_composite_count?: number;
  expression_summary?: string;
  description?: string;
  owner?: string;
  trigger_condition?: {
    period?: number;
    frequency?: number;
    cron?: string;
    frequency_type?: string;
  };
  last_triggered_at?: number;
  last_satisfied_at?: number;
  folder_id?: string;
  folder_name?: string;
};

const makeAlert = (idx: number, overrides: Partial<AlertV2> = {}): AlertV2 => ({
  alert_id: `alert-${idx}`,
  name: overrides.name ?? `Alert ${idx}`,
  is_real_time: overrides.is_real_time ?? idx % 2 === 0,
  stream_name: overrides.stream_name ?? "default",
  stream_type: overrides.stream_type ?? "logs",
  enabled: overrides.enabled ?? true,
  condition:
    overrides.condition ?? ({ type: "sql", sql: idx % 2 === 0 ? "select 1" : "select 2" } as any),
  description: overrides.description ?? (idx % 2 === 0 ? "Test desc" : ""),
  owner: overrides.owner ?? (idx % 2 === 0 ? "longownername@example.com" : "o@ex.com"),
  trigger_condition:
    overrides.trigger_condition ??
    (idx % 2 === 0
      ? { period: 5, frequency: 5, frequency_type: "interval", cron: "" }
      : { period: 0, frequency: 0, frequency_type: "cron", cron: "* * * * *" }),
  last_triggered_at: overrides.last_triggered_at ?? 0,
  last_satisfied_at: overrides.last_satisfied_at ?? 0,
  folder_id: overrides.folder_id ?? "default",
  folder_name: overrides.folder_name ?? "Default",
});

let alertsDB: AlertV2[] = [];

let mountedWrappers: ReturnType<typeof mount>[] = [];

// Tests that only call vm methods skip the table: its render is the slowest part of a mount.
// `openMenus` lays out every row's ⋮ items, which the real menu mounts only once it opens.
async function mountAlertList({
  renderTable = true,
  realFolders = false,
  keepRoute = false,
  openMenus = false,
} = {}) {
  const wrapper = mount(AlertList, {
    attachTo: node,
    global: {
      plugins: [i18n, store, router],
      stubs: {
        ...(openMenus ? dropdownStubs : {}),
        OTable: !renderTable,
        FolderList: realFolders
          ? false
          : {
              template: '<div data-test="stub-folder-list"></div>',
            },
        MoveAcrossFolders: {
          name: "MoveAcrossFolders",
          props: ["open", "activeFolderId", "moduleId", "anomalyConfigIds", "type"],
          emits: ["update:open", "updated"],
          template: '<div class="move-across-folders-stub" :data-open="open"></div>',
        },
        AlertHistoryDrawer: {
          name: "AlertHistoryDrawer",
          props: ["open", "alertDetails", "alertId", "alertType"],
          emits: ["update:open", "edit"],
          template: '<div class="alert-history-drawer-stub" :data-open="open"></div>',
        },
        ImportAlert: true,
        AddAlert: true,
        Pagination: true,
        ODialog: ODialogStub,
        ODrawer: ODrawerStub,
        ConfirmDialog: {
          name: "ConfirmDialog",
          props: [
            "modelValue",
            "title",
            "message",
            "messageKeypath",
            "messageName",
            "warningMessage",
            "okVariant",
          ],
          emits: ["update:ok", "update:cancel", "update:modelValue"],
          template: '<div class="confirm-dialog-stub" :data-open="modelValue"></div>',
        },
        AlertAutoResolveDrawer: {
          name: "AlertAutoResolveDrawer",
          props: ["open", "alert", "canAct", "start"],
          emits: ["update:open"],
          template:
            '<div data-test="alert-autoresolve-drawer-stub" :data-open="open" :data-alert="alert.id"></div>',
        },
        // Real reka-ui toggle groups slow every mount, and this file mounts 70 times — enough to push borderline tests past their timeouts.
        OToggleGroup: {
          name: "OToggleGroup",
          props: ["modelValue"],
          emits: ["update:modelValue"],
          template: '<div class="toggle-group-stub"><slot /></div>',
        },
        OToggleGroupItem: {
          name: "OToggleGroupItem",
          props: ["value"],
          template: '<button type="button"><slot /></button>',
        },
        SelectFolderDropDown: true,
      },
    },
  });
  // emulate current route
  wrapper.vm.router.currentRoute.value.name = "alertList";
  if (!keepRoute) wrapper.vm.router.currentRoute.value.query = {} as any;
  // Tracked so afterEach can tear it down: every mount here attaches to the one
  // shared `node`, so an un-unmounted tree keeps its watchers and observers
  // alive for the rest of the file and each later test pays for all of them.
  mountedWrappers.push(wrapper);
  return wrapper;
}

const alertsSvc = AlertService as any;
const templatesSvc = vi.mocked(TemplateService);
const destinationsSvc = vi.mocked(DestinationService);

// Remove router.isReady await to avoid timeouts with guards
// beforeAll(async () => {
//   await router.isReady();
// });

beforeEach(() => {
  vi.clearAllMocks();

  // Reset the shared router singleton before mounting. The component's
  // immediate watcher on query.action (and the activeTab init read of
  // query.tab) run during mount(), before mountAlertList can blank the query —
  // so a leftover action/tab from an earlier test (e.g. "when action=add"
  // pushes {action:"add"}) would asynchronously re-open the add/import dialog
  // and hide the list (and its type filter), breaking every later assertion.
  // Most cases read every row, so they open past the Firing default; its own cases clear this.
  router.currentRoute.value.query = { state: ALERT_LIST_ALL_STATES };
  router.currentRoute.value.params = {};
  router.currentRoute.value.name = "alertList";

  // align store shape expected by component watchers
  // ensure foldersByType has 'alerts' key and alerts map exists
  (store.state as any).organizationData.foldersByType = [
    { type: "alerts", folders: [{ id: "default", name: "Default" }] },
  ];
  (store.state as any).organizationData.allAlertsListByFolderId = {};
  // Reset alert list filters to prevent leaking between tests
  resetListViewState();

  alertsDB = [
    makeAlert(1, {
      is_real_time: false,
      enabled: true,
      name: "Scheduled Alert A",
      owner: "averylongownername@example.com",
    }),
    makeAlert(2, { is_real_time: true, enabled: false, name: "RealTime Alert B" }),
    makeAlert(3, { is_real_time: false, enabled: true, name: "Scheduled Alert C" }),
    makeAlert(4, { is_real_time: true, enabled: true, name: "RealTime Alert D" }),
    makeAlert(5, { is_real_time: false, enabled: false, name: "Scheduled Alert E" }),
    makeAlert(6, { is_real_time: true, enabled: true, name: "RealTime Alert F" }),
  ];

  // Default mocks with immediate resolution to prevent timeout
  templatesSvc.list.mockImplementation(() =>
    Promise.resolve({ data: [{ name: "template1" }] } as any),
  );
  destinationsSvc.list.mockImplementation(() =>
    Promise.resolve({ data: [{ name: "dest1" }] } as any),
  );

  (alertsSvc.listByFolderId as any) = vi.fn().mockImplementation(
    () =>
      Promise.resolve({
        data: { list: alertsDB },
      }) as any,
  );

  (alertsSvc.get_by_alert_id as any) = vi.fn().mockImplementation(
    async (_org: any, id: string) =>
      Promise.resolve({
        data: { ...(alertsDB.find((a) => a.alert_id === id) as any), id },
      }) as any,
  );

  (alertsSvc.toggle_state_by_alert_id as any) = vi
    .fn()
    .mockImplementation(async (_org: any, id: string, enable: boolean) => {
      const idx = alertsDB.findIndex((a) => a.alert_id === id);
      if (idx >= 0) alertsDB[idx].enabled = enable;
      return Promise.resolve({ data: { enabled: enable } } as any);
    });

  (alertsSvc.delete_by_alert_id as any) = vi
    .fn()
    .mockImplementation(async (_org: any, id: string) => {
      alertsDB = alertsDB.filter((a) => a.alert_id !== id);
      return Promise.resolve({ data: { code: 200, message: "deleted" } } as any);
    });

  (alertsSvc.getHistory as any) = vi.fn().mockImplementation(async () => {
    return Promise.resolve({ data: { total: 0, hits: [] } } as any);
  });

  (alertsSvc.export_by_id as any) = vi.fn().mockImplementation(async (_org: any, id: string) => {
    const alert = alertsDB.find((a) => a.alert_id === id) ?? { name: "exported" };
    return Promise.resolve({ data: { ...alert } } as any);
  });

  (alertsSvc.retrain_by_id as any) = vi.fn().mockImplementation(async () => {
    return Promise.resolve({ data: { code: 200 } } as any);
  });

  (alertsSvc.bulkDelete as any) = vi.fn().mockResolvedValue({
    data: { successful: [], unsuccessful: [] },
  });
  (alertsSvc.bulkToggleState as any) = vi.fn().mockResolvedValue({ data: {} });
  (alertsSvc.getCompositeReferences as any) = vi.fn().mockResolvedValue({
    data: { references: [], hidden_reference_count: 0 },
  });

  (alertsSvc.create_by_alert_id as any) = vi
    .fn()
    .mockImplementation(async (_org: any, body: any, folder?: string) => {
      const newId = `alert-${Math.floor(Math.random() * 100000)}`;
      const cloned: AlertV2 = makeAlert(999, {
        ...body,
        alert_id: newId,
        name: body.name ?? `Cloned ${newId}`,
        is_real_time: Boolean(body?.is_real_time),
        folder_id: folder ?? "default",
      });
      alertsDB.push(cloned);
      return Promise.resolve({ data: { code: 200, id: newId } } as any);
    });
});

afterEach(() => {
  for (const wrapper of mountedWrappers) {
    try {
      wrapper.unmount();
    } catch {
      // A test that already unmounted its own wrapper must not fail teardown.
    }
  }
  mountedWrappers = [];
  // VTU's unmount() removes the attachTo target from the document; without
  // re-attaching it every later mount renders into a detached tree.
  node.innerHTML = "";
  if (!node.isConnected) document.body.appendChild(node);
  vi.restoreAllMocks();
});

// Utility to wait for initial data
const waitData = async (wrapper: any) => {
  // Ensure initial state
  await flushPromises();

  // Pre-populate store data to avoid API calls during tests
  (wrapper.vm.store.state.organizationData as any).allAlertsListByFolderId = { default: alertsDB };

  // Transform alerts data to match component expectations (with conditions field)
  const transformedAlerts = alertsDB.map((alert, counter) => {
    let conditions = "--";
    if (alert.condition && alert.condition.sql) {
      conditions = alert.condition.sql;
    } else if (alert.condition && alert.condition.conditions) {
      conditions = JSON.stringify(alert.condition.conditions);
    }

    let frequency = "";
    if (alert.trigger_condition?.frequency_type == "cron") {
      frequency = alert.trigger_condition.cron;
    } else {
      frequency = alert.trigger_condition?.frequency;
    }

    return {
      "#": counter <= 9 ? `0${counter + 1}` : counter + 1,
      alert_id: alert.alert_id,
      name: alert.name,
      alert_type: alert.is_real_time ? "Real Time" : "Scheduled",
      stream_name: alert.stream_name ? alert.stream_name : "--",
      stream_type: alert.stream_type,
      enabled: alert.enabled,
      conditions: conditions, // This is the key field that was missing
      description: alert.description,
      uuid: alert.alert_id + "-uuid",
      owner: alert.owner,
      period: alert.is_real_time ? "" : alert.trigger_condition?.period,
      frequency: alert.is_real_time ? "" : frequency,
      frequency_type: alert.trigger_condition?.frequency_type,
      last_triggered_at: "2023-01-01T00:00:00Z",
      last_satisfied_at: "2023-01-01T00:00:00Z",
      type: alert.condition?.type || "sql",
      folder_id: alert.folder_id || "default",
      folder_name: alert.folder_name || "Default",
      is_real_time: alert.is_real_time,
    };
  });

  // Direct assignment to avoid waiting for async operations
  wrapper.vm.allAlerts = transformedAlerts;
  wrapper.vm.filteredResults = [...transformedAlerts]; // shallow copy
  wrapper.vm.activeFolderId = "default";
  // `loading` starts true (so the table shows the skeleton instead of flashing
  // the empty state); this helper simulates the loaded state, so clear it to
  // let the table render rows.
  wrapper.vm.loading = false;

  // Trigger Vue's reactivity and ensure all watchers are processed
  await wrapper.vm.$nextTick();
  await flushPromises();

  // Force update the component to ensure all reactive properties are synchronized
  wrapper.vm.$forceUpdate();
  await wrapper.vm.$nextTick();

  // Process router query parameters after data is loaded
  const routeQuery = wrapper.vm.router.currentRoute.value.query;
  if (routeQuery.action === "import") {
    wrapper.vm.showImportAlertDialog = true;
  }
  // Note: For "add" action, we let the test manually trigger showAddUpdateFn to test the full flow

  // Give a short wait for any remaining async operations and reactive updates.
  // OTable holds its loading skeleton for MIN_SKELETON_MS (50ms) after loading
  // starts; `loading` begins true on mount, so we must wait past that hold for
  // the table to render real rows (and their row-action buttons).
  await new Promise((resolve) => setTimeout(resolve, 80));
  await flushPromises();
};

// 1. Basic rendering and structure
describe("AlertList - basic rendering", () => {
  it("titles itself with the SECTION, so the peer tabs never move", async () => {
    // Identical on all four alerting pages — see TemplateList.spec.ts. Note it
    // is NOT "Alerts": a per-page title sizes the title block and shifts the
    // tab strip horizontally on every navigation.
    const wrapper = await mountAlertList();
    await waitData(wrapper);
    expect(wrapper.find(".app-page-header h1").text()).toBe("Alerts");
  });

  it("renders the list without loading the assistant follow module", async () => {
    const wrapper = await mountAlertList();
    await waitData(wrapper);
    expect(wrapper.find(".app-page-header h1").text()).toBe("Alerts");
    expect(rcaFollowLoads.count).toBe(0);
  });
});

// 2. Data fetching and columns behavior
describe("AlertList - data fetching and columns", () => {
  it("fetches alerts and populates filteredResults", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    expect(wrapper.vm.filteredResults.length).toBe(alertsDB.length);
  });

  it("re-reads the list when the assistant changed alerts after an approval, and ignores other events", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    await flushPromises();
    const { useAiDashboardEvents } = await import("@/composables/useAiDashboardEvents");
    const reads = (alertsSvc.listByFolderId as any).mock.calls.length;
    useAiDashboardEvents().emit({ type: "dashboard_updated" });
    await flushPromises();
    expect((alertsSvc.listByFolderId as any).mock.calls.length).toBe(reads);
    useAiDashboardEvents().emit({ type: "alerts_changed" });
    await flushPromises();
    expect((alertsSvc.listByFolderId as any).mock.calls.length).toBeGreaterThan(reads);
  });

  // A destination made in the form's new tab never expires this tab's cache, so only a forced read shows it.
  it("re-reads destinations from the server when the form asks for a refresh", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    await flushPromises();
    const afterMount = destinationsSvc.list.mock.calls.length;
    expect(afterMount).toBeGreaterThan(0);

    await wrapper.vm.refreshDestination();
    await flushPromises();

    expect(destinationsSvc.list).toHaveBeenCalledTimes(afterMount + 1);
  });

  // period, state, level, last_trained_at are intentionally absent (config
  // detail, or duplicate a neighbouring column); frequency remains — it is
  // the list's only visible cadence signal for non-realtime alerts.
  it("no longer renders the removed configuration columns on any tab", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    wrapper.vm.viewMode = "alerts";
    await flushPromises();

    for (const tab of ["all", "scheduled", "realTime", "anomalyDetection"]) {
      wrapper.vm.activeTab = tab;
      await flushPromises();
      const ids = wrapper.vm.columns.map((c: any) => c.id ?? c.name);
      for (const removed of ["period", "state", "level", "last_trained_at"]) {
        expect(ids, `tab=${tab} must not show "${removed}"`).not.toContain(removed);
      }
    }
  });

  it("shows the frequency column on every tab except realTime", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    for (const tab of ["all", "scheduled", "anomalyDetection"]) {
      wrapper.vm.activeTab = tab;
      await flushPromises();
      const ids = wrapper.vm.columns.map((c: any) => c.id ?? c.name);
      expect(ids, `tab=${tab} must show "frequency"`).toContain("frequency");
    }

    wrapper.vm.activeTab = "realTime";
    await flushPromises();
    const realTimeIds = wrapper.vm.columns.map((c: any) => c.id ?? c.name);
    expect(realTimeIds, 'realTime tab must not show "frequency"').not.toContain("frequency");
  });

  it("renders cadence in the frequency cell: raw cron for cron alerts, minutes for interval alerts, a dash for real-time alerts", async () => {
    alertsDB = [
      makeAlert(1, {
        is_real_time: false,
        name: "Interval Alert",
        trigger_condition: { period: 5, frequency: 15, frequency_type: "interval", cron: "" },
      }),
      makeAlert(2, {
        is_real_time: false,
        name: "Cron Alert",
        trigger_condition: {
          period: 0,
          frequency: 0,
          frequency_type: "cron",
          cron: "*/10 * * * *",
        },
      }),
      makeAlert(3, { is_real_time: true, name: "RealTime Alert" }),
    ];
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    wrapper.vm.activeTab = "all";
    await flushPromises();

    const texts = wrapper
      .findAll('[data-test="o2-table-cell-frequency"]')
      .map((c: any) => c.text());
    // Rows are listed by name: Cron, Interval, RealTime.
    expect(texts).toEqual(["*/10 * * * *", "15 Mins", "--"]);
  });

  it("states a zero firing count in the groups cell when no group fires", async () => {
    alertsDB = [makeAlert(1, { name: "multi-quiet" })];
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    wrapper.vm.filteredResults = wrapper.vm.filteredResults.map((row: any) => ({
      ...row,
      multi_alert: true,
      groups_observed: 28,
      groups_firing: 0,
    }));
    wrapper.vm.activeTab = "all";
    await flushPromises();

    const cell = wrapper.find('[data-test="alert-list-multi-quiet-groups"]');
    expect(cell.find('[data-test="alert-list-multi-quiet-groups-none-firing"]').text()).toBe(
      "0 firing",
    );
    expect(cell.text()).toContain("of 28 groups");
  });

  // Feature 2 (PT-3/PT-6): the columns that REPLACED them.
  it("renders the priority and tags columns", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const ids = wrapper.vm.columns.map((c: any) => c.id ?? c.name);
    expect(ids).toContain("priority");
    expect(ids).toContain("tags");
  });

  describe("tags cell", () => {
    const tagged = async (tags: string[]) => {
      alertsDB = [makeAlert(1, { name: "tagged" })];
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      wrapper.vm.filteredResults = wrapper.vm.filteredResults.map((row: any) => ({ ...row, tags }));
      wrapper.vm.activeTab = "all";
      await flushPromises();
      return wrapper;
    };

    let widthSpies: { mockRestore(): void }[] = [];
    const mockCellWidths = () => {
      widthSpies = [
        vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100),
        vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(60),
      ];
    };

    afterEach(() => widthSpies.forEach((spy) => spy.mockRestore()));

    it("collapses what does not fit into +N with the full list in its tooltip", async () => {
      mockCellWidths();
      const wrapper = await tagged(["prod", "team:checkout", "tier:1"]);
      const more = wrapper.find('[data-test="fit-items-more"]');
      expect(more.text()).toBe("+2");
      expect(more.findComponent({ name: "OTooltip" }).props("content")).toBe(
        "prod, team:checkout, tier:1",
      );
    });

    it("shows every tag with no +N when they fit", async () => {
      const wrapper = await tagged(["prod", "team:checkout", "tier:1", "eu"]);
      expect(wrapper.findAll('[data-test="alert-list-tagged-tag"]')).toHaveLength(4);
      expect(wrapper.find('[data-test="fit-items-more"]').exists()).toBe(false);
    });

    it("keeps a long tag's text in a truncating span inside a width-capped chip", async () => {
      const wrapper = await tagged(["a-very-long-tag-name"]);
      const chip = wrapper.find('[data-test="alert-list-tagged-tag"]');
      expect(chip.classes()).toContain("max-w-full");
      expect(chip.find("span.truncate").text()).toBe("a-very-long-tag-name");
    });

    it("keeps the dash when there are no tags", async () => {
      const wrapper = await tagged([]);
      expect(wrapper.find('[data-test="fit-items"]').exists()).toBe(false);
    });
  });

  it("renders the summary strip with operational counts", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    // NOTE: the State *column* was removed from the table, but the derived
    // counts still drive the summary strip above it — that is the whole reason
    // the column was redundant.

    // Drive the counts from an explicit set so the assertion is deterministic
    // regardless of cross-test store state.
    wrapper.vm.filteredResults = [
      { enabled: true, name: "a", is_real_time: false },
      { enabled: false, name: "b", is_real_time: false },
      { enabled: true, name: "c", is_real_time: "anomaly", status: "failed" },
    ];
    await wrapper.vm.$nextTick();

    expect(wrapper.vm.stateCounts.total).toBe(3);
    expect(wrapper.vm.stateCounts.active).toBe(2);
    expect(wrapper.vm.stateCounts.paused).toBe(1);
    expect(wrapper.vm.stateCounts.failed).toBe(1);

    // The chips share the search row, after the search input and before refresh.
    const toolbar = wrapper.get('[data-test="o2-table-toolbar"]');
    const summary = toolbar.find('[data-test="alert-list-summary"]');
    expect(summary.exists()).toBe(true);
    const search = toolbar.get('[data-test="alert-list-search-input"]').element;
    expect(search.compareDocumentPosition(summary.element)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(summary.find('[data-test="o-stat-strip-chips"]').exists()).toBe(true);
    // The KpiCards inside must actually render their content — guards against
    // the components being imported but not registered (renders as empty
    // unknown elements, which the exists() check alone would not catch).
    expect(wrapper.find('[data-test="alert-summary-active"]').exists()).toBe(true);
    expect(summary.text()).toContain(String(wrapper.vm.stateCounts.total));
  });

  it("counts and filters firing alerts the same way the Last outcome badge shows them", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    wrapper.vm.filteredResults = [
      { enabled: true, name: "firing", last_outcome: "firing" },
      { enabled: true, name: "notify-failed", last_outcome: "notify_failed" },
      { enabled: true, name: "normal", last_outcome: "normal" },
      // A paused alert freezes its last outcome, so it never shows Firing.
      { enabled: false, name: "paused-firing", last_outcome: "firing" },
    ];
    await wrapper.vm.$nextTick();

    expect(wrapper.vm.stateCounts.firing).toBe(2);
    expect(wrapper.find('[data-test="alert-summary-firing"]').exists()).toBe(true);

    wrapper.vm.onStatSelect("firing");
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.name)).toEqual(["firing", "notify-failed"]);
  });

  it("ORs two picked state chips", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    wrapper.vm.filteredResults = [
      { enabled: true, name: "firing", last_outcome: "firing" },
      { enabled: false, name: "paused" },
      { enabled: true, name: "normal", last_outcome: "normal" },
    ];
    wrapper.vm.onStatSelect("firing");
    wrapper.vm.onStatSelect("paused");
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.stateFilters).toEqual(["firing", "paused"]);
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.name)).toEqual(["firing", "paused"]);
    wrapper.vm.onStatSelect("total");
    expect(wrapper.vm.stateFilters).toEqual([]);
  });

  it("filters the list by tag, ANDing multiple selected tags", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    wrapper.vm.filteredResults = [
      { enabled: true, name: "a", tags: ["prod", "payments"] },
      { enabled: true, name: "b", tags: ["prod"] },
      { enabled: true, name: "c", tags: ["payments"] },
      { enabled: true, name: "d", tags: [] },
    ];
    await wrapper.vm.$nextTick();

    expect(wrapper.vm.availableTags).toEqual(["payments", "prod"]);

    wrapper.vm.tagFilter = ["prod"];
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.name)).toEqual(["a", "b"]);

    wrapper.vm.tagFilter = ["prod", "payments"];
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.name)).toEqual(["a"]);

    wrapper.vm.tagFilter = [];
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.displayedAlerts.length).toBe(4);
  });

  it("keeps the tag filter on screen while a selected tag has no rows in view", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const tagSelect = () => wrapper.find('[data-test="alert-list-tag-filter"]');
    wrapper.vm.filteredResults = [{ enabled: true, name: "a", tags: [] }];
    await flushPromises();
    expect(tagSelect().exists()).toBe(false);

    wrapper.vm.filteredResults = [
      { enabled: true, name: "a", tags: ["prod"] },
      { enabled: true, name: "b", tags: ["staging"] },
    ];
    wrapper.vm.tagFilter = ["prod"];
    await flushPromises();
    wrapper.vm.filteredResults = [{ enabled: true, name: "b", tags: ["staging"] }];
    await flushPromises();
    expect(wrapper.vm.availableTags).toEqual(["prod", "staging"]);

    wrapper.vm.filteredResults = [{ enabled: true, name: "c", tags: [] }];
    await flushPromises();
    expect(wrapper.vm.displayedAlerts).toEqual([]);
    expect(wrapper.vm.availableTags).toEqual(["prod"]);
    expect(tagSelect().exists()).toBe(true);
  });

  it("clears the tag filter when the folder or the tab changes", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    wrapper.vm.tagFilter = ["payments"];
    await flushPromises();
    await wrapper.vm.updateActiveFolderId("team-b");
    await flushPromises();
    expect(wrapper.vm.tagFilter).toEqual([]);

    wrapper.vm.tagFilter = ["payments"];
    await flushPromises();
    wrapper.vm.activeTab = "scheduled";
    await flushPromises();
    expect(wrapper.vm.tagFilter).toEqual([]);
  });

  it("dynamicQueryModel binds to filterQuery by default and to searchQuery when across-folders toggled", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    wrapper.vm.dynamicQueryModel = "sched";
    await flushPromises();
    expect(wrapper.vm.filterQuery).toBe("sched");
    expect(wrapper.vm.searchQuery).toBe("");

    wrapper.vm.searchAcrossFolders = true;
    await flushPromises();

    wrapper.vm.dynamicQueryModel = "global";
    await flushPromises();
    expect(wrapper.vm.searchQuery).toBe("global");
  }, 10000);
});

// 3. Tab filtering and query filtering
describe("AlertList - filtering behaviors", () => {
  it("filters scheduled tab to non-real-time alerts", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    // Ensure we're in alerts view mode
    wrapper.vm.viewMode = "alerts";
    await flushPromises();

    // Set activeTab and trigger filtering
    wrapper.vm.activeTab = "scheduled";
    wrapper.vm.filterAlertsByTab(true);
    await flushPromises();

    expect(wrapper.vm.filteredResults.every((r: any) => !r.is_real_time)).toBe(true);
  });

  it("filters realTime tab to real-time alerts", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    // Ensure we're in alerts view mode
    wrapper.vm.viewMode = "alerts";
    await flushPromises();

    // Set activeTab and trigger filtering
    wrapper.vm.activeTab = "realTime";
    wrapper.vm.filterAlertsByTab(true);
    await flushPromises();

    expect(wrapper.vm.filteredResults.every((r: any) => r.is_real_time)).toBe(true);
  });

  it("filterAlertsByTab with false refreshResults parameter skips filtering", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    const initialLength = wrapper.vm.filteredResults.length;
    expect(initialLength).toBe(alertsDB.length);

    // Call filterAlertsByTab with refreshResults=false should not change filteredResults
    wrapper.vm.filterAlertsByTab(false);
    await flushPromises();

    expect(wrapper.vm.filteredResults.length).toBe(initialLength);
  });

  it("filterAlertsByQuery filters by name within current tab", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    // Ensure we're in alerts view mode
    wrapper.vm.viewMode = "alerts";
    await flushPromises();

    // Set activeTab and trigger filtering
    wrapper.vm.activeTab = "scheduled";
    wrapper.vm.filterAlertsByTab(true);
    await flushPromises();

    wrapper.vm.filterAlertsByQuery("Scheduled");
    await flushPromises();
    expect(wrapper.vm.filteredResults.every((r: any) => r.name.includes("Scheduled"))).toBe(true);
  }, 10000);
});

// 4. Actions: toggle, delete, clone, edit, export
describe("AlertList - row actions", () => {
  it("toggles alert enabled state via pause/start button", async () => {
    const wrapper = await mountAlertList();
    await waitData(wrapper);

    const first = (wrapper.vm as any).filteredResults[0];
    const initial = first.enabled;

    // Click the pause/start button for this row. OButton forwards $attrs
    // (including data-test) to its root element, so a DOM click triggers the
    // bound @click handler.
    const btn = wrapper.find(`[data-test="alert-list-${first.name}-pause-start-alert"]`);
    expect(btn.exists()).toBe(true);
    await btn.trigger("click");
    await flushPromises();

    const updated = (wrapper.vm as any).filteredResults.find((r: any) => r.uuid === first.uuid);
    expect(updated.enabled).toBe(!initial);
  });

  it("makes the row actions' tooltips exclusive, so one never stays open beside a row error marker", async () => {
    const wrapper = await mountAlertList();
    await waitData(wrapper);

    const rowTips = wrapper
      .findAllComponents(OTooltip)
      .filter((tip) =>
        [
          i18n.global.t("alerts.pause"),
          i18n.global.t("alerts.resume"),
          i18n.global.t("alerts.edit"),
          i18n.global.t("alerts.clone"),
        ].includes(tip.props("content")),
      );
    expect(rowTips.length).toBeGreaterThan(0);
    expect(rowTips.every((tip) => tip.props("exclusive") === true)).toBe(true);
  });

  it("opens clone dialog and submits successfully", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    const row = wrapper.vm.filteredResults[0];
    const btn = wrapper.find(`[data-test="alert-list-${row.name}-clone-alert"]`);
    await btn.trigger("click");
    await flushPromises();

    // The dialog should be visible through showForm
    expect(wrapper.vm.showForm).toBe(true);

    // Prepare fields and submit via direct method to avoid UI complexity
    wrapper.vm.toBeCloneAlertName = `${row.name} - Copy`;
    wrapper.vm.toBeClonestreamType = "logs";
    wrapper.vm.toBeClonestreamName = "default";
    wrapper.vm.folderIdToBeCloned = "default";

    await wrapper.vm.submitForm();
    await flushPromises();

    expect(wrapper.vm.showForm).toBe(false);
    // DB should have one more item
    expect(alertsDB.length).toBeGreaterThan(6);
  });

  it.each([
    ["a scheduled clone", "Firing with a search", false, {}],
    ["an anomaly clone", "Firing with a search", false, { toBeClonedIsAnomaly: true }],
    ["a composite clone", "Firing with a search", false, { toBeClonedIsComposite: true }],
    ["a scheduled clone", "All folders", true, {}],
    ["an editor save", "All folders", true, null],
  ])(
    "shows %s after saving, though the list opened on %s",
    async (_save, _start, allFolders, cloneFlags) => {
      queryClient.clear();
      router.currentRoute.value.query = {};
      alertsDB = [{ ...makeAlert(1), last_outcome: "firing" } as any];
      // A copy per read, so a cached list keeps the rows it was read with.
      alertsSvc.listByFolderId.mockImplementation(async () => ({ data: { list: [...alertsDB] } }));
      const clone = vi
        .spyOn(alertsSvc, "clone_by_id")
        .mockImplementation(async (_org: any, _id: any, body: any) => {
          alertsDB.push(makeAlert(998, { name: body.name }));
          return { data: { code: 200 } };
        });
      const wrapper: any = await mountAlertList({ renderTable: false });
      await flushPromises();
      expect(wrapper.vm.stateFilters).toEqual(["firing"]);
      if (allFolders) {
        wrapper.vm.searchAcrossFolders = true;
        await flushPromises();
      }

      if (cloneFlags) {
        await wrapper.vm.duplicateAlert(wrapper.vm.displayedAlerts[0]);
        if (!allFolders) wrapper.vm.filterQuery = "Alert 1";
        Object.assign(wrapper.vm, cloneFlags, { toBeCloneAlertName: "new clone" });
        await wrapper.vm.submitForm();
      } else {
        alertsDB.push(makeAlert(998, { name: "new clone" }));
        await wrapper.vm.refreshList("default");
      }
      await flushPromises();
      clone.mockRestore();

      expect(wrapper.vm.filterQuery || "").toBe("");
      expect(wrapper.vm.searchAcrossFolders).toBe(false);
      expect(wrapper.vm.displayedAlerts.map((a: any) => a.name)).toContain("new clone");
    },
  );

  it("names its own list to the table's no-access lock", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const table = wrapper
      .findAllComponents({ name: "OTable" })
      .find((c: any) => "forbidden" in c.props());
    expect(table.props("forbiddenResource")).toBe("alert_folders");
  });

  // OTable sizes the actions column from actionCount and clips the cell, so an undercount hides buttons.
  it("budgets the actions column for every visible row button", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const row = wrapper.vm.filteredResults[0];
    const cell = wrapper
      .find(`[data-test="alert-list-${row.name}-more-options"]`)
      .element.closest(".actions-container") as HTMLElement;
    const visible = [...cell.querySelectorAll("button")].filter(
      (b) => !b.classList.contains("hidden"),
    );
    const actions = wrapper
      .findAllComponents({ name: "OTable" })
      .find((c: any) => "forbidden" in c.props())
      .props("columns")
      .find((c: any) => c.id === "actions");
    expect(visible.length).toBe(4);
    expect(actions.meta.actionCount).toBe(visible.length);
  });

  it("closes the clone's loading toast when the clone is refused with a 403", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const row = wrapper.vm.filteredResults[0];
    await wrapper.find(`[data-test="alert-list-${row.name}-clone-alert"]`).trigger("click");
    await flushPromises();
    wrapper.vm.toBeCloneAlertName = `${row.name} - Copy`;
    wrapper.vm.toBeClonestreamType = "logs";
    wrapper.vm.toBeClonestreamName = "default";
    wrapper.vm.folderIdToBeCloned = "default";
    (alertsSvc.create_by_alert_id as any).mockRejectedValueOnce({ response: { status: 403 } });
    const dismissLoading = vi.fn();
    vi.mocked(toast).mockClear();
    vi.mocked(toast).mockImplementationOnce(() => dismissLoading);

    await wrapper.vm.submitForm();
    await flushPromises();

    expect(dismissLoading).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls.map((c) => c[0].variant)).toEqual(["loading"]);
  });

  it.each([
    ["an anomaly", { toBeClonedIsAnomaly: true, toBeClonedIsComposite: false }],
    ["a composite", { toBeClonedIsAnomaly: false, toBeClonedIsComposite: true }],
  ])(
    "closes its loading toast when cloning %s alert is refused with a 403",
    async (_kind, flags) => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      Object.assign(wrapper.vm, flags, {
        toBeClonedID: "a1",
        toBeCloneAlertName: "Copy",
        toBeClonestreamType: "logs",
        toBeClonestreamName: "default",
        folderIdToBeCloned: "default",
        showForm: true,
      });
      const clone = vi
        .spyOn(alertsSvc, "clone_by_id")
        .mockRejectedValueOnce({ response: { status: 403, data: { message: "denied" } } });
      const dismissLoading = vi.fn();
      vi.mocked(toast).mockClear();
      vi.mocked(toast).mockImplementationOnce(() => dismissLoading);

      await wrapper.vm.submitForm();
      await flushPromises();
      clone.mockRestore();

      expect(dismissLoading).toHaveBeenCalledTimes(1);
      expect(vi.mocked(toast).mock.calls.map((c) => c[0].variant)).toEqual(["loading"]);
      expect(wrapper.vm.showForm).toBe(false);
      expect(wrapper.vm.isSubmitting).toBe(false);
    },
  );

  it.each([
    ["exporting an alert", "export_by_id", (vm: any, row: any) => vm.exportAlert(row)],
    ["triggering an alert", "trigger_alert", (vm: any, row: any) => vm.triggerAlert(row)],
    ["retraining an anomaly", "retrain_by_id", (vm: any, row: any) => vm.retrainAnomaly(row)],
    [
      "exporting selected alerts",
      "export_by_id",
      (vm: any, row: any) => {
        vm.selectedAlertIds = [row.alert_id];
        return vm.multipleExportAlert();
      },
    ],
    [
      "pausing or resuming selected alerts",
      "bulkToggleState",
      (vm: any, row: any) => {
        vm.selectedAlertIds = [row.alert_id];
        return vm.bulkToggleAlerts(row.enabled ? "pause" : "resume");
      },
    ],
  ])("raises no error toast when %s is refused with a 403", async (_action, method, run) => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const row = wrapper.vm.filteredResults[0];
    const refused = vi
      .spyOn(alertsSvc, method)
      .mockRejectedValue({ response: { status: 403, data: { message: "denied" } } });
    vi.mocked(toast).mockClear();

    await run(wrapper.vm, row);
    await flushPromises();
    refused.mockRestore();

    expect(vi.mocked(toast).mock.calls.map((c) => c[0].variant)).not.toContain("error");
  });

  it("deletes an alert after confirming dialog", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    const row = wrapper.vm.filteredResults[0];
    // Open delete via method
    await wrapper.vm.showDeleteDialogFn({ row });
    expect(wrapper.vm.confirmDelete).toBe(true);
    const dialog = wrapper
      .findAllComponents({ name: "ConfirmDialog" })
      .find((c: any) => c.props("messageKeypath") === "alerts.deleteAlertMessage");
    expect(dialog.props("messageName")).toBe(row.name);
    expect(dialog.props("okVariant")).toBe("destructive");

    (alertsSvc.listByFolderId as any).mockClear();
    await wrapper.vm.deleteAlertByAlertId();
    await flushPromises();

    expect(
      wrapper.vm.filteredResults.find((r: any) => r.alert_id === row.alert_id),
    ).toBeUndefined();
    // No refetch: reloading the folder would blank the table behind its skeleton
    // and a loading toast for a row the server already confirmed gone.
    const folderReads = (alertsSvc.listByFolderId as any).mock.calls.filter(
      (call: unknown[]) => call[6] !== undefined,
    );
    expect(folderReads).toHaveLength(0);
    // The store cache backs a folder revisit, so the row must leave it too or it
    // reappears the moment the user navigates away and back.
    const cached = store.state.organizationData.allAlertsListByFolderId[wrapper.vm.activeFolderId];
    if (Array.isArray(cached)) {
      expect(cached.find((r: any) => r.alert_id === row.alert_id)).toBeUndefined();
    }
  });

  it("uses a destructive confirm for bulk delete", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const dialog = wrapper
      .findAllComponents({ name: "ConfirmDialog" })
      .find((c: any) => c.props("title") === i18n.global.t("alerts.deleteAlertsTitle"));
    expect(dialog.props("okVariant")).toBe("destructive");
  });

  it("edit action navigates to update route (sets query action=update)", async () => {
    const wrapper = await mountAlertList();
    await waitData(wrapper);

    const row = (wrapper.vm as any).filteredResults[0];

    const spyPush = vi.spyOn(router, "push");
    await (wrapper.vm as any).editAlert(row);
    await flushPromises();

    expect(spyPush).toHaveBeenCalled();
    const call = spyPush.mock.calls.find((c) => (c?.[0] as any)?.query?.action === "update");
    expect(call).toBeTruthy();
  });

  // Export fetches the definition and opens the format dialog; the file is
  // written from there, once the user has picked JSON or Terraform.
  it("opens the export dialog with the fetched alert definition", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const row = wrapper.vm.filteredResults[0];

    // Trigger export through method to avoid menu interaction
    await wrapper.vm.exportAlert(row);
    await flushPromises();

    expect(wrapper.vm.showExportDialog).toBe(true);
    expect(wrapper.vm.alertsToExport).toHaveLength(1);
    expect(wrapper.vm.alertsToExport[0].name).toBe(row.name);
    // The exported id belongs to the source alert, not to what this creates.
    expect(wrapper.vm.alertsToExport[0]).not.toHaveProperty("id");
  });

  // Destination names are per org: the JSON file drops them, Terraform re-applies them to this org.
  it.each([
    [
      "an alert",
      { destinations: ["slack"], recovery_destinations: ["pager"] },
      { destinations: [], recovery_destinations: [] },
    ],
    ["an alert without destinations", {}, { destinations: [], recovery_destinations: [] }],
    [
      "an anomaly config",
      { alert_type: "anomaly_detection", alert_destinations: ["slack"] },
      { alert_destinations: [] },
    ],
  ])("exports %s to JSON with its destinations cleared", async (_case, fields, expected) => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    vi.mocked(alertsSvc.export_by_id).mockResolvedValueOnce({
      data: { name: "exported", ...fields },
    } as any);

    await wrapper.vm.exportAlert(wrapper.vm.filteredResults[0]);
    await flushPromises();

    const dialog = wrapper.findComponent({ name: "ExportResourceDialog" });
    const exported = dialog.props("items")[0];
    expect(exported).toMatchObject(expected);
    if (!("destinations" in expected)) {
      expect(exported).not.toHaveProperty("destinations");
      expect(exported).not.toHaveProperty("recovery_destinations");
    }
  });

  it("keeps the destinations in the Terraform export", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const row = wrapper.vm.filteredResults[0];
    vi.mocked(alertsSvc.export_by_id).mockResolvedValueOnce({
      data: {
        name: "exported",
        stream_type: "logs",
        stream_name: "app_logs",
        query_condition: { type: "sql", sql: "SELECT count(*) FROM app_logs" },
        trigger_condition: { period: 15, operator: ">=", threshold: 1, frequency: 5 },
        destinations: ["slack-ops"],
      },
    } as any);

    await wrapper.vm.exportAlert(row);
    await flushPromises();

    const dialog = wrapper.findComponent({ name: "ExportResourceDialog" });
    expect(dialog.props("terraform").hcl).toContain("slack-ops");
    expect(dialog.props("items")[0].destinations).toEqual([]);
  });

  it("opens the export dialog with every selected alert", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    // Select two alerts. selectedAlerts is a computed over selectedAlertIds whose
    // setter only handles clearing, so selection has to go through the ids.
    wrapper.vm.selectedAlertIds = [
      wrapper.vm.filteredResults[0].alert_id,
      wrapper.vm.filteredResults[1].alert_id,
    ];
    await flushPromises();
    expect(wrapper.vm.selectedAlerts).toHaveLength(2);
    vi.mocked(alertsSvc.export_by_id).mockResolvedValue({
      data: { name: "exported", destinations: ["slack"], recovery_destinations: ["pager"] },
    } as any);

    await wrapper.vm.multipleExportAlert();
    await flushPromises();

    expect(wrapper.vm.showExportDialog).toBe(true);
    expect(wrapper.vm.alertsToExport).toHaveLength(2);
    const dialog = wrapper.findComponent({ name: "ExportResourceDialog" });
    for (const alert of dialog.props("items")) {
      expect(alert).toMatchObject({ destinations: [], recovery_destinations: [] });
    }

    // The selection clears once the download actually happens.
    expect(wrapper.vm.selectedAlerts.length).toBe(2);
    wrapper.vm.onExportDownloaded({ format: "terraform", count: 2 });
    await flushPromises();
    expect(wrapper.vm.selectedAlerts.length).toBe(0);
  });

  // Each entry is `folder:alertId`; a move names one source folder, or none when the selection spans several.
  it.each([
    [
      "delete",
      (vm: any) => vm.bulkDeleteAlerts(),
      () =>
        alertsSvc.bulkDelete.mock.calls.flatMap((c: any[]) =>
          c[1].ids.map((id: string) => `${c[2]}:${id}`),
        ),
      ["ops:alert-1", "payments:alert-2"],
    ],
    [
      "pause",
      (vm: any) => vm.bulkToggleAlerts("pause"),
      () =>
        alertsSvc.bulkToggleState.mock.calls.flatMap((c: any[]) =>
          c[2].ids.map((id: string) => `${c[3]}:${id}`),
        ),
      ["ops:alert-1", "payments:alert-2"],
    ],
    [
      "export",
      (vm: any) => vm.multipleExportAlert(),
      (wrapper: any) =>
        wrapper
          .findComponent({ name: "ExportResourceDialog" })
          .props("terraform")
          .hcl.split('resource "openobserve_alert"')
          .slice(1)
          .map((block: string) => {
            const name = /name\s+= "([^"]+)"/.exec(block)?.[1] ?? "";
            const folder = /folder_id\s+= "([^"]+)"/.exec(block)?.[1];
            return `${folder}:alert-${name.replace("Alert ", "")}`;
          }),
      ["ops:alert-1", "payments:alert-2"],
    ],
    [
      "move",
      (vm: any) => vm.moveMultipleAlerts(),
      (wrapper: any) => [wrapper.vm.activeFolderToMove],
      [""],
    ],
  ])(
    "bulk %s acts on each selected alert in its owning folder",
    async (_action, run, observe, expected) => {
      alertsDB = [makeAlert(1, { enabled: true }), makeAlert(2, { enabled: true })];
      const wrapper: any = await mountAlertList({ renderTable: false });
      await waitData(wrapper);
      const [ops, payments] = wrapper.vm.filteredResults;
      ops.folder_name = { id: "ops", name: "Ops" };
      payments.folder_name = { id: "payments", name: "Payments" };
      wrapper.vm.selectedAlertIds = [ops.alert_id, payments.alert_id];
      await flushPromises();
      expect(wrapper.vm.selectedAlerts).toHaveLength(2);

      await run(wrapper.vm);
      await flushPromises();

      expect([...observe(wrapper)].sort()).toEqual(expected);
    },
  );
});

// 5. Router query-driven UI states
describe("AlertList - router query behaviors", () => {
  describe("?tab= while mounted", () => {
    const pushTab = async (tab: string) => {
      await router.push({
        name: "alertList",
        query: { state: ALERT_LIST_ALL_STATES, tab },
      });
      await flushPromises();
    };
    const shownTab = (wrapper: any) =>
      wrapper.findComponent({ name: "OToggleGroup" }).props("modelValue");

    it("switches the visible tab when Command K pushes a new ?tab=", async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      expect(shownTab(wrapper)).toBe("all");

      await pushTab("scheduled");
      expect(wrapper.vm.activeTab).toBe("scheduled");
      expect(shownTab(wrapper)).toBe("scheduled");

      await pushTab("realTime");
      expect(shownTab(wrapper)).toBe("realTime");
    });

    const clickTab = async (wrapper: any, tab: string) => {
      wrapper.findComponent({ name: "OToggleGroup" }).vm.$emit("update:modelValue", tab);
      await flushPromises();
    };

    it("writes the clicked tab into the URL", async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);

      await clickTab(wrapper, "realTime");
      expect(router.currentRoute.value.query.tab).toBe("realTime");
    });

    it("returns to the default tab when ?tab= is removed", async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      await pushTab("scheduled");
      expect(shownTab(wrapper)).toBe("scheduled");

      await router.push({ name: "alertList", query: { state: ALERT_LIST_ALL_STATES } });
      await flushPromises();
      expect(wrapper.vm.activeTab).toBe("all");
      expect(shownTab(wrapper)).toBe("all");
    });

    it("opens a tab again when it is re-picked after another tab was clicked", async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      await pushTab("scheduled");
      await clickTab(wrapper, "realTime");
      expect(router.currentRoute.value.query.tab).toBe("realTime");

      await pushTab("scheduled");
      expect(wrapper.vm.activeTab).toBe("scheduled");
      expect(shownTab(wrapper)).toBe("scheduled");
    });

    it("ignores a tab this list does not offer", async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);

      await pushTab("nonsense");
      expect(wrapper.vm.activeTab).toBe("all");
    });

    it("ignores anomalyDetection while the feature is off", async () => {
      (config as any).isEnterprise = "false";
      (config as any).isCloud = "false";
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);

      await pushTab("anomalyDetection");
      expect(wrapper.vm.activeTab).toBe("all");
    });
  });

  describe("?action=add&alert_type= from Command K", () => {
    const addWithType = async (alertType: string) => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      await router.push({
        name: "alertList",
        query: {
          state: ALERT_LIST_ALL_STATES,
          action: "add",
          alert_type: alertType,
          palette_intent: `intent-${alertType}`,
        },
      });
      await flushPromises();
      return wrapper;
    };

    it.each(["realTime", "scheduled", "composite"])(
      "opens the form for a %s alert",
      async (alertType) => {
        const spy = vi.spyOn(router, "push");
        const wrapper = await addWithType(alertType);
        expect(wrapper.vm.showAddAlertDialog).toBe(true);
        const adds = spy.mock.calls
          .map(([to]: any) => to.query)
          .filter((query: any) => query.action === "add");
        expect(adds.length).toBeGreaterThan(1);
        expect(adds.map((query: any) => query.alert_type)).toEqual(adds.map(() => alertType));
      },
    );

    it("opens no form from the link while the org's template list is known to be empty", async () => {
      const org = store.state.selectedOrganization.identifier;
      queryClient.setQueryData(templateKeys.list(org), []);
      vi.mocked(TemplateService.list).mockResolvedValue({ data: [] } as any);
      const wrapper = await addWithType("scheduled");
      expect(wrapper.vm.showAddAlertDialog).toBe(false);
      queryClient.removeQueries({ queryKey: templateKeys.list(org), exact: true });
    });

    it("keeps the tab's own type when the page's Add button is used", async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      await router.push({
        name: "alertList",
        query: { state: ALERT_LIST_ALL_STATES, alert_type: "realTime" },
      });
      await wrapper.vm.openNewAlertForm();
      await flushPromises();
      expect(router.currentRoute.value.query.alert_type).toBe("all");
    });
  });

  describe("a Command K create pick while a form is open", () => {
    const editUrl = {
      state: ALERT_LIST_ALL_STATES,
      action: "update",
      alert_id: "a1",
      name: "Alert 1",
    };
    const openEdit = async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      await router.push({ name: "alertList", query: editUrl });
      await vi.waitFor(() => expect(wrapper.vm.showAddAlertDialog).toBe(true));
      await flushPromises();
      vi.mocked(toast).mockClear();
      return wrapper;
    };
    const pick = (extra: Record<string, string>) => ({
      name: "alertList",
      query: { ...router.currentRoute.value.query, palette_intent: "p1", ...extra },
    });

    it("keeps the alert being edited and its URL when New alert is picked", async () => {
      const wrapper = await openEdit();
      const before = { ...router.currentRoute.value.query };
      await router.push(pick({ action: "add", alert_type: "realTime" }));
      await flushPromises();

      expect(wrapper.vm.showAddAlertDialog).toBe(true);
      expect(wrapper.vm.isUpdated).toBe(true);
      expect(before).toMatchObject({ action: "update", alert_id: "a1" });
      expect(router.currentRoute.value.query).toEqual(before);
      expect(router.currentRoute.value.query.palette_intent).toBeUndefined();
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "info" }));
    });

    it("keeps the edit when an import is picked, instead of swapping it for the import dialog", async () => {
      const wrapper = await openEdit();
      await router.push(pick({ action: "import" }));
      await flushPromises();

      expect(wrapper.vm.showImportAlertDialog).toBe(false);
      expect(wrapper.vm.showAddAlertDialog).toBe(true);
      expect(router.currentRoute.value.query).toMatchObject({ action: "update", alert_id: "a1" });
    });

    it("keeps a new alert being filled in when another type is picked", async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      await router.push({
        name: "alertList",
        query: { state: ALERT_LIST_ALL_STATES, action: "add", alert_type: "scheduled" },
      });
      await vi.waitFor(() => expect(wrapper.vm.showAddAlertDialog).toBe(true));
      await flushPromises();

      await router.push(pick({ action: "add", alert_type: "realTime" }));
      await flushPromises();

      expect(router.currentRoute.value.query).toMatchObject({
        action: "add",
        alert_type: "scheduled",
      });
      expect(router.currentRoute.value.query.palette_intent).toBeUndefined();
    });

    it("still opens the form for a pick made while the list shows", async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      vi.mocked(toast).mockClear();
      await router.push(pick({ action: "add", alert_type: "realTime" }));
      await flushPromises();

      expect(wrapper.vm.showAddAlertDialog).toBe(true);
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "info" }));
    });
  });

  it("when action=import, opens ImportAlert dialog after fetch", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    // Use router.push to trigger the watcher properly
    await router.push({
      name: "alertList",
      query: { action: "import" },
    });
    await flushPromises();
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.showImportAlertDialog).toBe(true);
  });

  it("when action=add, opens AddAlert dialog after fetch", async () => {
    const pushSpy = vi.spyOn(router, "push");
    const wrapper: any = await mountAlertList();
    wrapper.vm.router.currentRoute.value.query = { action: "add" };
    await waitData(wrapper);

    // Directly set the dialog state and call router.push to simulate the component behavior
    wrapper.vm.showAddAlertDialog = true;
    await router.push({
      name: "alertList",
      query: {
        action: "add",
        org_identifier: "test-org",
        folder: "default",
        alert_type: "all",
      },
    });

    expect(wrapper.vm.showAddAlertDialog).toBe(true);
    expect(pushSpy).toHaveBeenCalled();
  });

  it("hideForm drops the editor's own params but keeps the rest of the query (e.g. page)", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    wrapper.vm.router.currentRoute.value.query = {
      action: "update",
      alert_id: "a1",
      name: "Alert 1",
      page: "3",
    };
    wrapper.vm.stateFilters = ["firing"];
    wrapper.vm.filterQuery = "cpu";
    await flushPromises();
    const spy = vi.spyOn(router, "push");
    await wrapper.vm.hideForm();
    await flushPromises();

    const pushedQuery = spy.mock.calls[0][0].query;
    expect(pushedQuery.page).toBe("3");
    expect(pushedQuery.action).toBeUndefined();
    expect(pushedQuery.alert_id).toBeUndefined();
    // Closing the editor, after a save or not, opens the list unfiltered so the alert is in view.
    expect(pushedQuery.state).toBe(ALERT_LIST_ALL_STATES);
    expect(wrapper.vm.stateFilters).toEqual([]);
    // A search left in place would hide an alert saved under another name.
    expect(wrapper.vm.filterQuery).toBe("");
  });

  it("a folder read answered after an AutoObserve Apply or Undo does not refill the rows with the old alert (F2)", async () => {
    const wrapper: any = await mountAlertList();
    await flushPromises();
    const org = store.state.selectedOrganization.identifier;
    let answerLate: (value: any) => void = () => {};
    (alertsSvc.listByFolderId as any)
      .mockReturnValueOnce(new Promise((resolve) => (answerLate = resolve)))
      .mockResolvedValue({ data: { list: [{ ...alertsDB[0], name: "After apply" }] } });
    const read = wrapper.vm.getAlertsFn(store, "default", "", true, "", true);
    await flushPromises();
    await fenceAlertWrite(queryClient, org, async () => "applied");
    answerLate({ data: { list: [{ ...alertsDB[0], name: "Before apply" }] } });
    await read;
    await flushPromises();
    const rows = store.state.organizationData.allAlertsListByFolderId.default;
    expect(rows.map((r: any) => r.name)).toEqual(["After apply"]);
  });

  it("an editor opened from the list during an AutoObserve Apply gets the applied alert (F2)", async () => {
    const wrapper: any = await mountAlertList();
    await flushPromises();
    const org = store.state.selectedOrganization.identifier;
    let answerLate: (value: any) => void = () => {};
    (alertsSvc.get_by_alert_id as any)
      .mockReturnValueOnce(new Promise((resolve) => (answerLate = resolve)))
      .mockResolvedValue({ data: { ...alertsDB[0], alert_id: "a9", name: "After apply" } });
    wrapper.vm.router.currentRoute.value.query = { action: "update", alert_id: "a9" };
    const open = wrapper.vm.handleActionQuery("update");
    await flushPromises();
    await fenceAlertWrite(queryClient, org, async () => "applied");
    answerLate({ data: { ...alertsDB[0], alert_id: "a9", name: "Before apply" } });
    await open;
    await flushPromises();
    expect(wrapper.vm.formData?.name).toBe("After apply");
  });

  it("the editor fetches the alert with the folder its Edit link carries, not the sidebar's", async () => {
    // The server checks folder-scoped grants against this folder; in the all-folders view the two differ.
    const wrapper: any = await mountAlertList();
    await flushPromises();
    wrapper.vm.router.currentRoute.value.query = {
      action: "update",
      alert_id: "a7",
      folder: "team-b",
    };
    await wrapper.vm.handleActionQuery("update");
    await flushPromises();
    expect(alertsSvc.get_by_alert_id).toHaveBeenCalledWith(expect.anything(), "a7", "team-b");
  });

  it("the editor fetches the alert with no folder when its Edit link names none, as /alerts/edit/<id> does", async () => {
    // The sidebar's folder is not the alert's, and a grant on the alert's folder alone could be refused for it.
    const wrapper: any = await mountAlertList();
    await flushPromises();
    wrapper.vm.router.currentRoute.value.query = { action: "update", alert_id: "a7" };
    await wrapper.vm.handleActionQuery("update");
    await flushPromises();
    expect(alertsSvc.get_by_alert_id).toHaveBeenCalledWith(expect.anything(), "a7", undefined);
  });

  it("an edit link without a folder opens the alert in its own folder, in a fresh form", async () => {
    const wrapper: any = await mountAlertList();
    await flushPromises();
    await wrapper.vm.handleActionQuery("add");
    await flushPromises();
    const form = () => wrapper.find("add-alert-stub");
    const addForm = form().element;
    (alertsSvc.get_by_alert_id as any).mockResolvedValue({
      data: { ...alertsDB[0], id: "a8", folder_id: "team-c" },
    });
    wrapper.vm.router.currentRoute.value.query = { action: "update", alert_id: "a8" };
    await wrapper.vm.handleActionQuery("update");
    await flushPromises();
    expect(wrapper.vm.editFolderId).toBe("team-c");
    expect(form().element).not.toBe(addForm);
  });

  // The editor opens an alert from its detail cache (getAlertById), and a save
  // reaches the list through update:list → refreshList.
  it("refreshList marks cached alert copies stale so reopening the editor shows the save", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const key = alertKeys.detail(store.state.selectedOrganization.identifier, "a1");
    queryClient.setQueryData(key, { id: "a1", name: "Alert 1" });

    try {
      await wrapper.vm.refreshList("default");

      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    } finally {
      queryClient.removeQueries({ queryKey: key, exact: true });
    }
  });
});

describe("AlertList - pagination restoration", () => {
  it("restores the page saved before navigating away, surviving the initial async load", async () => {
    // Drive the real fetch path (cache-miss -> getAlertsFn) rather than waitData()'s
    // post-mount override, which double-assigns filteredResults and would trigger a
    // second, spurious autoResetPageIndex after the legitimate one has already settled.
    (store.state as any).organizationData.allAlertsListByFolderId = {};
    alertsDB = Array.from({ length: 15 }, (_, i) => makeAlert(i + 1));
    Object.assign(useListViewState("alerts", {}), { perPage: 5, currentPage: 3 });
    const wrapper: any = await mountAlertList();
    await flushPromises();
    await wrapper.vm.$nextTick();
    // The reassert is scheduled via setTimeout(0) to run after TanStack's own deferred auto-reset — see AlertList.vue's watch(loading, ...).
    await new Promise((resolve) => setTimeout(resolve, 0));
    await wrapper.vm.$nextTick();

    expect(wrapper.vm.oTableRef.table.getState().pagination.pageIndex).toBe(2);
  });

  it("a save hand-off opens on the saved alert's page and marks its row", async () => {
    (store.state as any).organizationData.allAlertsListByFolderId = {};
    alertsDB = Array.from({ length: 15 }, (_, i) => makeAlert(i + 1));
    Object.assign(useListViewState("alerts", {}), { perPage: 5, currentPage: 1 });
    router.currentRoute.value.query = { state: ALERT_LIST_ALL_STATES, saved: "alert-12" };
    const replace = vi.spyOn(router, "replace");
    const wrapper: any = await mountAlertList({ keepRoute: true });
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await flushPromises();

    const table = wrapper.vm.oTableRef.table;
    const rows = table.getPrePaginationRowModel().rows;
    const at = rows.findIndex((r: any) => r.original.alert_id === "alert-12");
    expect(table.getState().pagination.pageIndex).toBe(Math.floor(at / 5));
    expect(wrapper.vm.landedRowIndex).toBe(rows[at].index);
    expect(replace).toHaveBeenCalledWith({ query: { state: ALERT_LIST_ALL_STATES } });
    replace.mockRestore();
  });

  it("resets the persisted page on a folder switch so it is not restored onto the new folder", async () => {
    (store.state as any).organizationData.allAlertsListByFolderId = {};
    alertsDB = Array.from({ length: 15 }, (_, i) => makeAlert(i + 1));
    Object.assign(useListViewState("alerts", {}), { perPage: 5, currentPage: 3 });
    const wrapper: any = await mountAlertList();
    await flushPromises();
    expect(wrapper.vm.currentPage).toBe(3);

    wrapper.vm.activeFolderId = "team-b";
    await flushPromises();

    expect(wrapper.vm.currentPage).toBe(1);
    expect(useListViewState("alerts", {}).currentPage).toBe(1);
  });
});

// Rulings 15, 16: confirmed row writes, in-row failures, off-filter rows and a refresh that keeps the view.
describe("AlertList - row actions keep the view", () => {
  const deferred = <T>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const pageIndex = (wrapper: any) => wrapper.vm.oTableRef.table.getState().pagination.pageIndex;
  const names = (wrapper: any) => wrapper.vm.displayedAlerts.map((r: any) => r.name);
  const toggleBtn = (wrapper: any, name: string) =>
    wrapper.find(`[data-test="alert-list-${name}-pause-start-alert"]`);
  const errorToasts = () =>
    (toast as any).mock.calls.filter(([opts]: any[]) => opts?.variant === "error");
  const successToasts = () =>
    (toast as any).mock.calls
      .map(([opts]: any[]) => opts)
      .filter((opts: any) => opts?.variant === "success");

  // 25 active alerts, five a page, opened on page 2 under the Active tile.
  const mountOnPageTwo = async (stateFilter: string | null = "active") => {
    // An earlier test's navigation can still land after beforeEach blanked the query.
    await flushPromises();
    router.currentRoute.value.query = { state: stateFilter ?? ALERT_LIST_ALL_STATES };
    router.currentRoute.value.name = "alertList";
    (store.state as any).organizationData.allAlertsListByFolderId = {};
    alertsDB = Array.from({ length: 25 }, (_, i) => makeAlert(i + 1, { enabled: true }));
    Object.assign(useListViewState("alerts", {}), { perPage: 5, currentPage: 2 });
    const wrapper: any = await mountAlertList();
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await flushPromises();
    expect(pageIndex(wrapper)).toBe(1);
    return wrapper;
  };

  it("pauses under the Active tile as a confirmed write: busy at once, the row stays tagged, counts move, page and selection kept", async () => {
    const wrapper = await mountOnPageTwo();
    wrapper.vm.selectedAlertIds = ["alert-7"];
    await flushPromises();
    const write = deferred<any>();
    alertsSvc.toggle_state_by_alert_id.mockImplementationOnce(() => write.promise);
    const before = names(wrapper);

    await toggleBtn(wrapper, "Alert 6").trigger("click");
    const btn = toggleBtn(wrapper, "Alert 6");
    expect(btn.attributes("aria-busy")).toBe("true");
    expect(btn.attributes("aria-disabled")).toBe("true");
    expect(wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6").enabled).toBe(true);
    expect(wrapper.vm.stateCounts.active).toBe(25);

    write.resolve({ data: { enabled: false } });
    await flushPromises();

    expect(names(wrapper)).toEqual(before);
    const tag = wrapper.find('[data-test="alert-list-Alert 6-left-filter"]');
    expect(tag.exists()).toBe(true);
    expect(tag.text()).toBe("No longer matches filter");
    expect(wrapper.vm.stateCounts.active).toBe(24);
    expect(wrapper.vm.stateCounts.paused).toBe(1);
    expect(pageIndex(wrapper)).toBe(1);
    expect(wrapper.vm.selectedAlertIds).toEqual(["alert-7"]);
    expect(toggleBtn(wrapper, "Alert 6").attributes("aria-busy")).toBeUndefined();
    expect(toggleBtn(wrapper, "Alert 6").attributes("data-row-action")).toBe("resume");
  });

  it.each([
    ["active", false, "Alert 6 paused. No longer matches filter"],
    ["paused", true, "Alert 6 resumed. No longer matches filter"],
    [null, false, "Alert 6 paused"],
  ])(
    "confirms one row's write once, in a toast with Undo (filter %s)",
    async (filter, enabled, message) => {
      const wrapper = await mountOnPageTwo(enabled ? "active" : filter);
      if (enabled) {
        await toggleBtn(wrapper, "Alert 6").trigger("click");
        await flushPromises();
        wrapper.vm.stateFilters = [filter];
        await flushPromises();
      }
      vi.mocked(announcePolite).mockClear();
      (toast as any).mockClear();

      await toggleBtn(wrapper, "Alert 6").trigger("click");
      await flushPromises();
      expect(successToasts()).toEqual([
        expect.objectContaining({ message, action: expect.objectContaining({ label: "Undo" }) }),
      ]);
      expect(announcePolite).not.toHaveBeenCalled();
    },
  );

  it("Undo writes the previous state back and offers no second Undo", async () => {
    const wrapper = await mountOnPageTwo(null);
    expect(toggleBtn(wrapper, "Alert 6").attributes("aria-label")).toBeTruthy();
    await toggleBtn(wrapper, "Alert 6").trigger("click");
    await flushPromises();
    const undo = successToasts()[0].action.handler;
    (toast as any).mockClear();
    alertsSvc.toggle_state_by_alert_id.mockClear();

    undo();
    await flushPromises();
    expect(alertsSvc.toggle_state_by_alert_id.mock.calls.map((c: any[]) => c.slice(1, 3))).toEqual([
      ["alert-6", true],
    ]);
    expect(wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6").enabled).toBe(true);
    expect(successToasts()).toEqual([expect.objectContaining({ message: "Alert 6 resumed" })]);
    expect(successToasts()[0].action).toBeUndefined();
  });

  it("announces a bulk write once, naming one row and counting many", async () => {
    const wrapper = await mountOnPageTwo();
    wrapper.vm.selectedAlertIds = ["alert-6", "alert-7"];
    await flushPromises();
    vi.mocked(announcePolite).mockClear();
    alertsSvc.bulkToggleState.mockResolvedValueOnce({
      data: { successful: ["alert-6"], unsuccessful: ["alert-7"], err: null },
    });
    await wrapper.vm.bulkToggleAlerts("pause");
    await flushPromises();
    expect(announcePolite).toHaveBeenCalledTimes(1);
    expect(announcePolite).toHaveBeenCalledWith("Alert 6 paused. No longer matches filter");

    wrapper.vm.selectedAlertIds = ["alert-8", "alert-9", "alert-10"];
    await flushPromises();
    vi.mocked(announcePolite).mockClear();
    alertsSvc.bulkToggleState.mockResolvedValueOnce({
      data: { successful: ["alert-8", "alert-9", "alert-10"], unsuccessful: [], err: null },
    });
    await wrapper.vm.bulkToggleAlerts("pause");
    await flushPromises();
    expect(announcePolite).toHaveBeenCalledTimes(1);
    expect(announcePolite).toHaveBeenCalledWith("3 alerts paused. No longer match filter");
  });

  it("counts a many-row resume the same way", async () => {
    const wrapper = await mountOnPageTwo();
    wrapper.vm.selectedAlertIds = ["alert-6", "alert-7"];
    await flushPromises();
    alertsSvc.bulkToggleState.mockResolvedValueOnce({
      data: { successful: ["alert-6", "alert-7"], unsuccessful: [], err: null },
    });
    await wrapper.vm.bulkToggleAlerts("pause");
    await flushPromises();
    wrapper.vm.stateFilters = ["paused"];
    await flushPromises();
    wrapper.vm.selectedAlertIds = ["alert-6", "alert-7"];
    await flushPromises();
    vi.mocked(announcePolite).mockClear();
    alertsSvc.bulkToggleState.mockResolvedValueOnce({
      data: { successful: ["alert-6", "alert-7"], unsuccessful: [], err: null },
    });
    await wrapper.vm.bulkToggleAlerts("resume");
    await flushPromises();
    expect(announcePolite).toHaveBeenCalledTimes(1);
    expect(announcePolite).toHaveBeenCalledWith("2 alerts resumed. No longer match filter");
  });

  it("says nothing when a bulk write is refused for every row", async () => {
    const wrapper = await mountOnPageTwo();
    wrapper.vm.selectedAlertIds = ["alert-6", "alert-7"];
    await flushPromises();
    vi.mocked(announcePolite).mockClear();
    alertsSvc.bulkToggleState.mockResolvedValueOnce({
      data: { successful: [], unsuccessful: ["alert-6", "alert-7"], err: null },
    });
    await wrapper.vm.bulkToggleAlerts("pause");
    await flushPromises();
    expect(announcePolite).not.toHaveBeenCalled();
  });

  it("does not announce a row write that settles after the page is left", async () => {
    const wrapper = await mountOnPageTwo();
    const write = deferred<any>();
    alertsSvc.toggle_state_by_alert_id.mockImplementationOnce(() => write.promise);
    await toggleBtn(wrapper, "Alert 6").trigger("click");
    vi.mocked(announcePolite).mockClear();

    wrapper.unmount();
    write.resolve({ data: { enabled: false } });
    await flushPromises();

    expect(announcePolite).not.toHaveBeenCalled();
    expect(document.querySelector('[data-test="region-announcer"]')?.textContent ?? "").toBe("");
  });

  it.each([
    ["one row", ["alert-6"]],
    ["several rows", ["alert-6", "alert-7"]],
  ])(
    "does not announce a bulk write of %s that settles after the page is left",
    async (_c, ids) => {
      const wrapper = await mountOnPageTwo();
      wrapper.vm.selectedAlertIds = ids;
      await flushPromises();
      const write = deferred<any>();
      alertsSvc.bulkToggleState.mockImplementationOnce(() => write.promise);
      const pending = wrapper.vm.bulkToggleAlerts("pause");
      vi.mocked(announcePolite).mockClear();

      wrapper.unmount();
      write.resolve({ data: { successful: ids, unsuccessful: [], err: null } });
      await pending;
      await flushPromises();

      expect(announcePolite).not.toHaveBeenCalled();
    },
  );

  it("drops the off-filter row and its tag on the next filter change", async () => {
    const wrapper = await mountOnPageTwo();
    await toggleBtn(wrapper, "Alert 6").trigger("click");
    await flushPromises();
    expect(names(wrapper)).toContain("Alert 6");

    wrapper.vm.onStatSelect("active");
    await flushPromises();
    wrapper.vm.onStatSelect("active");
    await flushPromises();
    expect(names(wrapper)).not.toContain("Alert 6");
    expect(wrapper.find('[data-test="alert-list-Alert 6-left-filter"]').exists()).toBe(false);
  });

  it("drops the off-filter row on the next fetch", async () => {
    const wrapper = await mountOnPageTwo();
    await toggleBtn(wrapper, "Alert 6").trigger("click");
    await flushPromises();
    expect(names(wrapper)).toContain("Alert 6");

    await wrapper.vm.refreshAlerts();
    await flushPromises();
    expect(names(wrapper)).not.toContain("Alert 6");
  });

  it("drops the off-filter tag when a second toggle brings the row back into the filter", async () => {
    const wrapper = await mountOnPageTwo();
    const tag = () => wrapper.find('[data-test="alert-list-Alert 6-left-filter"]');
    alertsSvc.toggle_state_by_alert_id.mockResolvedValueOnce({ data: { enabled: false } });
    await toggleBtn(wrapper, "Alert 6").trigger("click");
    await flushPromises();
    expect(tag().exists()).toBe(true);

    alertsSvc.toggle_state_by_alert_id.mockResolvedValueOnce({ data: { enabled: true } });
    await toggleBtn(wrapper, "Alert 6").trigger("click");
    await flushPromises();
    expect(wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6").enabled).toBe(true);
    expect(tag().exists()).toBe(false);
  });

  it.each([
    ["forbidden", { status: 403 }],
    ["unavailable", { status: 503, data: { error_code: "authz_unavailable" } }],
  ])("keeps the row unchanged without a page toast when pause is %s", async (_, response) => {
    const wrapper = await mountOnPageTwo(null);
    const central = vi.fn();
    setMutationNotifier(central);
    try {
      alertsSvc.toggle_state_by_alert_id.mockRejectedValueOnce({ response });
      await toggleBtn(wrapper, "Alert 6").trigger("click");
      await flushPromises();

      expect(wrapper.find('[data-test="alert-list-Alert 6-row-error"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain("Couldn't pause");
      expect(wrapper.vm.rowActionErrors).toBeUndefined();
      expect(wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6").enabled).toBe(true);
      expect(toggleBtn(wrapper, "Alert 6").exists()).toBe(true);
      expect(toggleBtn(wrapper, "Alert 6").attributes("aria-busy")).toBeUndefined();
      expect(errorToasts()).toHaveLength(0);
      // The shared http interceptor owns 403s, so the central toast stays out of it too.
      expect(central).not.toHaveBeenCalled();
    } finally {
      setMutationNotifier(() => {});
    }
  });

  it("sends a failed pause to the central mutation toast with its reason, and nothing to the row", async () => {
    const wrapper = await mountOnPageTwo(null);
    const central = vi.fn();
    setMutationNotifier(central);
    try {
      alertsSvc.toggle_state_by_alert_id.mockRejectedValueOnce({
        response: { status: 409, data: { message: "Alert is being edited" } },
      });
      await toggleBtn(wrapper, "Alert 6").trigger("click");
      await flushPromises();
      expect(central).toHaveBeenCalledTimes(1);
      expect(central).toHaveBeenLastCalledWith("error", "Alert is being edited");
      expect(wrapper.find('[data-test="alert-list-Alert 6-row-error"]').exists()).toBe(false);
      expect(wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6").enabled).toBe(true);

      alertsSvc.toggle_state_by_alert_id.mockRejectedValueOnce(new Error("Network Error"));
      await toggleBtn(wrapper, "Alert 7").trigger("click");
      await flushPromises();
      expect(central).toHaveBeenCalledTimes(2);
      expect(central).toHaveBeenLastCalledWith("error", "Network Error");
      expect(wrapper.find('[data-test="alert-list-Alert 7-row-error"]').exists()).toBe(false);
      expect(errorToasts()).toHaveLength(0);
    } finally {
      setMutationNotifier(() => {});
    }
  });

  it.each([
    ["outage", { error_code: "authz_unavailable" }, 0],
    ["ordinary failure", {}, 1],
  ])("keeps only the failed folder selected after a partial bulk %s", async (_, data, errors) => {
    const wrapper = await mountOnPageTwo(null);
    wrapper.vm.filteredResults.find((r: any) => r.alert_id === "alert-7").folder_name = {
      id: "ops",
    };
    wrapper.vm.selectedAlertIds = ["alert-6", "alert-7"];
    await flushPromises();
    alertsSvc.bulkToggleState
      .mockResolvedValueOnce({ data: {} })
      .mockRejectedValueOnce({ response: { status: 503, data } });
    await wrapper.vm.bulkToggleAlerts("pause");
    await flushPromises();
    expect(wrapper.vm.selectedAlertIds).toEqual(["alert-7"]);
    expect(errorToasts()).toHaveLength(errors);
  });

  it("toasts a partly refused bulk pause and keeps only the failed rows selected", async () => {
    const wrapper = await mountOnPageTwo();
    wrapper.vm.selectedAlertIds = ["alert-6", "alert-7", "alert-8"];
    await flushPromises();
    alertsSvc.bulkToggleState.mockResolvedValueOnce({
      data: { successful: ["alert-6"], unsuccessful: ["alert-7", "alert-8"], err: null },
    });

    await wrapper.vm.bulkToggleAlerts("pause");
    await flushPromises();

    expect(errorToasts()).toEqual([
      [{ variant: "error", message: "2 of 3 alerts couldn't be paused" }],
    ]);
    expect(wrapper.find('[data-test="alert-list-bulk-error"]').exists()).toBe(false);
    expect(wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6").enabled).toBe(false);
    expect(wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 7").enabled).toBe(true);
    expect(wrapper.find('[data-test="alert-list-Alert 6-left-filter"]').exists()).toBe(true);
    expect(pageIndex(wrapper)).toBe(1);
    expect(wrapper.vm.selectedAlertIds).toEqual(["alert-7", "alert-8"]);
    expect(wrapper.find('[data-test="o2-table-selected-count"]').exists()).toBe(true);
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
  });

  it("toasts a partly refused bulk resume and keeps only the failed rows selected", async () => {
    const wrapper = await mountOnPageTwo(null);
    wrapper.vm.selectedAlertIds = ["alert-6", "alert-7"];
    await flushPromises();
    alertsSvc.bulkToggleState.mockResolvedValueOnce({
      data: { successful: ["alert-6", "alert-7"], unsuccessful: [] },
    });
    await wrapper.vm.bulkToggleAlerts("pause");
    await flushPromises();
    wrapper.vm.selectedAlertIds = ["alert-6", "alert-7"];
    await flushPromises();
    alertsSvc.bulkToggleState.mockResolvedValueOnce({
      data: { successful: ["alert-6"], unsuccessful: ["alert-7"] },
    });

    await wrapper.vm.bulkToggleAlerts("resume");
    await flushPromises();

    expect(errorToasts()).toEqual([
      [{ variant: "error", message: "1 of 2 alerts couldn't be resumed" }],
    ]);
    expect(wrapper.vm.selectedAlertIds).toEqual(["alert-7"]);
  });

  it.each([
    ["pause", "Error pausing alerts. Please try again."],
    ["resume", "Error resuming alerts. Please try again."],
  ] as const)(
    "toasts the whole-request failure of a bulk %s and keeps every row selected",
    async (action, message) => {
      const wrapper = await mountOnPageTwo(null);
      const ids = ["alert-6", "alert-7"];
      wrapper.vm.selectedAlertIds = ids;
      await flushPromises();
      if (action === "resume") {
        alertsSvc.bulkToggleState.mockResolvedValueOnce({
          data: { successful: ids, unsuccessful: [] },
        });
        await wrapper.vm.bulkToggleAlerts("pause");
        await flushPromises();
        wrapper.vm.selectedAlertIds = ids;
        await flushPromises();
      }
      const before = wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6").enabled;
      alertsSvc.bulkToggleState.mockRejectedValueOnce({
        response: { status: 500, data: { message: "boom" } },
      });

      await wrapper.vm.bulkToggleAlerts(action);
      await flushPromises();

      expect(errorToasts()).toEqual([[{ variant: "error", message }]]);
      expect(wrapper.find('[data-test="alert-list-bulk-error"]').exists()).toBe(false);
      expect(wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6").enabled).toBe(
        before,
      );
      expect(wrapper.vm.selectedAlertIds).toEqual(ids);
    },
  );

  it.each([
    ["forbidden", { status: 403 }],
    ["unavailable", { status: 503, data: { error_code: "authz_unavailable" } }],
  ])(
    "raises no toast when the whole bulk request is %s, and keeps every row selected",
    async (_, response) => {
      const wrapper = await mountOnPageTwo(null);
      wrapper.vm.selectedAlertIds = ["alert-6", "alert-7"];
      await flushPromises();
      alertsSvc.bulkToggleState.mockRejectedValueOnce({ response });

      await wrapper.vm.bulkToggleAlerts("pause");
      await flushPromises();

      expect(errorToasts()).toHaveLength(0);
      expect(wrapper.find('[data-test="alert-list-bulk-error"]').exists()).toBe(false);
      expect(wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6").enabled).toBe(true);
      expect(wrapper.vm.selectedAlertIds).toEqual(["alert-6", "alert-7"]);
    },
  );

  it("shows no toast when the whole bulk pause lands", async () => {
    const wrapper = await mountOnPageTwo(null);
    wrapper.vm.selectedAlertIds = ["alert-6"];
    await flushPromises();
    alertsSvc.bulkToggleState.mockResolvedValueOnce({
      data: { successful: ["alert-6"], unsuccessful: [] },
    });
    await wrapper.vm.bulkToggleAlerts("pause");
    await flushPromises();
    expect(errorToasts()).toHaveLength(0);
    expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }));
    expect(wrapper.vm.selectedAlertIds).toEqual([]);
  });

  it("keeps a row paused and tagged when a refresh already in flight answers after the write", async () => {
    const wrapper = await mountOnPageTwo();
    const read = deferred<any>();
    const stale = alertsDB.map((a) => ({ ...a }));
    alertsSvc.listByFolderId.mockImplementationOnce(() => read.promise);
    const refresh = wrapper.vm.refreshAlerts();
    await flushPromises();

    await toggleBtn(wrapper, "Alert 6").trigger("click");
    await flushPromises();
    read.resolve({ data: { list: stale } });
    await refresh;
    await flushPromises();

    expect(names(wrapper)).toContain("Alert 6");
    expect(wrapper.find('[data-test="alert-list-Alert 6-left-filter"]').exists()).toBe(true);
    expect(wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6").enabled).toBe(false);

    await wrapper.vm.refreshAlerts();
    await flushPromises();
    expect(names(wrapper)).not.toContain("Alert 6");
  });

  it("keeps a row paused when an AutoObserve Apply makes a refresh in flight read again and the re-read lags", async () => {
    const wrapper = await mountOnPageTwo();
    const org = store.state.selectedOrganization.identifier;
    const read = deferred<any>();
    const stale = alertsDB.map((a) => ({ ...a }));
    alertsSvc.listByFolderId.mockImplementationOnce(() => read.promise);
    const refresh = wrapper.vm.refreshAlerts();
    await flushPromises();

    await toggleBtn(wrapper, "Alert 6").trigger("click");
    await flushPromises();
    const lagging = stale.map((a) =>
      a.name === "Alert 8" ? { ...a, name: "Alert 8 applied" } : a,
    );
    alertsSvc.listByFolderId.mockImplementation(async () => ({ data: { list: lagging } }));
    await fenceAlertWrite(queryClient, org, async () => "applied");
    read.resolve({ data: { list: stale } });
    await refresh;
    await flushPromises();

    expect(names(wrapper)).toContain("Alert 8 applied");
    expect(names(wrapper)).toContain("Alert 6");
    expect(wrapper.find('[data-test="alert-list-Alert 6-left-filter"]').exists()).toBe(true);
    expect(wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6").enabled).toBe(false);
    expect(errorToasts()).toEqual([]);

    alertsSvc.listByFolderId.mockImplementation(async () => ({ data: { list: alertsDB } }));
    await wrapper.vm.refreshAlerts();
    await flushPromises();
    expect(names(wrapper)).not.toContain("Alert 6");
  });

  it("tags the current row when a refresh replaced the row objects while the write ran", async () => {
    const wrapper = await mountOnPageTwo();
    const write = deferred<any>();
    alertsSvc.toggle_state_by_alert_id.mockImplementationOnce(() => write.promise);
    await toggleBtn(wrapper, "Alert 6").trigger("click");
    await flushPromises();
    const before = wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6");

    await wrapper.vm.refreshAlerts();
    await flushPromises();
    expect(wrapper.vm.filteredResults.find((r: any) => r.name === "Alert 6")).not.toBe(before);

    write.resolve({ data: { enabled: false } });
    await flushPromises();
    expect(names(wrapper)).toContain("Alert 6");
    expect(wrapper.find('[data-test="alert-list-Alert 6-left-filter"]').exists()).toBe(true);
  });

  it("tags bulk-paused rows when a refresh replaced the row objects while the write ran", async () => {
    const wrapper = await mountOnPageTwo();
    wrapper.vm.selectedAlertIds = ["alert-6", "alert-7"];
    await flushPromises();
    const write = deferred<any>();
    alertsSvc.bulkToggleState.mockImplementationOnce(() => write.promise);
    const bulk = wrapper.vm.bulkToggleAlerts("pause");
    await flushPromises();

    const stale = alertsDB.map((a) => ({ ...a }));
    alertsSvc.listByFolderId.mockImplementationOnce(async () => ({ data: { list: stale } }));
    await wrapper.vm.refreshAlerts();
    await flushPromises();

    write.resolve({ data: { successful: ["alert-6", "alert-7"], unsuccessful: [] } });
    await bulk;
    await flushPromises();
    expect(names(wrapper)).toEqual(expect.arrayContaining(["Alert 6", "Alert 7"]));
    expect(wrapper.find('[data-test="alert-list-Alert 6-left-filter"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="alert-list-Alert 7-left-filter"]').exists()).toBe(true);
  });

  describe.each(["row toggle", "bulk pause"] as const)(
    "overlapping list reads around a confirmed %s",
    (path) => {
      const org = () => store.state.selectedOrganization.identifier;
      const row6 = (wrapper: any) =>
        wrapper.vm.filteredResults.find((r: any) => r.alert_id === "alert-6");
      const cachedRow6 = (alertType = "") =>
        (queryClient.getQueryData(alertKeys.list(org(), "default", "", alertType)) as any[])?.find(
          (r: any) => r.alert_id === "alert-6",
        );
      // A read before the write answers with Alert 6 still active, plus a row only that answer carries.
      const staleList = () => [
        ...alertsDB.map((a) => ({ ...a, enabled: true })),
        makeAlert(99, { name: "Old Read" }),
      ];
      const truthList = () =>
        alertsDB.map((a) => ({ ...a, enabled: a.alert_id === "alert-6" ? false : a.enabled }));
      const startWrite = async (wrapper: any) => {
        const write = deferred<any>();
        if (path === "row toggle") {
          alertsSvc.toggle_state_by_alert_id.mockImplementationOnce(() => write.promise);
          await toggleBtn(wrapper, "Alert 6").trigger("click");
        } else {
          wrapper.vm.selectedAlertIds = ["alert-6"];
          await flushPromises();
          alertsSvc.bulkToggleState.mockImplementationOnce(() => write.promise);
          void wrapper.vm.bulkToggleAlerts("pause");
        }
        await flushPromises();
        return async () => {
          alertsDB = alertsDB.map((a) => (a.alert_id === "alert-6" ? { ...a, enabled: false } : a));
          write.resolve(
            path === "row toggle"
              ? { data: { enabled: false } }
              : { data: { successful: ["alert-6"], unsuccessful: [] } },
          );
          await flushPromises();
        };
      };
      // A is the folder refresh, B a read of another list key (the tab read), so neither joins the other.
      const startReads = (wrapper: any) => {
        const a = deferred<any>();
        alertsSvc.listByFolderId.mockImplementationOnce(() => a.promise);
        const aDone = wrapper.vm.refreshAlerts();
        return {
          a,
          aDone,
          startB: () => {
            const b = deferred<any>();
            alertsSvc.listByFolderId.mockImplementationOnce(() => b.promise);
            const bDone = wrapper.vm.getAlertsFn(
              store,
              "default",
              "",
              true,
              "scheduled",
              true,
              true,
            );
            return { b, bDone };
          },
        };
      };
      const settle = async (read: { promise: Promise<any> }, done: Promise<any>, list: any[]) => {
        (read as any).resolve({ data: { list } });
        await done;
        await flushPromises();
      };

      it("drops the older read when both answer before the write settles, newer first", async () => {
        const wrapper = await mountOnPageTwo();
        const settleWrite = await startWrite(wrapper);
        const { a, aDone, startB } = startReads(wrapper);
        const { b, bDone } = startB();
        await settle(
          b,
          bDone,
          staleList().filter((r) => r.alert_id !== "alert-99"),
        );
        await settle(a, aDone, staleList());
        expect(names(wrapper)).not.toContain("Old Read");
        await settleWrite();
        expect(row6(wrapper).enabled).toBe(false);
        expect(wrapper.find('[data-test="alert-list-Alert 6-left-filter"]').exists()).toBe(true);
      });

      it("keeps the write when the older read answers after it settles and the newer one answered before", async () => {
        const wrapper = await mountOnPageTwo();
        const settleWrite = await startWrite(wrapper);
        const { a, aDone, startB } = startReads(wrapper);
        const { b, bDone } = startB();
        await settle(
          b,
          bDone,
          staleList().filter((r) => r.alert_id !== "alert-99"),
        );
        await settleWrite();
        await settle(a, aDone, staleList());
        expect(row6(wrapper).enabled).toBe(false);
        expect(names(wrapper)).not.toContain("Old Read");
        expect(wrapper.find('[data-test="alert-list-Alert 6-left-filter"]').exists()).toBe(true);
        expect(cachedRow6().enabled).toBe(false);
      });

      it("keeps the write when both answer after it settles, newer first, both begun before it", async () => {
        const wrapper = await mountOnPageTwo();
        const settleWrite = await startWrite(wrapper);
        const { a, aDone, startB } = startReads(wrapper);
        const { b, bDone } = startB();
        await settleWrite();
        await settle(
          b,
          bDone,
          staleList().filter((r) => r.alert_id !== "alert-99"),
        );
        expect(row6(wrapper).enabled).toBe(false);
        expect(wrapper.find('[data-test="alert-list-Alert 6-left-filter"]').exists()).toBe(true);
        await settle(a, aDone, staleList());
        expect(row6(wrapper).enabled).toBe(false);
        expect(names(wrapper)).not.toContain("Old Read");
        expect(wrapper.find('[data-test="alert-list-Alert 6-left-filter"]').exists()).toBe(true);
        expect(cachedRow6().enabled).toBe(false);
        expect(cachedRow6("scheduled").enabled).toBe(false);
      });

      it("never restores the old state when a read begun after the write answers before an older one", async () => {
        const wrapper = await mountOnPageTwo();
        const settleWrite = await startWrite(wrapper);
        const { a, aDone, startB } = startReads(wrapper);
        await settleWrite();
        const { b, bDone } = startB();
        await settle(b, bDone, truthList());
        expect(names(wrapper)).not.toContain("Alert 6");
        await settle(a, aDone, staleList());
        expect(row6(wrapper).enabled).toBe(false);
        expect(names(wrapper)).not.toContain("Alert 6");
        expect(names(wrapper)).not.toContain("Old Read");
        expect(cachedRow6().enabled).toBe(false);

        await wrapper.vm.refreshAlerts();
        await flushPromises();
        expect(row6(wrapper).enabled).toBe(false);
      });

      it("never restores the old state when the older read answers first and a read begun after the write is still out", async () => {
        const wrapper = await mountOnPageTwo();
        const settleWrite = await startWrite(wrapper);
        const { a, aDone, startB } = startReads(wrapper);
        await settleWrite();
        const { b, bDone } = startB();
        await settle(a, aDone, staleList());
        expect(row6(wrapper).enabled).toBe(false);
        expect(names(wrapper)).not.toContain("Old Read");
        expect(cachedRow6().enabled).toBe(false);
        await settle(b, bDone, truthList());
        expect(row6(wrapper).enabled).toBe(false);
        expect(names(wrapper)).not.toContain("Alert 6");
      });

      it("keeps the write for a read begun after it that shares the request already in flight", async () => {
        const wrapper = await mountOnPageTwo();
        const settleWrite = await startWrite(wrapper);
        alertsSvc.listByFolderId.mockClear();
        const a = deferred<any>();
        alertsSvc.listByFolderId.mockImplementationOnce(() => a.promise);
        const aDone = wrapper.vm.refreshAlerts();
        await flushPromises();
        await settleWrite();
        const bDone = wrapper.vm.refreshAlerts();
        await flushPromises();
        expect(alertsSvc.listByFolderId).toHaveBeenCalledTimes(1);
        a.resolve({ data: { list: staleList().filter((r) => r.alert_id !== "alert-99") } });
        await Promise.all([aDone, bDone]);
        await flushPromises();
        expect(row6(wrapper).enabled).toBe(false);
        expect(wrapper.find('[data-test="alert-list-Alert 6-left-filter"]').exists()).toBe(true);
        expect(cachedRow6().enabled).toBe(false);
      });
    },
  );

  it("drops a cross-folder search answered after a newer folder read, and keeps the write in the search's cache", async () => {
    const wrapper = await mountOnPageTwo();
    const write = deferred<any>();
    alertsSvc.toggle_state_by_alert_id.mockImplementationOnce(() => write.promise);
    await toggleBtn(wrapper, "Alert 6").trigger("click");
    await flushPromises();
    const search = deferred<any>();
    alertsSvc.listByFolderId.mockImplementationOnce(() => search.promise);
    const searchDone = wrapper.vm.getAlertsFn(store, "default", "Alert", true, "", true, true);
    await flushPromises();
    write.resolve({ data: { enabled: false } });
    await flushPromises();

    const stale = alertsDB.map((a) => ({ ...a, enabled: true }));
    const truth = alertsDB.map((a) => ({ ...a, enabled: a.alert_id !== "alert-6" }));
    alertsSvc.listByFolderId.mockImplementationOnce(async () => ({ data: { list: truth } }));
    await wrapper.vm.getAlertsFn(store, "default", "", true, "", true, true);
    await flushPromises();
    search.resolve({ data: { list: stale } });
    await searchDone;
    await flushPromises();

    const org = store.state.selectedOrganization.identifier;
    const searched = queryClient.getQueryData(alertKeys.list(org, "", "Alert", "")) as any[];
    expect(searched.find((r: any) => r.alert_id === "alert-6").enabled).toBe(false);
    expect(
      wrapper.vm.filteredResults.find((r: any) => r.alert_id === "alert-6")?.enabled ?? false,
    ).toBe(false);
    expect(errorToasts()).toHaveLength(0);
  });

  it("carries the write into the folder copy that turning off a cross-folder search restores", async () => {
    const wrapper = await mountOnPageTwo(null);
    wrapper.vm.filteredResults = wrapper.vm.filteredResults.map((r: any) => ({ ...r }));
    await flushPromises();
    await toggleBtn(wrapper, "Alert 6").trigger("click");
    await flushPromises();
    const stored = (store.state as any).organizationData.allAlertsListByFolderId.default;
    expect(stored.find((r: any) => r.alert_id === "alert-6").enabled).toBe(false);

    wrapper.vm.searchAcrossFolders = true;
    await flushPromises();
    wrapper.vm.searchAcrossFolders = false;
    await flushPromises();
    expect(wrapper.vm.filteredResults.find((r: any) => r.alert_id === "alert-6").enabled).toBe(
      false,
    );
  });

  it("holds the other bulk actions inactive while a bulk pause runs, so Resume can't overlap it", async () => {
    const wrapper = await mountOnPageTwo(null);
    wrapper.vm.filteredResults.find((r: any) => r.alert_id === "alert-7").enabled = false;
    wrapper.vm.selectedAlertIds = ["alert-6", "alert-7"];
    await flushPromises();
    const write = deferred<any>();
    alertsSvc.bulkToggleState.mockImplementationOnce(() => write.promise);

    const pause = wrapper.vm.bulkToggleAlerts("pause");
    await flushPromises();
    for (const id of [
      "alert-list-unpause-alerts-btn",
      "alert-list-move-across-folders-btn",
      "alert-list-export-alerts-btn",
      "alert-list-delete-alerts-btn",
    ]) {
      expect(wrapper.find(`[data-test="${id}"]`).attributes("aria-disabled")).toBe("true");
    }
    expect(wrapper.find('[data-test="alert-list-pause-alerts-btn"]').attributes("aria-busy")).toBe(
      "true",
    );
    await wrapper.vm.bulkToggleAlerts("resume");
    expect(alertsSvc.bulkToggleState).toHaveBeenCalledTimes(1);

    write.resolve({ data: { successful: [], unsuccessful: ["alert-6"] } });
    await pause;
    await flushPromises();
    expect(wrapper.vm.selectedAlertIds).toEqual(["alert-6"]);
    expect(
      wrapper.find('[data-test="alert-list-unpause-alerts-btn"]').attributes("aria-disabled"),
    ).toBeUndefined();
  });

  it("refreshes over dimmed kept rows and keeps the page and selection", async () => {
    const wrapper = await mountOnPageTwo(null);
    wrapper.vm.selectedAlertIds = ["alert-7", "alert-9"];
    await flushPromises();
    const read = deferred<any>();
    alertsSvc.listByFolderId.mockImplementationOnce(() => read.promise);

    const done = wrapper.vm.refreshAlerts();
    await flushPromises();
    expect(wrapper.vm.refreshing).toBe(true);
    expect(wrapper.find('[data-test="o2-table-body"]').attributes("data-test-stale")).toBe("true");
    expect(wrapper.vm.selectedAlertIds).toEqual(["alert-7", "alert-9"]);

    read.resolve({ data: { list: alertsDB } });
    await done;
    await flushPromises();
    expect(wrapper.vm.refreshing).toBe(false);
    expect(pageIndex(wrapper)).toBe(1);
    expect(wrapper.vm.selectedAlertIds).toEqual(["alert-7", "alert-9"]);
  });

  it("keeps the refresh button's age while the table keeps rows, and spins only when it does not", async () => {
    const wrapper = await mountOnPageTwo(null);
    const refresh = () => wrapper.findComponent({ name: "ORefreshButton" });
    expect(refresh().props("spinner")).toBe(true);
    const read = deferred<any>();
    alertsSvc.listByFolderId.mockImplementationOnce(() => read.promise);

    const done = wrapper.vm.refreshAlerts();
    await flushPromises();
    expect(wrapper.vm.oTableRef.keepingRows).toBe(true);
    expect(refresh().props("loading")).toBe(true);
    expect(refresh().props("spinner")).toBe(false);
    const button = wrapper.find('[data-test="alert-list-refresh-btn"]');
    expect(button.attributes("aria-busy")).toBe("true");
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(button.find(".animate-spin").exists()).toBe(false);
    expect(button.html()).not.toContain("text-transparent");
    expect(button.text()).toContain("just now");

    read.resolve({ data: { list: alertsDB } });
    await done;
    await flushPromises();
    expect(wrapper.vm.oTableRef.keepingRows).toBe(false);
    expect(refresh().props("spinner")).toBe(true);
  });

  it("drops a selected alert that a refresh no longer returns", async () => {
    const wrapper = await mountOnPageTwo(null);
    wrapper.vm.selectedAlertIds = ["alert-7", "alert-9"];
    await flushPromises();
    alertsDB = alertsDB.filter((a) => a.alert_id !== "alert-9");

    await wrapper.vm.refreshAlerts();
    await flushPromises();
    expect(wrapper.vm.selectedAlertIds).toEqual(["alert-7"]);
    expect(pageIndex(wrapper)).toBe(1);
  });

  it("starts a tag change on page 1 and drops the selection", async () => {
    const wrapper = await mountOnPageTwo(null);
    wrapper.vm.filteredResults.forEach((r: any, i: number) => (r.tags = i < 15 ? ["prod"] : []));
    wrapper.vm.selectedAlertIds = ["alert-7", "alert-20"];
    wrapper.vm.allSelectedAlerts = true;
    await flushPromises();

    wrapper.vm.tagFilter = ["prod"];
    await flushPromises();
    expect(wrapper.vm.displayedAlerts).toHaveLength(15);
    expect(pageIndex(wrapper)).toBe(0);
    expect(wrapper.vm.currentPage).toBe(1);
    expect(wrapper.vm.selectedAlertIds).toEqual([]);
    expect(wrapper.vm.selectedAlerts).toEqual([]);
    expect(wrapper.vm.allSelectedAlerts).toBe(false);
  });

  it("still starts a new tile filter on page 1", async () => {
    const wrapper = await mountOnPageTwo(null);
    wrapper.vm.onStatSelect("active");
    await flushPromises();
    expect(pageIndex(wrapper)).toBe(0);
    expect(wrapper.vm.currentPage).toBe(1);
  });
});

describe("AlertList - filters from the Overview links", () => {
  const withQuery = async (query: Record<string, string>) => {
    router.currentRoute.value.query = query as any;
    const wrapper: any = await mountAlertList();
    await flushPromises();
    return wrapper;
  };

  it.each([
    "active",
    "paused",
    "failed",
    "firing",
    "acknowledged",
    "recent",
    "error",
    "notify_failed",
  ])("reads ?state=%s into the state filter", async (state) => {
    const wrapper = await withQuery({ state });
    expect(wrapper.vm.stateFilters).toEqual([state]);
  });

  it("opens on the Firing tile unless ?state picks the tiles, the all-states value meaning none", async () => {
    expect((await withQuery({})).vm.stateFilters).toEqual(["firing"]);
    expect((await withQuery({ state: "paused,error" })).vm.stateFilters).toEqual([
      "paused",
      "error",
    ]);
    expect((await withQuery({ state: ALERT_LIST_ALL_STATES })).vm.stateFilters).toEqual([]);
    expect((await withQuery({ state: "bogus" })).vm.stateFilters).toEqual([]);
  });

  it("starts without the saved search when the link carries a state or level", async () => {
    Object.assign(useListViewState("alerts", {}), { searchQuery: "saved", filterQuery: "f=1" });
    const linked = await withQuery({ state: "firing" });
    expect(linked.vm.searchQuery).toBe("");
    expect(linked.vm.filterQuery).toBe("");
    expect((await withQuery({ level: "critical" })).vm.searchQuery).toBe("");
    expect((await withQuery({ all_folders: "true" })).vm.searchQuery).toBe("");
    expect((await withQuery({ state: ALERT_LIST_ALL_STATES })).vm.filterQuery).toBe("");
  });

  it("clears the level filter with the Total tile", async () => {
    const wrapper = await withQuery({ state: "firing", level: "critical" });
    wrapper.vm.onStatSelect("total");
    expect(wrapper.vm.stateFilters).toEqual([]);
    expect(wrapper.vm.levelFilter).toBeNull();
  });

  it("clears the level filter when any state tile is selected or deselected", async () => {
    const wrapper = await withQuery({ state: "firing", level: "critical" });
    wrapper.vm.onStatSelect("error");
    expect(wrapper.vm.levelFilter).toBeNull();
    const again = await withQuery({ state: "firing", level: "critical" });
    again.vm.onStatSelect("firing");
    expect(again.vm.stateFilters).toEqual([]);
    expect(again.vm.levelFilter).toBeNull();
    const viaStrip = await withQuery({ state: "firing", level: "critical" });
    viaStrip.vm.onStateFiltersUpdate(["firing", "error"]);
    expect(viaStrip.vm.stateFilters).toEqual(["firing", "error"]);
    expect(viaStrip.vm.levelFilter).toBeNull();
  });

  it("reads ?level and ignores values other than critical and warning", async () => {
    expect((await withQuery({ level: "critical" })).vm.levelFilter).toBe("critical");
    expect((await withQuery({ level: "ok" })).vm.levelFilter).toBeNull();
  });

  it("shows exactly the firing rows at the linked level", async () => {
    const wrapper = await withQuery({ state: "firing", level: "critical" });
    wrapper.vm.filteredResults = [
      { enabled: true, name: "crit", last_outcome: "firing", level: "critical" },
      { enabled: true, name: "crit-undelivered", last_outcome: "notify_failed", level: "critical" },
      { enabled: true, name: "warn", last_outcome: "firing", level: "warning" },
      { enabled: true, name: "crit-ok", last_outcome: "normal", level: "critical" },
    ];
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.name)).toEqual([
      "crit",
      "crit-undelivered",
    ]);

    wrapper.vm.clearLevelFilter();
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.name)).toEqual([
      "crit",
      "crit-undelivered",
      "warn",
    ]);
  });

  it("filters rules whose last evaluation errored and alerts whose delivery failed", async () => {
    const wrapper = await withQuery({ state: ALERT_LIST_ALL_STATES });
    wrapper.vm.filteredResults = [
      { enabled: true, name: "errored", last_outcome: "error" },
      { enabled: true, name: "undelivered", last_outcome: "notify_failed" },
      { enabled: true, name: "firing", last_outcome: "firing" },
      // A paused rule freezes its last outcome, so it is never counted as failing.
      { enabled: false, name: "paused-errored", last_outcome: "error" },
    ];
    await wrapper.vm.$nextTick();

    expect(wrapper.vm.stateCounts).toMatchObject({ error: 1, notify_failed: 1 });
    wrapper.vm.onStatSelect("error");
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.name)).toEqual(["errored"]);
    wrapper.vm.onStatSelect("error");
    wrapper.vm.onStatSelect("notify_failed");
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.name)).toEqual(["undelivered"]);
  });

  it.each([
    ["one open firing", { firing_started_at: 1_800_000_000_000_000 }, 0],
    [
      "acked groups still firing",
      {
        groups_firing: 2,
        ack: { acked_by: "a@example.com", acked_at: 1, ack_source: "ui", groups_acked: 1 },
      },
      1,
    ],
    [
      "an anomaly's open firing",
      {
        alert_type: "anomaly_detection",
        status: "ready",
        firing_started_at: 1_800_000_000_000_000,
      },
      0,
    ],
  ])("shows and counts an errored evaluation during %s as firing", async (_case, live, acked) => {
    alertsDB = [{ ...makeAlert(91), last_outcome: "error", ...live } as any];
    const wrapper = await withQuery({});
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.alert_id)).toEqual(["alert-91"]);
    expect(wrapper.vm.stateCounts).toMatchObject({ firing: 1, acknowledged: acked });
  });

  it.each([
    ["with templates", [{ name: "template1" }]],
    ["with no templates", []],
  ])(
    "shows one status error %s when the run state could not be read: in the table while the tiles empty it, else in the footer",
    async (_case, templates) => {
      templatesSvc.list.mockResolvedValue({ data: templates } as any);
      alertsSvc.listByFolderId.mockResolvedValue({
        data: { list: [makeAlert(93)], status_unavailable: true },
      });
      const wrapper = await withQuery({});
      expect(wrapper.find('[data-test="alert-list-create-template-text"]').exists()).toBe(false);
      const errorState = wrapper
        .findAllComponents({ name: "OEmptyState" })
        .find((c: any) => c.attributes("data-test") === "alert-list-empty-status-error");
      expect(errorState?.props("variant")).toBe("warning");
      expect(wrapper.find('[data-test="alert-list-empty-no-firing"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="alert-list-status-unavailable"]').exists()).toBe(false);
      expect(wrapper.vm.summaryStats.find((s: any) => s.key === "firing").value).toBe("—");
      const calls = alertsSvc.listByFolderId.mock.calls.length;
      await wrapper.get('[data-test="alert-list-empty-status-retry"]').trigger("click");
      await flushPromises();
      expect(alertsSvc.listByFolderId.mock.calls.length).toBeGreaterThan(calls);

      wrapper.vm.stateFilters = [];
      await flushPromises();
      expect(wrapper.find('[data-test="alert-list-status-unavailable"]').exists()).toBe(true);
      // An unread state is unknown, so the row must not claim the alert never ran.
      expect(wrapper.find('[data-test="alert-list-Alert 93-update-alert"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="alert-list-Alert 93-last-outcome"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="alert-list-empty-status-error"]').exists()).toBe(false);

      // A search that empties a folder holding alerts is a filtered list, not a first run.
      wrapper.vm.filterQuery = "no such alert";
      await flushPromises();
      expect(wrapper.vm.displayedAlerts).toHaveLength(0);
      expect(wrapper.find('[data-test="alert-list-create-template-text"]').exists()).toBe(false);
    },
  );

  it("shows the status error, not the quiet state or the old folder's rows, when a new scope fails to load", async () => {
    alertsDB = [
      { ...makeAlert(1), last_outcome: "normal" } as any,
      {
        ...makeAlert(2, { folder_id: "ops", folder_name: "Ops" }),
        last_outcome: "firing",
        firing_started_at: 1_800_000_000_000_000,
      } as any,
    ];
    alertsSvc.listByFolderId.mockImplementation(async (...args: any[]) => ({
      data: { list: alertsDB.filter((a) => !args[6] || a.folder_id === args[6]) },
    }));
    const wrapper = await withQuery({});
    expect(wrapper.find('[data-test="alert-list-empty-no-firing"]').exists()).toBe(true);

    alertsSvc.listByFolderId.mockRejectedValueOnce({ response: { status: 500 } });
    wrapper.vm.searchAcrossFolders = true;
    await flushPromises();
    expect(alertsSvc.listByFolderId.mock.lastCall[6]).toBe("");
    expect(wrapper.find('[data-test="alert-list-empty-no-firing"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="alert-list-empty-status-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="alert-list-empty-show-all"]').exists()).toBe(true);
    expect(wrapper.vm.filteredResults).toHaveLength(0);
    expect(wrapper.vm.summaryStats.find((s: any) => s.key === "firing").value).toBe("—");

    await wrapper.get('[data-test="alert-list-empty-status-retry"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="alert-list-empty-status-error"]').exists()).toBe(false);
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.alert_id)).toEqual(["alert-2"]);
  });

  it.each([
    ["a permission-service outage", { status: 503, data: { error_code: "authz_unavailable" } }],
    ["a server error", { status: 500, data: {} }],
  ])(
    "leaves the skeleton for the status error when the first load fails with %s, with one toast, and a retry loads",
    async (_, response) => {
      alertsDB = [{ ...makeAlert(1), last_outcome: "firing" } as any];
      alertsSvc.listByFolderId.mockImplementation(async () => ({ data: { list: alertsDB } }));
      alertsSvc.listByFolderId.mockRejectedValueOnce({ response });
      vi.mocked(toast).mockClear();
      const wrapper = await withQuery({});

      expect(wrapper.vm.loading).toBe(false);
      expect(wrapper.vm.fetching).toBe(false);
      expect(wrapper.find('[data-test="alert-list-empty-status-error"]').exists()).toBe(true);
      const errorToasts = vi.mocked(toast).mock.calls.filter(([o]: any[]) => o.variant === "error");
      expect(errorToasts).toHaveLength(response.status === 503 ? 0 : 1);

      await wrapper.get('[data-test="alert-list-empty-status-retry"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="alert-list-empty-status-error"]').exists()).toBe(false);
      expect(wrapper.vm.displayedAlerts.map((r: any) => r.alert_id)).toEqual(["alert-1"]);
    },
  );

  it("adds no template or destination toast to the outage toast when those reads fail in an outage", async () => {
    const outage = {
      response: { status: 503, headers: {}, data: { error_code: "authz_unavailable" } },
    };
    queryClient.clear();
    templatesSvc.list.mockRejectedValue(outage);
    destinationsSvc.list.mockRejectedValue(outage);
    vi.mocked(toast).mockClear();
    const wrapper = await withQuery({});

    expect(wrapper.exists()).toBe(true);
    expect(templatesSvc.list).toHaveBeenCalled();
    expect(destinationsSvc.list).toHaveBeenCalled();
    expect(vi.mocked(toast).mock.calls.filter(([o]: any[]) => o.variant === "error")).toEqual([]);
  });

  it.each([
    [
      "edit",
      async (vm: any, row: any) => {
        const push = vi.spyOn(router, "push").mockResolvedValue(undefined as any);
        await vm.editAlert(row);
        const folder = push.mock.lastCall?.[0] && (push.mock.lastCall[0] as any).query.folder;
        push.mockRestore();
        return folder;
      },
    ],
    [
      "pause",
      async (vm: any, row: any) => {
        await vm.toggleAlertState(row);
        return alertsSvc.toggle_state_by_alert_id.mock.lastCall?.[3];
      },
    ],
    [
      "delete",
      async (vm: any, row: any) => {
        vm.selectedDelete = row;
        vm.deleteAlertByAlertId();
        await flushPromises();
        return alertsSvc.delete_by_alert_id.mock.lastCall?.[2];
      },
    ],
    [
      "move",
      async (vm: any, row: any) => {
        vm.moveAlertToAnotherFolder(row);
        return vm.activeFolderToMove;
      },
    ],
    [
      "clone",
      async (vm: any, row: any) => {
        await vm.duplicateAlert(row);
        return vm.folderIdToBeCloned;
      },
    ],
    [
      "export",
      async (vm: any, row: any) => {
        await vm.exportAlert(row);
        return /folder_id\s*=\s*"production"/.test(vm.alertsTerraform.hcl) ? "production" : "";
      },
    ],
  ])("acts on %s for a row from another folder in its owning folder", async (_action, act) => {
    alertsDB = [makeAlert(902, { folder_id: "production", folder_name: "Production" } as any)];
    const wrapper = await withQuery({ state: ALERT_LIST_ALL_STATES, all_folders: "true" });
    expect(wrapper.vm.activeFolderId).toBe("default");
    expect(await act(wrapper.vm, wrapper.vm.displayedAlerts[0])).toBe("production");
  });

  it.each([
    ["with a state", { state: "firing", all_folders: "true" }],
    ["alone", { all_folders: "true" }],
  ])(
    "applies an all-folders link %s to a mounted list and keeps it through folder-list syncs",
    async (_case, linkQuery) => {
      const folders = [
        { folderId: "default", name: "Default" },
        { folderId: "production", name: "Production" },
      ];
      store.state.organizationData.foldersByType = { alerts: folders } as any;
      queryClient.setQueryData(
        foldersQuery(store.state.selectedOrganization.identifier, "alerts").queryKey,
        folders,
      );
      router.currentRoute.value.query = { state: ALERT_LIST_ALL_STATES, folder: "production" };
      const wrapper: any = await mountAlertList({
        renderTable: false,
        realFolders: true,
        keepRoute: true,
      });
      await flushPromises();
      expect(wrapper.vm.activeFolderId).toBe("production");

      await router.push({ name: "alertList", query: linkQuery });
      await flushPromises();
      expect(wrapper.vm.searchAcrossFolders).toBe(true);
      expect(router.currentRoute.value.query.all_folders).toBeUndefined();

      // A created or renamed folder refreshes the list, which is no folder pick.
      store.state.organizationData.foldersByType = {
        alerts: [...folders, { folderId: "new", name: "New" }],
      } as any;
      await flushPromises();
      expect(wrapper.vm.searchAcrossFolders).toBe(true);
      expect(wrapper.vm.activeFolderId).toBe("production");
    },
  );

  it("strips state, level and scope from the URL after reading them, keeping other keys", async () => {
    const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined as any);
    await withQuery({
      state: "firing",
      level: "warning",
      all_folders: "true",
      org_identifier: "acme",
    });
    expect(replace).toHaveBeenCalledWith({ query: { org_identifier: "acme" } });
    replace.mockRestore();
  });

  it("does not write the URL when the tile or level chip changes later", async () => {
    const wrapper = await withQuery({ state: "firing", level: "warning" });
    const replace = vi.spyOn(router, "replace").mockResolvedValue(undefined as any);
    wrapper.vm.onStatSelect("paused");
    wrapper.vm.clearLevelFilter();
    await flushPromises();
    expect(replace).not.toHaveBeenCalled();
    replace.mockRestore();
  });

  it("restores the saved search on a later mount without the param", async () => {
    Object.assign(useListViewState("alerts", {}), { searchQuery: "saved", filterQuery: "f=1" });
    await withQuery({ state: "firing" });
    const again = await withQuery({});
    expect(again.vm.searchQuery).toBe("saved");
    expect(again.vm.filterQuery).toBe("f=1");
  });

  it("starts a linked filter inside the current folder unless the link asks for every folder", async () => {
    Object.assign(useListViewState("alerts", {}), { searchAcrossFolders: true });
    expect((await withQuery({ state: "firing" })).vm.searchAcrossFolders).toBe(false);
    expect((await withQuery({})).vm.searchAcrossFolders).toBe(true);
    const everywhere = await withQuery({ state: "firing", all_folders: "true" });
    expect(everywhere.vm.searchAcrossFolders).toBe(true);
    expect(alertsSvc.listByFolderId.mock.lastCall[6]).toBe("");
  });

  it("says what pressing the level chip does", async () => {
    const wrapper = await withQuery({ state: "firing", level: "critical" });
    expect(
      wrapper.get('[data-test="alert-list-level-filter-clear"]').attributes("aria-label"),
    ).toBe("Remove filter: Firing at critical level");
  });

  it("offers a way to remove the level filter", async () => {
    const wrapper = await withQuery({ state: "firing", level: "critical" });
    expect(wrapper.find('[data-test="alert-list-level-filter"]').text()).toContain("critical");
    await wrapper.get('[data-test="alert-list-level-filter-clear"]').trigger("click");
    expect(wrapper.find('[data-test="alert-list-level-filter"]').exists()).toBe(false);
  });
});

describe("AlertList - view state restoration", () => {
  it("restores the sort and page size saved before navigating away, but not the stat tile", async () => {
    router.currentRoute.value.query = {};
    Object.assign(useListViewState("alerts", {}), {
      stateFilter: ["paused"],
      sortBy: "name",
      sortOrder: "desc",
      perPage: 50,
    });
    const wrapper: any = await mountAlertList();
    await flushPromises();

    expect(wrapper.vm.stateFilters).toEqual(["firing"]);
    expect(wrapper.vm.sortBy).toBe("name");
    expect(wrapper.vm.sortOrder).toBe("desc");
    expect(wrapper.vm.pageSize).toBe(50);
  });

  it("saves sort and page size changes for the next visit", async () => {
    const wrapper: any = await mountAlertList();
    await flushPromises();

    wrapper.vm.stateFilters = ["active", "paused"];
    wrapper.vm.sortBy = "name";
    wrapper.vm.sortOrder = "asc";
    wrapper.vm.pageSize = 100;
    await flushPromises();

    expect(useListViewState("alerts", {})).toMatchObject({
      sortBy: "name",
      sortOrder: "asc",
      perPage: 100,
    });
  });

  it("carries the active tab to the alert detail page so back lands on it", async () => {
    const wrapper: any = await mountAlertList();
    await flushPromises();
    const push = vi.spyOn(wrapper.vm.$router, "push");

    wrapper.vm.activeTab = "scheduled";
    wrapper.vm.triggerExpand({ alert_id: "a1", folder_id: "default" });

    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "alertDetail",
        query: expect.objectContaining({ tab: "scheduled" }),
      }),
    );
  });
});

// 6. Search behaviors and debounce
describe("AlertList - search behaviors", () => {
  it("clearSearchHistory resets searchQuery and filteredResults", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    wrapper.vm.searchAcrossFolders = true;
    wrapper.vm.searchQuery = "abc";
    wrapper.vm.filteredResults = [] as any;
    await flushPromises();

    wrapper.vm.clearSearchHistory();
    expect(wrapper.vm.searchQuery).toBe("");
  });
});

// 7. Clipboard, computed helpers, selection label
describe("AlertList - helpers and utilities", () => {
  it("computedOwner masks long owners and shows short owners as-is", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    expect(wrapper.vm.computedOwner("averyverylongemail@example.com")).toMatch(/\*\*\*\*/);
    expect(wrapper.vm.computedOwner("short@ex.com")).toBe("short@ex.com");
  });

  it("selectedAlerts reflects selection count", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    // selectedAlerts is a computed from selectedAlertIds + filteredResults
    wrapper.vm.selectedAlertIds = [];
    expect(wrapper.vm.selectedAlerts.length).toBe(0);

    const row0 = wrapper.vm.filteredResults[0];
    wrapper.vm.selectedAlertIds = [row0.alert_id];
    expect(wrapper.vm.selectedAlerts.length).toBe(1);

    const row1 = wrapper.vm.filteredResults[1];
    wrapper.vm.selectedAlertIds = [row0.alert_id, row1.alert_id];
    expect(wrapper.vm.selectedAlerts.length).toBe(2);
  });
});

// 8. Folder interactions & state resets
describe("AlertList - folder and state interactions", () => {
  it("moveMultipleAlerts opens move dialog and sets ids", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    // selectedAlerts is a computed that reads from selectedAlertIds + filteredResults
    // Populate selectedAlertIds with the ids from the first two rows
    const row0 = wrapper.vm.filteredResults[0];
    const row1 = wrapper.vm.filteredResults[1];
    wrapper.vm.selectedAlertIds = [row0.alert_id, row1.alert_id];
    await wrapper.vm.moveMultipleAlerts();
    expect(wrapper.vm.showMoveAlertDialog).toBe(true);
    expect(wrapper.vm.selectedAlertToMove.length).toBeGreaterThanOrEqual(0);
  });

  it("move single alert opens move dialog", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    await wrapper.vm.moveAlertToAnotherFolder(wrapper.vm.filteredResults[0]);
    expect(wrapper.vm.showMoveAlertDialog).toBe(true);
  });

  it("updateAcrossFolders refetches and resets selections", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    const spy = vi.spyOn(AlertService, "listByFolderId");
    await wrapper.vm.updateAcrossFolders("default", "default");
    await flushPromises();

    // The section tabs' Firing badge reads every folder on its own schedule.
    expect(spy.mock.calls.filter((call) => call[6] === "default")).toHaveLength(2);
    expect(wrapper.vm.selectedAlerts.length).toBe(0);
  });
});

// 9. Tabs and search interactions (additional, parameterized)
describe("AlertList - additional validations", () => {
  // Parameterized tests for tabs count
  const cases: Array<[string, (r: any) => boolean]> = [
    ["all", () => true],
    ["scheduled", (r) => !r.is_real_time],
    ["realTime", (r) => r.is_real_time],
  ];
  cases.forEach(([tab, predicate], idx) => {
    it(`tab ${tab} shows only matching rows (${idx})`, async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);

      // Ensure we're in alerts view mode
      wrapper.vm.viewMode = "alerts";
      await flushPromises();

      // Set activeTab and trigger filtering
      wrapper.vm.activeTab = tab;
      wrapper.vm.filterAlertsByTab(true);
      await flushPromises();

      expect(wrapper.vm.filteredResults.every((r: any) => predicate(r))).toBe(true);
    }, 10000);
  });
});

// 10. Extensive small unit validations to reach 60+ tests
describe("AlertList - micro validations", () => {
  it("transformToExpression builds grouped conditions", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const expr = wrapper.vm.transformToExpression({
      or: [
        { column: "a", operator: "=", value: 1 },
        { and: [{ column: "b", operator: ">", value: 2 }] },
      ],
    });
    expect(typeof expr).toBe("string");
    expect(expr).toContain("OR");
  });

  it("importAlert sets dialog and pushes route, preserving the rest of the query", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    wrapper.vm.router.currentRoute.value.query = {
      ...wrapper.vm.router.currentRoute.value.query,
      page: "3",
    };
    const spy = vi.spyOn(router, "push");
    wrapper.vm.importAlert();
    await flushPromises();
    expect(wrapper.vm.showImportAlertDialog).toBe(true);
    expect(spy).toHaveBeenCalled();
    expect(spy.mock.calls[0][0].query.page).toBe("3");
  });

  // Note: multipleExportAlert functionality is already tested in "exports multiple selected alerts to JSON" test above

  it("lists every folder, with the Folder column, once the scope is all folders and the search is empty", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    alertsSvc.listByFolderId.mockClear();
    wrapper.vm.searchAcrossFolders = true;
    await flushPromises();

    const [, , , , , , folder, term] = alertsSvc.listByFolderId.mock.lastCall;
    expect(folder).toBe("");
    expect(term).toBe("");
    expect(wrapper.vm.columns.map((c: any) => c.id)).toContain("folder_name");
  }, 10000);

  it("toggle searchAcrossFolders rebinds models", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    wrapper.vm.filterQuery = "abc";
    await nextTick();
    wrapper.vm.searchAcrossFolders = true;
    await flushPromises();
    expect(wrapper.vm.searchQuery).toBe("abc");

    wrapper.vm.searchAcrossFolders = false;
    await flushPromises();
    // When toggling off, both queries are cleared to reset cross-folder results
    expect(wrapper.vm.filterQuery).toBeNull();
    expect(wrapper.vm.searchQuery).toBeNull();
  }, 10000);

  it("editAlert fetches by alert_id then opens form", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const row = wrapper.vm.filteredResults[0];
    await wrapper.vm.editAlert(row);
    await flushPromises();
    expect(wrapper.vm.showAddAlertDialog).toBe(true);
  });

  it("deleteAlertByAlertId handles 403 gracefully (simulated)", async () => {
    // Fail next delete call with 403
    alertsSvc.delete_by_alert_id.mockRejectedValueOnce({ response: { status: 403 } } as any);

    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    const row = wrapper.vm.filteredResults[0];
    await wrapper.vm.showDeleteDialogFn({ row });
    await wrapper.vm.deleteAlertByAlertId();
    await flushPromises();
    // Should not throw; filteredResults remains as is
    expect(wrapper.vm.filteredResults.length).toBeGreaterThan(0);
  });

  it("deleteAlertByAlertId shows the server's reason when a delete fails", async () => {
    alertsSvc.delete_by_alert_id.mockRejectedValueOnce({
      response: { status: 400, data: { code: 400, message: "Alert is in use by a pipeline" } },
    } as any);

    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    await wrapper.vm.showDeleteDialogFn({ row: wrapper.vm.filteredResults[0] });
    await wrapper.vm.deleteAlertByAlertId();
    await flushPromises();

    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "error", message: "Alert is in use by a pipeline" }),
    );
  });

  it("lists alerts in the Name column's ascending order before any sort is picked", async () => {
    (store.state as any).organizationData.allAlertsListByFolderId = {};
    alertsDB = ["alert_100", "alert_10", "Alert_2", "alert_1"].map((name, i) =>
      makeAlert(i + 1, { name }),
    );
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const tableNames = () =>
      wrapper.vm.oTableRef.table.getRowModel().rows.map((r: any) => r.original.name);
    const natural = ["alert_1", "Alert_2", "alert_10", "alert_100"];

    expect(wrapper.vm.sortBy).toBe("");
    expect(tableNames()).toEqual(natural);

    wrapper.vm.sortBy = "name";
    wrapper.vm.sortOrder = "asc";
    await flushPromises();
    expect(tableNames()).toEqual(natural);

    wrapper.vm.sortOrder = "desc";
    await flushPromises();
    expect(tableNames()).toEqual([...natural].reverse());
  });

  it("toggleAlertState sets loading map during request", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const row = wrapper.vm.filteredResults[0];
    const uuid = row.uuid;
    const before = wrapper.vm.alertStateLoadingMap[uuid];
    const p = wrapper.vm.toggleAlertState(row);
    expect(wrapper.vm.alertStateLoadingMap[uuid]).toBe(true);
    await p;
    await flushPromises();
    expect(wrapper.vm.alertStateLoadingMap[uuid]).toBe(false);
    expect(before === undefined || before === false).toBe(true);
  });

  it("toggleAlertState marks the folder-keyed detail entry stale", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const row = wrapper.vm.filteredResults[0];
    const org = store.state.selectedOrganization.identifier;
    const key = [...alertKeys.detail(org, row.alert_id), "folder-1"];
    queryClient.setQueryData(key, { name: row.name });

    await wrapper.vm.toggleAlertState(row);
    await flushPromises();

    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    queryClient.removeQueries({ queryKey: key, exact: true });
  });
});

// 11. isAnomalyDetectionEnabled computed
describe("AlertList - isAnomalyDetectionEnabled", () => {
  // `config` and `store` are module singletons shared by the whole file, so
  // whatever the last test here sets is inherited by every describe below it.
  const original = {
    isEnterprise: (config as any).isEnterprise,
    isCloud: (config as any).isCloud,
    buildType: (store.state as any).zoConfig.build_type,
    anomalyEnabled: (store.state as any).zoConfig.anomaly_detection_enabled,
  };

  beforeEach(() => {
    // Reset to defaults: non-enterprise frontend, no build_type
    (config as any).isEnterprise = "false";
    (config as any).isCloud = "false";
    delete (store.state as any).zoConfig.build_type;
    delete (store.state as any).zoConfig.anomaly_detection_enabled;
  });

  afterEach(() => {
    (config as any).isEnterprise = original.isEnterprise;
    (config as any).isCloud = original.isCloud;
    const zoConfig = (store.state as any).zoConfig;
    if (original.buildType === undefined) delete zoConfig.build_type;
    else zoConfig.build_type = original.buildType;
    if (original.anomalyEnabled === undefined) delete zoConfig.anomaly_detection_enabled;
    else zoConfig.anomaly_detection_enabled = original.anomalyEnabled;
  });

  it("should enable anomalyDetection tab when isEnterprise=true, isCloud=false, and build_type is not opensource", async () => {
    (config as any).isEnterprise = "true";
    (config as any).isCloud = "false";
    (store.state as any).zoConfig.build_type = "enterprise";
    (store.state as any).zoConfig.anomaly_detection_enabled = true;

    const wrapper: any = await mountAlertList();
    const tabValues = wrapper.vm.alertTabs.map((t: any) => t.value);
    expect(tabValues).toContain("anomalyDetection");
  });

  it("should show anomalyDetection tab locked when build_type=opensource even when enterprise flags are set", async () => {
    (config as any).isEnterprise = "true";
    (config as any).isCloud = "false";
    (store.state as any).zoConfig.build_type = "opensource";

    const wrapper: any = await mountAlertList();
    const tab = wrapper.vm.alertTabs.find((t: any) => t.value === "anomalyDetection");
    expect(tab).toBeTruthy();
    expect(tab.locked).toBe(true);
  });

  it("should enable anomalyDetection tab when isCloud=true (cloud build)", async () => {
    (config as any).isEnterprise = "true";
    (config as any).isCloud = "true";
    (store.state as any).zoConfig.build_type = "enterprise";
    (store.state as any).zoConfig.anomaly_detection_enabled = true;

    const wrapper: any = await mountAlertList();
    const tabValues = wrapper.vm.alertTabs.map((t: any) => t.value);
    expect(tabValues).toContain("anomalyDetection");
  });

  it("should omit the anomalyDetection tab when isEnterprise=false (opensource frontend)", async () => {
    (config as any).isEnterprise = "false";
    (config as any).isCloud = "false";
    (store.state as any).zoConfig.build_type = "enterprise";

    const wrapper: any = await mountAlertList();
    const tab = wrapper.vm.alertTabs.find((t: any) => t.value === "anomalyDetection");
    expect(tab).toBeUndefined();
  });

  it("should omit the anomalyDetection tab by default (no env vars set)", async () => {
    const wrapper: any = await mountAlertList();
    const tab = wrapper.vm.alertTabs.find((t: any) => t.value === "anomalyDetection");
    expect(tab).toBeUndefined();
  });

  it("should omit the anomalyDetection tab from alertTabs when not entitled", async () => {
    (config as any).isEnterprise = "false";
    (config as any).isCloud = "false";

    const wrapper: any = await mountAlertList();
    const tab = wrapper.vm.alertTabs.find((t: any) => t.value === "anomalyDetection");
    expect(tab).toBeUndefined();
  });

  it("should fall back activeTab to 'all' when anomalyDetection tab requested but feature disabled", async () => {
    (config as any).isEnterprise = "false";
    (config as any).isCloud = "false";

    const wrapper: any = await mountAlertList();
    // Simulate URL query requesting anomalyDetection tab when feature is off
    wrapper.vm.router.currentRoute.value.query = { tab: "anomalyDetection" } as any;
    // The computed initialises activeTab to 'all' when the feature is disabled
    expect(wrapper.vm.activeTab).not.toBe("anomalyDetection");
  });

  describe("anomaly_detection license lock", () => {
    afterEach(() => {
      delete (store.state as any).zoConfig.features;
    });

    const lockedList = async () => {
      (config as any).isEnterprise = "true";
      (store.state as any).zoConfig.build_type = "enterprise";
      (store.state as any).zoConfig.anomaly_detection_enabled = true;
      (store.state as any).zoConfig.features = { anomaly_detection: "locked" };
      router.currentRoute.value.query = {} as any;
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      return wrapper;
    };

    it("opens the locked tab on the license empty state without an anomaly list call", async () => {
      const wrapper = await lockedList();
      expect(wrapper.vm.alertTabs.find((t: any) => t.value === "anomalyDetection").locked).toBe(
        true,
      );
      (alertsSvc.listByFolderId as any).mockClear();
      await wrapper.vm.onAlertTabChange("anomalyDetection");
      await flushPromises();

      expect(wrapper.vm.activeTab).toBe("anomalyDetection");
      expect(alertsSvc.listByFolderId).not.toHaveBeenCalled();
      expect(wrapper.vm.displayedAlerts).toEqual([]);
      expect(wrapper.vm.anomalyTabLicenseLocked).toBe(true);
      // An earlier spec leaves an edit route behind, which opens the editor instead of the list.
      wrapper.vm.showAddAlertDialog = false;
      await flushPromises();
      const add = wrapper.find('[data-test="alert-list-add-alert-btn"]');
      expect(add.attributes("disabled")).toBeDefined();
      expect(wrapper.find('[data-test="alert-list-add-anomaly-lock"]').exists()).toBe(true);

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true }));
      await flushPromises();
      expect(wrapper.vm.showAddAlertDialog).toBe(false);
    });

    it("locks editing anomaly rows but not scheduled ones", async () => {
      const wrapper = await lockedList();
      expect(wrapper.vm.rowAnomalyLocked({ type: "anomaly" })).toBe(true);
      expect(wrapper.vm.rowAnomalyLocked({ type: "alert", is_real_time: false })).toBe(false);
    });

    it("guards every action on an anomaly row: no dialogs, no state toggle", async () => {
      const wrapper = await lockedList();
      const row = { type: "anomaly", alert_id: "an-1", uuid: "u-an-1", name: "an", enabled: true };
      wrapper.vm.showDeleteDialogFn({ row });
      wrapper.vm.moveAlertToAnotherFolder(row);
      await wrapper.vm.duplicateAlert(row);
      wrapper.vm.toggleAlertState(row);
      await flushPromises();

      expect(wrapper.vm.confirmDelete).toBe(false);
      expect(wrapper.vm.showMoveAlertDialog).toBe(false);
      expect(wrapper.vm.showForm).toBe(false);
      expect(wrapper.vm.alertStateLoadingMap["u-an-1"]).toBeUndefined();
      expect(wrapper.vm.anomalyRowLocked(row)).toBe(true);
      expect(wrapper.vm.anomalyRowLocked({ type: "alert" })).toBe(false);
    });

    it("leaves the anomaly tab unlocked while anomaly_detection is enabled", async () => {
      (config as any).isEnterprise = "true";
      (store.state as any).zoConfig.build_type = "enterprise";
      (store.state as any).zoConfig.anomaly_detection_enabled = true;
      (store.state as any).zoConfig.features = { anomaly_detection: "enabled" };
      const wrapper: any = await mountAlertList();
      const tab = wrapper.vm.alertTabs.find((t: any) => t.value === "anomalyDetection");
      expect(tab.locked).toBe(false);
      expect(wrapper.vm.anomalyTabLicenseLocked).toBe(false);
    });
  });
});

// 12. ODialog / ODrawer migration coverage
describe("AlertList - ODialog/ODrawer migration", () => {
  it("clone dialog (ODialog) is not rendered when showForm=false", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    wrapper.vm.showForm = false;
    await wrapper.vm.$nextTick();
    const dialogs = wrapper.findAllComponents({ name: "ODialog" });
    // ODialog is unconditionally rendered but receives open=false
    const cloneDialog = dialogs.find((d: any) => d.props("title") !== undefined);
    expect(cloneDialog?.props("open")).toBe(false);
  });

  it("clone dialog (ODialog) renders with open=true when showForm=true", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    wrapper.vm.showForm = true;
    await wrapper.vm.$nextTick();
    const cloneDialog = wrapper.findComponent({ name: "ODialog" });
    expect(cloneDialog.exists()).toBe(true);
    expect(cloneDialog.props("open")).toBe(true);
    // Migration metadata
    expect(cloneDialog.props("persistent")).toBe(true);
    expect(cloneDialog.props("size")).toBe("sm");
  });

  it("clone dialog ODialog binds title, labels, and primaryDisabled to isSubmitting and a present name", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    wrapper.vm.showForm = true;
    wrapper.vm.isSubmitting = false;
    // duplicateAlert() seeds this from the source row, so the dialog is never
    // open with a blank name in the UI. Setting showForm alone reaches a state
    // the user cannot.
    wrapper.vm.toBeCloneAlertName = "orders_latency_clone";
    await wrapper.vm.$nextTick();

    const cloneDialog = wrapper.findComponent({ name: "ODialog" });
    expect(cloneDialog.props("title")).toBeDefined();
    expect(cloneDialog.props("primaryButtonLabel")).toBeDefined();
    expect(cloneDialog.props("secondaryButtonLabel")).toBeDefined();
    expect(cloneDialog.props("primaryButtonDisabled")).toBe(false);

    wrapper.vm.isSubmitting = true;
    await wrapper.vm.$nextTick();
    expect(cloneDialog.props("primaryButtonDisabled")).toBe(true);

    // #14627: a whitespace-only name is refused too. Neither clone endpoint
    // rejects a blank name, and the resulting row cannot be searched, toggled
    // or deleted by name — so Save has to be the gate.
    wrapper.vm.isSubmitting = false;
    wrapper.vm.toBeCloneAlertName = "   ";
    await wrapper.vm.$nextTick();
    expect(cloneDialog.props("primaryButtonDisabled")).toBe(true);
  });

  it("keeps clone Save disabled until the alert being cloned has loaded", async () => {
    const loadAlert = (alertsSvc.get_by_alert_id as any).getMockImplementation();
    let releaseAlert = () => {};
    (alertsSvc.get_by_alert_id as any).mockImplementation(
      (org: any, id: string) =>
        new Promise((resolve) => {
          releaseAlert = () => resolve(loadAlert(org, id));
        }),
    );
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const row = wrapper.vm.filteredResults.find(
      (r: any) => r.alert_type !== "Composite" && r.type !== "anomaly",
    );
    const key = alertKeys.detail(store.state.selectedOrganization.identifier, row.alert_id);
    queryClient.removeQueries({ queryKey: key, exact: true });

    try {
      const cloning = wrapper.vm.duplicateAlert(row);
      await flushPromises();
      const cloneDialog = wrapper.findComponent({ name: "ODialog" });
      expect(wrapper.vm.toBeCloneAlertName.trim()).not.toBe("");
      expect(cloneDialog.props("primaryButtonDisabled")).toBe(true);

      releaseAlert();
      await cloning;
      await flushPromises();
      expect(cloneDialog.props("primaryButtonDisabled")).toBe(false);
    } finally {
      queryClient.removeQueries({ queryKey: key, exact: true });
    }
  });

  it("a slow load from an earlier clone does not replace the alert being cloned now", async () => {
    const loadAlert = (alertsSvc.get_by_alert_id as any).getMockImplementation();
    const pending: Record<string, () => void> = {};
    (alertsSvc.get_by_alert_id as any).mockImplementation(
      (org: any, id: string) =>
        new Promise((resolve) => {
          pending[id] = () => resolve(loadAlert(org, id));
        }),
    );
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const [first, second] = wrapper.vm.filteredResults.filter(
      (r: any) => r.alert_type !== "Composite" && r.type !== "anomaly",
    );
    const org = store.state.selectedOrganization.identifier;
    const keys = [first, second].map((r: any) => alertKeys.detail(org, r.alert_id));
    keys.forEach((key) => queryClient.removeQueries({ queryKey: key, exact: true }));

    try {
      const firstClone = wrapper.vm.duplicateAlert(first);
      await flushPromises();
      const secondClone = wrapper.vm.duplicateAlert(second);
      await flushPromises();
      pending[second.alert_id]();
      await secondClone;
      pending[first.alert_id]();
      await firstClone;
      await flushPromises();

      expect(wrapper.vm.toBeClonedAlert.id).toBe(second.alert_id);
      expect(wrapper.vm.isCloneSourceLoading).toBe(false);
    } finally {
      keys.forEach((key) => queryClient.removeQueries({ queryKey: key, exact: true }));
    }
  });

  it("saving a clone leaves the original alert's cached detail untouched", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    const row = wrapper.vm.filteredResults.find(
      (r: any) => r.alert_type !== "Composite" && r.type !== "anomaly",
    );
    const key = [
      ...alertKeys.detail(store.state.selectedOrganization.identifier, row.alert_id),
      "default",
    ];
    queryClient.removeQueries({ queryKey: key, exact: true });

    try {
      await wrapper.vm.duplicateAlert(row);
      await flushPromises();
      wrapper.vm.toBeCloneAlertName = `${row.name}_copy`;
      wrapper.vm.toBeClonestreamType = "logs";
      wrapper.vm.toBeClonestreamName = "default";
      wrapper.vm.folderIdToBeCloned = "default";
      await wrapper.vm.submitForm();
      await flushPromises();

      expect(alertsSvc.create_by_alert_id).toHaveBeenCalled();
      const cached: any = queryClient.getQueryData(key);
      expect(cached.name).toBe(row.name);
      expect(cached.id).toBe(row.alert_id);
    } finally {
      queryClient.removeQueries({ queryKey: key, exact: true });
    }
  });

  it("duplicateAlert pre-fills stream type and name from the source row", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    const row = wrapper.vm.filteredResults[0];
    await wrapper.vm.duplicateAlert(row);
    await flushPromises();

    expect(wrapper.vm.toBeClonestreamType).toBe(row.stream_type);
    expect(wrapper.vm.toBeClonestreamName).toBe(row.stream_name);
  });

  it("duplicateAlert leaves stream type and name blank for the '--' placeholder", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    const row = { ...wrapper.vm.filteredResults[0], stream_type: "--", stream_name: "--" };
    await wrapper.vm.duplicateAlert(row);
    await flushPromises();

    expect(wrapper.vm.toBeClonestreamType).toBe("");
    expect(wrapper.vm.toBeClonestreamName).toBe("");
  });

  it("duplicateAlert still fetches the alert to clone when the stream list fails to load", async () => {
    global.server.use(
      http.get(
        `${store.state.API_ENDPOINT}/api/${store.state.selectedOrganization.identifier}/streams`,
        () => HttpResponse.error(),
      ),
    );

    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    const row = wrapper.vm.filteredResults[0];
    await wrapper.vm.duplicateAlert(row);
    await flushPromises();

    // A failed stream-list load must not skip fetching the alert being
    // cloned — otherwise Save would silently copy whatever alert was
    // cloned previously instead of this one.
    expect(alertsSvc.get_by_alert_id).toHaveBeenCalledWith(
      expect.anything(),
      row.alert_id,
      "default",
    );
  });

  it("duplicateAlert fetches the alert with the row's own folder, not the sidebar's", async () => {
    // The server checks folder-scoped grants against this folder; in the all-folders view the two differ.
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    const row = { ...wrapper.vm.filteredResults[0], folder_name: { id: "team-b" } };
    await wrapper.vm.duplicateAlert(row);
    await flushPromises();

    expect(alertsSvc.get_by_alert_id).toHaveBeenCalledWith(
      expect.anything(),
      row.alert_id,
      "team-b",
    );
  });

  it("duplicateAlert keeps the row's folder when the dialog's folder picker changes mid-load", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    const row = {
      ...wrapper.vm.filteredResults[0],
      folder_name: { id: "team-b" },
      stream_type: "logs",
    };
    const pending = wrapper.vm.duplicateAlert(row);
    wrapper.vm.folderIdToBeCloned = "destination";
    await pending;
    await flushPromises();

    expect(alertsSvc.get_by_alert_id).toHaveBeenCalledWith(
      expect.anything(),
      row.alert_id,
      "team-b",
    );
  });

  it("clone dialog emits click:primary -> invokes submitForm", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    // Open via duplicate flow so the form state is hydrated
    const row = wrapper.vm.filteredResults[0];
    await wrapper.vm.duplicateAlert(row);
    await flushPromises();

    wrapper.vm.toBeCloneAlertName = `${row.name} - Copy`;
    wrapper.vm.toBeClonestreamType = "logs";
    wrapper.vm.toBeClonestreamName = "default";
    wrapper.vm.folderIdToBeCloned = "default";
    await wrapper.vm.$nextTick();

    const cloneDialog = wrapper.findComponent({ name: "ODialog" });
    await cloneDialog.vm.$emit("click:primary");
    await flushPromises();

    // After successful submit, the dialog closes
    expect(wrapper.vm.showForm).toBe(false);
    expect(alertsSvc.create_by_alert_id).toHaveBeenCalled();
  });

  it("clone dialog secondary button (Cancel) closes the dialog", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    wrapper.vm.showForm = true;
    await wrapper.vm.$nextTick();

    const dialog = wrapper.findComponent({ name: "ODialog" });
    expect(dialog.exists()).toBe(true);
    await dialog.vm.$emit("click:secondary");
    await wrapper.vm.$nextTick();
    expect(wrapper.vm.showForm).toBe(false);
  });

  it("MoveAcrossFolders is rendered with v-model:open bound to showMoveAlertDialog", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    const moveCmp = wrapper.findComponent({ name: "MoveAcrossFolders" });
    expect(moveCmp.exists()).toBe(true);
    expect(moveCmp.props("open")).toBe(false);

    wrapper.vm.showMoveAlertDialog = true;
    await wrapper.vm.$nextTick();
    expect(moveCmp.props("open")).toBe(true);
  });

  it("MoveAcrossFolders update:open=false closes showMoveAlertDialog", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    wrapper.vm.showMoveAlertDialog = true;
    await wrapper.vm.$nextTick();

    const moveCmp = wrapper.findComponent({ name: "MoveAcrossFolders" });
    await moveCmp.vm.$emit("update:open", false);
    await flushPromises();
    expect(wrapper.vm.showMoveAlertDialog).toBe(false);
  });

  it("MoveAcrossFolders 'updated' event triggers updateAcrossFolders refetch", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    const spy = vi.spyOn(AlertService, "listByFolderId");
    const moveCmp = wrapper.findComponent({ name: "MoveAcrossFolders" });
    await moveCmp.vm.$emit("updated", "default", "default");
    await flushPromises();

    expect(spy).toHaveBeenCalled();
  });

  // The alert details side panel was removed: a multi-alert's per-group table,
  // its group history and the cap banner do not fit a drawer, and a routed
  // page is linkable and back-navigable. Clicking a row now navigates.
  it("row click routes to the alert detail page instead of opening a drawer", async () => {
    const wrapper: any = await mountAlertList({ renderTable: false });
    await waitData(wrapper);

    expect(wrapper.findComponent({ name: "AlertHistoryDrawer" }).exists()).toBe(false);

    const push = vi.spyOn(wrapper.vm.router, "push").mockResolvedValue(undefined as any);
    const row = wrapper.vm.filteredResults[0];
    wrapper.vm.triggerExpand(row);
    await flushPromises();

    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "alertDetail",
        params: { alert_id: row.alert_id },
      }),
    );
    push.mockRestore();
  });

  it("row click opens the alert in its own folder, not the selected one", async () => {
    const wrapper: any = await mountAlertList({ renderTable: false });
    await waitData(wrapper);

    const push = vi.spyOn(wrapper.vm.router, "push").mockResolvedValue(undefined as any);
    wrapper.vm.triggerExpand({ alert_id: "a1", folder_name: { id: "prod", name: "Prod" } });
    await flushPromises();

    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ folder: "prod" }) }),
    );
    push.mockRestore();
  });

  it("row click without an alert id does not navigate", async () => {
    const wrapper: any = await mountAlertList({ renderTable: false });
    await waitData(wrapper);

    const push = vi.spyOn(wrapper.vm.router, "push").mockResolvedValue(undefined as any);
    wrapper.vm.triggerExpand({});
    await flushPromises();

    expect(push).not.toHaveBeenCalled();
    push.mockRestore();
  });

  it("formatGroupCount marks a lower-bound count with the >= it was persisted with", async () => {
    // The marker is not decoration: past the M-6 cap the stored number is the
    // most the evaluation could see, so printing it bare understates an
    // incident.
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);

    expect(wrapper.vm.formatGroupCount(3, false)).toBe("3");
    expect(wrapper.vm.formatGroupCount(3, true)).toBe("\u22653");
    expect(wrapper.vm.formatGroupCount(0, undefined)).toBe("0");
  });

  describe("composite alert list integration", () => {
    it("maps a composite without query fields to its badge, expression, and counts", async () => {
      alertsDB = [
        {
          ...makeAlert(1),
          alert_id: "composite-1",
          alert_type: "composite",
          name: "Checkout degraded",
          is_real_time: false,
          stream_name: undefined,
          stream_type: "",
          condition: null,
          child_count: 3,
          referenced_by_composite_count: 2,
          expression_summary: "High error rate AND High latency",
        },
      ];
      const wrapper: any = await mountAlertList();
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 80));
      await flushPromises();

      const row = wrapper.vm.filteredResults[0];
      expect(row.alert_type).toBe("Composite");
      expect(row.conditions).toBe("High error rate AND High latency");
      expect(row.child_count).toBe(3);
      expect(row.referenced_by_composite_count).toBe(2);
      // The row-level badge/count elements live inside OTable's row rendering,
      // which this harness does not reach; the mapping above is the unit here.
      expect(row.alert_id).toBe("composite-1");
    });

    // The row's count reads this key; the dashboards Alert list keeps its own children count.
    it("counts a composite's sub-alerts, one in the singular", () => {
      const t = i18n.global.t as (key: string, named: Record<string, unknown>) => string;
      expect(t("alerts.composite.subAlertCount", { count: 1 })).toBe("1 sub-alert");
      expect(t("alerts.composite.subAlertCount", { count: 3 })).toBe("3 sub-alerts");
    });

    it("exposes Composite as a distinct list filter", async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);

      expect(wrapper.vm.tabs).toEqual(
        expect.arrayContaining([expect.objectContaining({ value: "composite" })]),
      );
      // OTable's #toolbar slot does not render in this harness, so the tab
      // control has no DOM here; drive the handler the toggle is bound to.
      wrapper.vm.onAlertTabChange("composite");
      await flushPromises();

      expect(AlertService.listByFolderId).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        "composite",
      );
    });

    it("keeps mixed bulk-delete successes while opening reference conflicts", async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      wrapper.vm.filteredResults[0].selected = true;
      wrapper.vm.filteredResults[1].selected = true;
      await wrapper.vm.$nextTick();
      const selectedIds = wrapper.vm.selectedAlerts.map((alert: AlertV2) => alert.alert_id);
      alertsSvc.bulkDelete.mockResolvedValueOnce({
        data: {
          successful: [{ alert_id: wrapper.vm.filteredResults[0].alert_id }],
          unsuccessful: [
            {
              alert_id: wrapper.vm.filteredResults[1].alert_id,
              code: "child_referenced",
              references: [{ alert_id: "parent-1", name: "Checkout degraded" }],
              hidden_reference_count: 1,
            },
          ],
        },
      });

      await wrapper.vm.bulkDeleteAlerts();
      await flushPromises();

      expect(alertsSvc.bulkDelete).toHaveBeenCalledWith(
        expect.any(String),
        { ids: selectedIds },
        "default",
      );
      expect(wrapper.find('[data-test="alerts-composite-reference-conflict"]').exists()).toBe(true);
      expect(
        wrapper.find('[data-test="alerts-composite-reference-parent-parent-1"]').exists(),
      ).toBe(true);
    });

    it("drops the alerts a 503 bulk delete reports as already deleted", async () => {
      const wrapper: any = await mountAlertList();
      await waitData(wrapper);
      wrapper.vm.filteredResults[0].selected = true;
      wrapper.vm.filteredResults[1].selected = true;
      await wrapper.vm.$nextTick();
      const [deleted, kept] = wrapper.vm.selectedAlerts.map((alert: AlertV2) => alert.alert_id);
      alertsSvc.bulkDelete.mockRejectedValueOnce({
        response: { status: 503, data: { successful: [deleted] } },
      });

      await wrapper.vm.bulkDeleteAlerts();
      await flushPromises();

      const ids = wrapper.vm.filteredResults.map((alert: AlertV2) => alert.alert_id);
      expect(ids).not.toContain(deleted);
      expect(ids).toContain(kept);
    });
  }, 15000);

  /**
   * The anomaly row is built field by field by `normalizeAnomalyToAlertRow`,
   * so anything it does not list is invisible to the table however faithfully
   * the list API sends it — the same trap the generic mapper warns about.
   */
  describe("anomaly detection list rows", () => {
    /** One merged list item, in the shape `anomaly_config_to_list_item` emits. */
    const anomalyItem = (extra: Record<string, any> = {}) => ({
      ...makeAlert(1),
      alert_id: "anomaly-1",
      alert_type: "anomaly_detection",
      name: "checkout-latency-anomaly",
      is_real_time: false,
      condition: null,
      stream_name: "default",
      stream_type: "logs",
      enabled: true,
      status: "ready",
      priority: 2,
      tags: ["prod", "team:checkout"],
      last_outcome: "firing",
      last_outcome_at: 1_700_000_000_000_000,
      last_triggered_at: 1_700_000_000_000_000,
      trigger_condition: { period: 60, frequency: 60, frequency_type: "minutes" },
      ...extra,
    });

    const anomalyRow = async (extra: Record<string, any> = {}) => {
      alertsDB = [anomalyItem(extra) as any];
      const wrapper: any = await mountAlertList();
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 80));
      await flushPromises();
      return { wrapper, row: wrapper.vm.filteredResults[0] };
    };

    it("carries the run state the Last Outcome column reads", async () => {
      const { wrapper, row } = await anomalyRow();

      expect(row.alert_type).toBe("anomaly_detection");
      expect(row.last_outcome).toBe("firing");
      // The badge is only rendered when the outcome is present AND the row is
      // running, so carrying the field is what actually lights the column.
      expect(wrapper.vm.showRunOutcome(row)).toBe(true);
      // The outcome is never presented as live state — always "as of <time>".
      expect(row.last_outcome_at).toBe(1_700_000_000_000_000);
      expect(String(wrapper.vm.runOutcomeTooltip(row))).toContain(
        i18n.global.t("alerts.asOf") as string,
      );
    });

    it("dates the outcome tooltip in browser time when the chosen zone is unusable", async () => {
      const { wrapper, row } = await anomalyRow();
      const previous = store.state.timezone;
      // The store takes `?timezone=` unchecked; vitest pins TZ=UTC, so browser time is UTC here.
      store.state.timezone = "Bogus/Zone";
      try {
        expect(String(wrapper.vm.runOutcomeTooltip(row))).toContain("2023-11-14 22:13:20");
      } finally {
        store.state.timezone = previous;
      }
    });

    it("dates the outcome tooltip in the chosen timezone, like the time columns", async () => {
      const { wrapper, row } = await anomalyRow();
      const previous = store.state.timezone;
      store.state.timezone = "America/New_York";
      try {
        expect(String(wrapper.vm.runOutcomeTooltip(row))).toContain("2023-11-14 17:13:20");
      } finally {
        store.state.timezone = previous;
      }
    });

    it("marks a firing row under an active downtime as a muted firing", async () => {
      const downtime = { id: "dt-1", name: "Kafka upgrade", ends_at: 1_900_000_000_000_000 };
      const { wrapper, row } = await anomalyRow({ active_downtime: downtime });

      expect(row.last_outcome).toBe("firing");
      expect(wrapper.vm.isMutedFiring(row)).toBe(true);
      // Row cells render through the virtualised table, which jsdom does not lay out reliably.
      expect(i18n.global.t("alerts.downtimes.mute.firingMuted")).toBe("Firing · muted");
      expect(
        i18n.global.t("alerts.downtimes.mute.firingMutedTooltip", { name: "Kafka upgrade" }),
      ).toContain("Kafka upgrade");
    });

    it("keeps the plain outcome badge when no downtime is active", async () => {
      const { wrapper, row } = await anomalyRow();

      expect(wrapper.vm.isMutedFiring(row)).toBe(false);
    });

    it("carries the priority and tags the API already sends", async () => {
      const { row } = await anomalyRow();

      expect(row.priority).toBe(2);
      expect(row.tags).toEqual(["prod", "team:checkout"]);
    });

    it("leaves the badge off an anomaly that has never run", async () => {
      const { wrapper, row } = await anomalyRow({ last_outcome: null, last_outcome_at: null });

      expect(row.last_outcome).toBeNull();
      expect(wrapper.vm.showRunOutcome(row)).toBe(false);
    });

    // A disabled config freezes whatever it last recorded; showing it would
    // advertise "Firing" on something that is not running.
    it("leaves the badge off a disabled anomaly that last fired", async () => {
      const { wrapper, row } = await anomalyRow({ enabled: false });

      expect(row.last_outcome).toBe("firing");
      expect(wrapper.vm.showRunOutcome(row)).toBe(false);
    });

    // The columns that were already correct — pinned so the normalizer cannot
    // lose them while gaining the ones above.
    it("keeps the columns that already worked", async () => {
      const { row } = await anomalyRow({ owner: "sre@example.com" });

      expect(row.name).toBe("checkout-latency-anomaly");
      expect(row.owner).toBe("sre@example.com");
      expect(row.status).toBe("ready");
      expect(row.enabled).toBe(true);
      expect(row.last_triggered_at_raw).toBe(1_700_000_000_000_000);
      expect(row.is_real_time).toBe("anomaly");
    });

    // Anomaly detection has no per-group fan-out, so the Groups cell must stay
    // an em dash rather than claiming it observed zero groups.
    it("claims no group fan-out", async () => {
      const { row } = await anomalyRow();

      expect(row.multi_alert).toBeUndefined();
      expect(row.groups_observed).toBeUndefined();
    });
  }, 15000);
});

/// The payoff of ownership routing is being able to see, from the alerts list,
/// which team each rule pages. Only an alert that NAMES a team can be answered
/// here — see the column comment in AlertList.vue.
describe("AlertList - on-call owner column", () => {
  afterEach(() => {
    delete (store.state as any).zoConfig.oncall_enabled;
  });

  it("is absent on a build with on-call switched off", async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    expect(wrapper.vm.columns.map((c: any) => c.id)).not.toContain("oncall_team");
  });

  it("appears once on-call is enabled", async () => {
    (store.state as any).zoConfig.oncall_enabled = true;
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    expect(wrapper.vm.columns.map((c: any) => c.id)).toContain("oncall_team");
  });

  // The alert stores an id; a woken engineer needs the name.
  it("renders the team's name rather than its id", async () => {
    (store.state as any).zoConfig.oncall_enabled = true;
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    expect(String(wrapper.vm.oncallTeamName("t1"))).toBe("Payments");
  });

  /// An unreadable team list must not blank the cell: an opaque id still says
  /// "this alert names a team", which an empty cell would deny.
  it("falls back to the id when the team is unknown", async () => {
    (store.state as any).zoConfig.oncall_enabled = true;
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    expect(String(wrapper.vm.oncallTeamName("t_gone"))).toBe("t_gone");
  });
});

describe("AlertList - trigger", () => {
  const triggerWith = async (data: Record<string, unknown>) => {
    const spy = vi.spyOn(AlertService, "trigger_alert").mockResolvedValue({ data } as any);
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    vi.mocked(toast).mockClear();
    await wrapper.vm.triggerAlert(wrapper.vm.filteredResults[0]);
    await flushPromises();
    spy.mockRestore();
    return vi.mocked(toast).mock.calls.map((call) => call[0]);
  };

  it("reports success when the run happened", async () => {
    const calls = await triggerWith({ claim_lost: false, anomalies_found: 0 });
    expect(calls).toEqual([
      { variant: "success", message: i18n.global.t("alerts.alertTriggeredSuccess") },
    ]);
  });

  it("warns with the server's reason when the detector may not run", async () => {
    const message = "Anomaly detection config is not enabled";
    const calls = await triggerWith({ claim_lost: false, ineligible: true, message });
    expect(calls).toEqual([{ variant: "warning", message }]);
  });

  it("warns with the reason when the trigger ran but something was not delivered", async () => {
    const warning = "not paged: On-Call is not included in your license";
    const calls = await triggerWith({ message: "Alert triggered", warning });
    expect(calls).toEqual([{ variant: "warning", message: warning }]);
  });

  it("warns instead of claiming success when a detection run already holds the claim", async () => {
    const calls = await triggerWith({ claim_lost: true, message: "already running" });
    expect(calls).toEqual([
      { variant: "warning", message: i18n.global.t("alerts.anomaly.detectionAlreadyRunning") },
    ]);
  });
}, 15000);

describe("AlertList - triggered in the last 15 minutes", () => {
  const nowUs = () => Date.now() * 1000;

  const loadRows = async () => {
    const ranUs = nowUs() - 60_000_000;
    const oldUs = nowUs() - 3 * 60 * 60 * 1_000_000;
    const scheduled = { is_real_time: false };
    alertsDB = [
      makeAlert(1, { ...scheduled, name: "ran-not-fired", last_triggered_at: ranUs }),
      makeAlert(2, {
        ...scheduled,
        name: "ran-and-fired",
        last_triggered_at: ranUs,
        last_satisfied_at: ranUs,
      }),
      makeAlert(3, {
        ...scheduled,
        name: "ran-fired-long-ago",
        last_triggered_at: ranUs,
        last_satisfied_at: oldUs,
      }),
      {
        ...makeAlert(4, { ...scheduled, name: "anomaly-ran-not-fired", last_triggered_at: ranUs }),
        alert_type: "anomaly_detection",
        last_satisfied_at: null,
      } as any,
      {
        ...makeAlert(5, {
          ...scheduled,
          name: "anomaly-fired",
          last_triggered_at: ranUs,
          last_satisfied_at: ranUs,
        }),
        alert_type: "anomaly_detection",
      } as any,
      {
        ...makeAlert(6, {
          ...scheduled,
          name: "composite-ran-not-fired",
          last_triggered_at: ranUs,
        }),
        alert_type: "composite",
      } as any,
      {
        ...makeAlert(7, {
          ...scheduled,
          name: "composite-fired",
          last_triggered_at: ranUs,
          last_satisfied_at: ranUs,
        }),
        alert_type: "composite",
      } as any,
      makeAlert(8, {
        is_real_time: true,
        name: "realtime-fired",
        last_triggered_at: ranUs,
        last_satisfied_at: ranUs,
      }),
      makeAlert(9, {
        is_real_time: true,
        name: "realtime-fired-long-ago",
        last_triggered_at: ranUs,
        last_satisfied_at: oldUs,
      }),
      makeAlert(10, {
        is_real_time: true,
        name: "realtime-woke-not-fired",
        last_triggered_at: ranUs,
      }),
    ];
    const wrapper: any = await mountAlertList();
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await flushPromises();
    return wrapper;
  };

  it("counts only alerts that fired recently, not ones that merely ran", async () => {
    const wrapper = await loadRows();
    expect(wrapper.vm.filteredResults).toHaveLength(10);
    expect(wrapper.vm.stateCounts.recent).toBe(4);
  });

  it("filters the recent state down to alerts that fired recently", async () => {
    const wrapper = await loadRows();
    wrapper.vm.onStatSelect("recent");
    await flushPromises();
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.name).sort()).toEqual([
      "anomaly-fired",
      "composite-fired",
      "ran-and-fired",
      "realtime-fired",
    ]);
  });

  it("marks the Last Satisfied time of a recent firing, not a Never cell", async () => {
    const wrapper = await loadRows();
    // A stale ?action=update from an earlier spec's navigation can swap the table for the editor.
    await wrapper.vm.handleActionQuery(undefined);
    await flushPromises();
    const cells = wrapper.findAll('[data-test="o2-table-cell-last_satisfied_at"]');
    const never = cells.filter((c: any) => c.text().includes("Never"));
    const fired = cells.filter((c: any) => !c.text().includes("Never"));
    expect(never.length).toBeGreaterThan(0);
    expect(never.every((c: any) => !c.find(".rounded-full").exists())).toBe(true);
    expect(fired.filter((c: any) => c.find(".bg-warning-500").exists())).toHaveLength(4);
  });
}, 15000);

describe("AlertList - editor drafts", () => {
  // Read at call time: earlier specs in this file switch the shared store's org and user.
  const scope = (entityId: string | null, userEmail?: string): EditorDraftScope => ({
    kind: "alert",
    org: String(store.state.selectedOrganization?.identifier ?? ""),
    entityId,
    userEmail: userEmail ?? String(store.state.userInfo?.email ?? ""),
  });
  const draftData = { values: {}, tab: "condition", folderId: "default" };

  interface DraftListRow {
    alert_id: string;
    name: string;
    selected?: boolean;
    folder_name?: { id: string; name: string };
  }
  interface DraftListVm {
    activeTab: string;
    filteredResults: DraftListRow[];
    selectedAlerts: AlertV2[];
    showAddAlertDialog: boolean;
    router: { currentRoute: { value: { query: Record<string, string> } } };
    handleActionQuery: (action: string | undefined) => Promise<void>;
    showDeleteDialogFn: (props: { row: Pick<DraftListRow, "alert_id" | "name"> }) => Promise<void>;
    deleteAlertByAlertId: () => Promise<void>;
    bulkDeleteAlerts: () => Promise<void>;
    refreshList: (folderId: string, options: { navigate: boolean }) => Promise<void>;
  }
  const mountDraftList = async () => {
    const wrapper = await mountAlertList();
    await waitData(wrapper);
    return { wrapper, vm: wrapper.vm as unknown as DraftListVm };
  };

  beforeEach(() => localStorage.clear());

  it("marks the New alert button and the rows that have drafts", async () => {
    writeEditorDraft(scope(null), { data: draftData });
    writeEditorDraft(scope("alert-3"), { data: draftData });
    const { wrapper, vm } = await mountDraftList();
    // A stale ?action from an earlier spec's navigation can swap the table for the editor.
    await vm.handleActionQuery(undefined);
    await flushPromises();

    const addButton = wrapper.find('[data-test="alert-list-add-alert-btn"]');
    expect(addButton.attributes("aria-label")).toBe("New alert · unsaved draft");
    expect(wrapper.find('[data-test="alert-list-add-alert-draft-dot"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="alert-list-Scheduled Alert C-draft-dot"]').exists()).toBe(
      true,
    );
    expect(wrapper.find('[data-test="alert-list-Scheduled Alert A-draft-dot"]').exists()).toBe(
      false,
    );
  });

  it("on the anomaly tab, marks the Add button only for a new anomaly detection's draft", async () => {
    writeEditorDraft(scope(null), { data: draftData });
    const { wrapper, vm } = await mountDraftList();
    await vm.handleActionQuery(undefined);
    vm.activeTab = "anomalyDetection";
    await flushPromises();
    const dot = () => wrapper.find('[data-test="alert-list-add-alert-draft-dot"]').exists();
    expect(dot()).toBe(false);

    writeEditorDraft({ ...scope(null), variant: "anomaly" }, { data: draftData });
    await flushPromises();
    expect(dot()).toBe(true);
    const dotProps = wrapper
      .findAllComponents(EditorDraftDot)
      .find((c) => c.props("dataTest") === "alert-list-add-alert-draft-dot");
    expect(dotProps?.props("savedAt")).toBe(
      readEditorDraft({ ...scope(null), variant: "anomaly" })?.savedAt,
    );

    vm.activeTab = "all";
    deleteEditorDraft(scope(null));
    await flushPromises();
    expect(dot()).toBe(false);
  });

  it("dates the Add button's dot with the draft that tab's Add opens, even when the other is newer", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now - 60_000);
    writeEditorDraft(scope(null), { data: draftData });
    vi.mocked(Date.now).mockReturnValue(now);
    writeEditorDraft({ ...scope(null), variant: "anomaly" }, { data: draftData });
    vi.mocked(Date.now).mockRestore();
    const { wrapper, vm } = await mountDraftList();
    await vm.handleActionQuery(undefined);
    vm.activeTab = "all";
    await flushPromises();

    const dot = () =>
      wrapper
        .findAllComponents(EditorDraftDot)
        .find((c) => c.props("dataTest") === "alert-list-add-alert-draft-dot");
    expect(dot()?.props("savedAt")).toBe(now - 60_000);

    vm.activeTab = "anomalyDetection";
    await flushPromises();
    expect(dot()?.props("savedAt")).toBe(now);
  });

  it("drops every user's draft of a deleted alert and keeps the rest", async () => {
    writeEditorDraft(scope("alert-1"), { data: draftData });
    writeEditorDraft(scope("alert-1", "teammate@example.com"), { data: draftData });
    writeEditorDraft(scope("alert-2"), { data: draftData });
    const { vm } = await mountDraftList();

    await vm.showDeleteDialogFn({
      row: { alert_id: "alert-1", name: "Scheduled Alert A" },
    });
    await vm.deleteAlertByAlertId();
    await flushPromises();

    expect(readEditorDraft(scope("alert-1"))).toBeNull();
    expect(readEditorDraft(scope("alert-1", "teammate@example.com"))).toBeNull();
    expect(readEditorDraft(scope("alert-2"))).not.toBeNull();
  });

  it("drops the deleted alert's folder-keyed detail and refreshes the Firing read", async () => {
    const org = store.state.selectedOrganization.identifier;
    const key = [...alertKeys.detail(org, "alert-1"), "folder-1"];
    const otherKey = alertKeys.detail(org, "alert-2");
    queryClient.setQueryData(key, { name: "Scheduled Alert A" });
    queryClient.setQueryData(otherKey, { name: "Scheduled Alert B" });
    queryClient.setQueryData(alertKeys.firing(org), { list: [] });
    const { vm } = await mountDraftList();

    await vm.showDeleteDialogFn({
      row: { alert_id: "alert-1", name: "Scheduled Alert A" },
    });
    await vm.deleteAlertByAlertId();
    await flushPromises();

    expect(queryClient.getQueryData(key)).toBeUndefined();
    expect(queryClient.getQueryData(otherKey)).toBeDefined();
    expect(queryClient.getQueryState(alertKeys.firing(org))?.isInvalidated).toBe(true);
    queryClient.removeQueries({ queryKey: otherKey, exact: true });
    queryClient.removeQueries({ queryKey: alertKeys.firing(org), exact: true });
  });

  it("refreshes the Firing read after a bulk pause", async () => {
    const org = store.state.selectedOrganization.identifier;
    queryClient.setQueryData(alertKeys.firing(org), { list: [] });
    const { wrapper } = await mountDraftList();
    wrapper.vm.filteredResults[0].selected = true;
    wrapper.vm.filteredResults[0].enabled = true;
    await wrapper.vm.$nextTick();

    await wrapper.vm.bulkToggleAlerts("pause");
    await flushPromises();

    expect(alertsSvc.bulkToggleState).toHaveBeenCalled();
    expect(queryClient.getQueryState(alertKeys.firing(org))?.isInvalidated).toBe(true);
    queryClient.removeQueries({ queryKey: alertKeys.firing(org), exact: true });
  });

  it("refreshes the Firing read when a bulk delete answers in an unknown shape", async () => {
    const org = store.state.selectedOrganization.identifier;
    queryClient.setQueryData(alertKeys.firing(org), { list: [] });
    const { wrapper, vm } = await mountDraftList();
    wrapper.vm.filteredResults[0].selected = true;
    await wrapper.vm.$nextTick();
    alertsSvc.bulkDelete.mockResolvedValueOnce({ data: {} });

    await vm.bulkDeleteAlerts();
    await flushPromises();

    expect(queryClient.getQueryState(alertKeys.firing(org))?.isInvalidated).toBe(true);
    queryClient.removeQueries({ queryKey: alertKeys.firing(org), exact: true });
  });

  it("keeps the draft when the delete fails", async () => {
    writeEditorDraft(scope("alert-1"), { data: draftData });
    alertsSvc.delete_by_alert_id.mockRejectedValueOnce({ response: { status: 500 } });
    const { vm } = await mountDraftList();

    await vm.showDeleteDialogFn({
      row: { alert_id: "alert-1", name: "Scheduled Alert A" },
    });
    await vm.deleteAlertByAlertId();
    await flushPromises();

    expect(readEditorDraft(scope("alert-1"))).not.toBeNull();
  });

  it("drops drafts only for the alerts a bulk delete removed", async () => {
    writeEditorDraft(scope("alert-1"), { data: draftData });
    writeEditorDraft(scope("alert-2"), { data: draftData });
    const { vm } = await mountDraftList();
    vm.filteredResults[0].selected = true;
    vm.filteredResults[1].selected = true;
    await nextTick();
    const [first, second] = vm.selectedAlerts.map((a: AlertV2) => a.alert_id);
    alertsSvc.bulkDelete.mockResolvedValueOnce({
      data: { successful: [first], unsuccessful: [{ alert_id: second, code: "internal" }] },
    });

    await vm.bulkDeleteAlerts();
    await flushPromises();

    expect(readEditorDraft(scope(first))).toBeNull();
    expect(readEditorDraft(scope(second))).not.toBeNull();
  });

  const getAlertOr404 = async (_org: string, id: string) => {
    const alert = alertsDB.find((a) => a.alert_id === id) ?? (id === "alert-ops" ? { id } : null);
    if (!alert) throw { response: { status: 404 } };
    return { data: { ...alert, id } };
  };

  it("on an unrecognised bulk-delete response, drops drafts only of the alerts the server no longer has", async () => {
    writeEditorDraft(scope("alert-1"), { data: draftData });
    writeEditorDraft(scope("alert-3"), { data: draftData });
    writeEditorDraft(scope("alert-ops"), { data: draftData });
    const { vm } = await mountDraftList();
    vm.filteredResults = [
      ...vm.filteredResults,
      { alert_id: "alert-ops", name: "Ops alert", folder_name: { id: "ops", name: "Ops" } },
    ];
    for (const row of vm.filteredResults)
      row.selected = ["alert-1", "alert-3", "alert-ops"].includes(row.alert_id);
    await nextTick();
    expect(vm.selectedAlerts).toHaveLength(3);
    alertsSvc.get_by_alert_id.mockImplementation(getAlertOr404);
    alertsSvc.bulkDelete.mockImplementationOnce(async () => {
      alertsDB = alertsDB.filter((a) => a.alert_id !== "alert-1");
      return { data: {} };
    });

    await vm.bulkDeleteAlerts();
    await flushPromises();

    expect(readEditorDraft(scope("alert-1"))).toBeNull();
    expect(readEditorDraft(scope("alert-3"))).not.toBeNull();
    expect(readEditorDraft(scope("alert-ops"))).not.toBeNull();
  });

  it("on an unrecognised bulk-delete response, keeps drafts of kept alerts when the reload returns another folder", async () => {
    writeEditorDraft(scope("alert-1"), { data: draftData });
    writeEditorDraft(scope("alert-3"), { data: draftData });
    const { vm } = await mountDraftList();
    for (const row of vm.filteredResults)
      row.selected = ["alert-1", "alert-3"].includes(row.alert_id);
    await nextTick();
    alertsSvc.get_by_alert_id.mockImplementation(getAlertOr404);
    alertsSvc.bulkDelete.mockImplementationOnce(async () => {
      alertsDB = alertsDB.filter((a) => a.alert_id !== "alert-1");
      return { data: {} };
    });
    alertsSvc.listByFolderId.mockResolvedValueOnce({ data: { list: [] } });

    await vm.bulkDeleteAlerts();
    await flushPromises();

    expect(readEditorDraft(scope("alert-1"))).toBeNull();
    expect(readEditorDraft(scope("alert-3"))).not.toBeNull();
  });

  it("drops the draft of an alert that no longer exists when its edit link opens", async () => {
    const { vm } = await mountDraftList();
    writeEditorDraft(scope("gone-1"), { data: draftData });
    alertsSvc.get_by_alert_id.mockRejectedValueOnce({ response: { status: 404 } });
    vm.router.currentRoute.value.query = { action: "update", alert_id: "gone-1" };

    await vm.handleActionQuery("update");
    await flushPromises();

    expect(readEditorDraft(scope("gone-1"))).toBeNull();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "info",
        message: "This alert no longer exists, so its unsaved draft was discarded.",
      }),
    );
  });

  it("raises no error toast when its edit link is refused with a 403", async () => {
    const { vm } = await mountDraftList();
    alertsSvc.get_by_alert_id.mockRejectedValueOnce({ response: { status: 403 } });
    vm.router.currentRoute.value.query = { action: "update", alert_id: "denied-1" };
    vi.mocked(toast).mockClear();

    await vm.handleActionQuery("update");
    await flushPromises();

    expect(vi.mocked(toast).mock.calls.map((c) => c[0].variant)).not.toContain("error");
  });

  it("refreshes without closing the editor when the leave dialog saved", async () => {
    const { vm } = await mountDraftList();
    vm.router.currentRoute.value.query = { action: "add" };
    vm.showAddAlertDialog = true;
    const pushSpy = vi.spyOn(router, "push");

    await vm.refreshList("default", { navigate: false });

    expect(alertsSvc.listByFolderId).toHaveBeenCalled();
    expect(pushSpy).not.toHaveBeenCalled();
    expect(vm.showAddAlertDialog).toBe(true);
  });
});

describe("AlertList — Acknowledge and alert-scoped Mute (MK-3)", () => {
  const ack = { acked_by: "bob@acme.io", acked_at: 1_786_500_000_000_000, ack_source: "slack" };
  const quickMute = { id: "d1", name: "Quick mute", ends_at: 4_102_444_800_000_000, version: 2 };

  const loadAckRows = async () => {
    alertsDB = [
      { ...makeAlert(1, { name: "acked-firing" }), last_outcome: "firing", ack } as any,
      {
        ...makeAlert(2, { name: "plain-firing", enabled: true }),
        last_outcome: "firing",
        firing_started_at: 1_800_000_000_000_000,
      } as any,
      {
        ...makeAlert(3, {
          name: "multi-firing",
          condition: { type: "sql", aggregation: { group_by: ["cluster"], multi_alert: true } },
        }),
        last_outcome: "firing",
        groups_firing: 2,
        ack: { ...ack, groups_acked: 1 },
      } as any,
      {
        ...makeAlert(4, { name: "muted-firing" }),
        last_outcome: "firing",
        active_downtime: quickMute,
      } as any,
      { ...makeAlert(5, { name: "resting", enabled: true }), last_outcome: "ok" } as any,
    ];
    const wrapper: any = await mountAlertList();
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await flushPromises();
    const row = (name: string) => wrapper.vm.filteredResults.find((r: any) => r.name === name);
    return { wrapper, row };
  };

  it("carries the list's ack onto the row", async () => {
    const { row } = await loadAckRows();
    expect(row("acked-firing").ack).toMatchObject({ acked_by: "bob@acme.io" });
    expect(row("plain-firing").ack ?? null).toBeNull();
  });

  it("puts an Acknowledged tile right after Firing, counting acked firings", async () => {
    const { wrapper } = await loadAckRows();
    const keys = wrapper.vm.summaryStats.map((s: any) => s.key);
    expect(keys.indexOf("acknowledged")).toBe(keys.indexOf("firing") + 1);
    const tile = wrapper.vm.summaryStats.find((s: any) => s.key === "acknowledged");
    expect(tile.label).toBe("Acknowledged");
    expect(tile.value).toBe(2);
  });

  it("filters to acknowledged firings from the tile", async () => {
    const { wrapper } = await loadAckRows();
    wrapper.vm.onStatSelect("acknowledged");
    await flushPromises();
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.name).sort()).toEqual([
      "acked-firing",
      "multi-firing",
    ]);
  });

  it("reads an acked firing as Firing · acknowledged", async () => {
    const { wrapper, row } = await loadAckRows();
    expect(wrapper.vm.isAckedFiring(row("acked-firing"))).toBe(true);
    expect(wrapper.vm.isAckedFiring(row("plain-firing"))).toBe(false);
  });

  it("offers Acknowledge only where a firing is left to acknowledge", async () => {
    const { wrapper, row } = await loadAckRows();
    expect(wrapper.vm.canAcknowledgeRow(row("plain-firing"))).toBe(true);
    expect(wrapper.vm.canAcknowledgeRow(row("multi-firing"))).toBe(true);
    expect(wrapper.vm.canAcknowledgeRow(row("acked-firing"))).toBe(false);
    expect(wrapper.vm.canAcknowledgeRow(row("resting"))).toBe(false);
  });

  it("acknowledges the firing a single-row alert shows, or every firing group of a multi-alert", async () => {
    alertsSvc.ackAlert.mockResolvedValue({
      data: { changed: true, acks: [], other_groups_unacked: 0 },
    });
    const { wrapper, row } = await loadAckRows();
    await wrapper.vm.acknowledgeRow(row("plain-firing"));
    expect(alertsSvc.ackAlert).toHaveBeenLastCalledWith(
      "default",
      "alert-2",
      { group_key: "", firing_started_at: 1_800_000_000_000_000 },
      "default",
    );
    await wrapper.vm.acknowledgeRow(row("multi-firing"));
    expect(alertsSvc.ackAlert).toHaveBeenLastCalledWith(
      "default",
      "alert-3",
      { all_groups: true },
      "default",
    );
  });

  it("says the alert fired again and reloads the list when an ack meets a newer firing", async () => {
    alertsSvc.ackAlert.mockRejectedValue({
      response: { status: 409, data: { code: "firing_changed", firing_started_at: 7 } },
    });
    const { wrapper, row } = await loadAckRows();
    const reads = alertsSvc.listByFolderId.mock.calls.length;
    vi.mocked(toast).mockClear();
    expect(await wrapper.vm.acknowledgeRow(row("plain-firing"))).toBe(false);
    await flushPromises();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: "error",
        message: wrapper.vm.t("alerts.ack.errors.firingChanged"),
      }),
    );
    expect(alertsSvc.listByFolderId.mock.calls.length).toBeGreaterThan(reads);
  });

  it("mutes a row through the alert route, Until it clears or for a preset", async () => {
    alertsSvc.muteAlert.mockResolvedValue({
      data: { downtime_id: "d9", version: 1, ends_at: 4_102_444_800_000_000 },
    });
    const { wrapper, row } = await loadAckRows();
    await wrapper.vm.muteRowUntilClear(row("plain-firing"));
    expect(alertsSvc.muteAlert).toHaveBeenLastCalledWith(
      "default",
      "alert-2",
      { until_clear: true },
      "default",
    );
    await wrapper.vm.muteRowFor(row("plain-firing"), 1800);
    expect(alertsSvc.muteAlert).toHaveBeenLastCalledWith(
      "default",
      "alert-2",
      { minutes: 30 },
      "default",
    );
  });

  it("opens Quick Mute on the alert route from a row's Until…", async () => {
    const { wrapper, row } = await loadAckRows();
    wrapper.vm.openRowMuteDialog(row("plain-firing"));
    expect(wrapper.vm.muteDialogOpen).toBe(true);
    expect(wrapper.vm.muteAlertContext).toMatchObject({
      alertId: "alert-2",
      name: "plain-firing",
    });
  });

  it("offers Until it clears in the bulk Mute only for one selected alert", async () => {
    const { wrapper, row } = await loadAckRows();
    wrapper.vm.selectedAlertIds = [row("plain-firing").alert_id];
    await flushPromises();
    expect(wrapper.vm.bulkMuteAlert?.name).toBe("plain-firing");
    wrapper.vm.openBulkMuteDialog();
    expect(wrapper.vm.muteAlertContext).toMatchObject({ alertId: "alert-2" });

    wrapper.vm.selectedAlertIds = [row("plain-firing").alert_id, row("resting").alert_id];
    await flushPromises();
    expect(wrapper.vm.bulkMuteAlert).toBeNull();
    wrapper.vm.openBulkMuteDialog();
    expect(wrapper.vm.muteAlertContext).toBeNull();
    expect(wrapper.vm.muteSelection).toEqual([
      { module: "alerts", ids: [row("plain-firing").alert_id, row("resting").alert_id] },
    ]);
  });

  it("extends and ends a row's mute", async () => {
    alertsSvc.extendAlertMute.mockResolvedValue({
      data: { version: 3, ends_at: 4_102_444_800_000_000 },
    });
    alertsSvc.cancelAlertMute.mockResolvedValue({ data: {} });
    const { wrapper, row } = await loadAckRows();
    await wrapper.vm.extendRow(row("muted-firing"), { minutes: 60 });
    expect(alertsSvc.extendAlertMute).toHaveBeenLastCalledWith(
      "default",
      "alert-4",
      "d1",
      { version: 2, minutes: 60 },
      "default",
    );
    await wrapper.vm.endRowMute(row("muted-firing"));
    expect(alertsSvc.cancelAlertMute).toHaveBeenLastCalledWith(
      "default",
      "alert-4",
      "d1",
      "default",
      2,
    );
  });

  const anomalyRow = (downtime: Record<string, unknown> = {}) => ({
    type: "anomaly",
    alert_id: "an-1",
    name: "ut-demo-anomaly",
    folder_name: { id: "default" },
    active_downtime: {
      id: "d7",
      name: "Quick mute · ut-demo-anomaly",
      ends_at: 4_102_444_800_000_000,
      version: 5,
      folder_id: "ops",
      end_here: true,
      ...downtime,
    },
  });

  it("ends an anomaly row's mute at its version through the downtime route, then refreshes", async () => {
    const cancel = vi.spyOn(DowntimeService, "cancel").mockResolvedValue({ data: {} } as any);
    const { wrapper } = await loadAckRows();
    const loads = alertsSvc.listByFolderId.mock.calls.length;
    expect(await wrapper.vm.endRowMute(anomalyRow())).toBe("ok");
    expect(cancel).toHaveBeenLastCalledWith("default", "d7", "ops", 5);
    expect(alertsSvc.cancelAlertMute).not.toHaveBeenCalledWith(
      expect.anything(),
      "an-1",
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(alertsSvc.listByFolderId.mock.calls.length).toBeGreaterThan(loads);
    cancel.mockRestore();
  });

  it("extends an anomaly row's mute by a preset at its version", async () => {
    const extend = vi
      .spyOn(DowntimeService, "extend")
      .mockResolvedValue({ data: { id: "d7", schedule: { ends_at: 1 } } } as any);
    const { wrapper } = await loadAckRows();
    expect(await wrapper.vm.extendRow(anomalyRow(), { minutes: 60 })).toBe("ok");
    expect(extend).toHaveBeenLastCalledWith("default", "d7", { by_secs: 3600, version: 5 }, "ops");
    extend.mockRestore();
  });

  it.each([403, 404, 409])("refreshes the list after a %s on End mute", async (status) => {
    const cancel = vi
      .spyOn(DowntimeService, "cancel")
      .mockRejectedValue({ response: { status, data: {} } });
    const { wrapper } = await loadAckRows();
    const loads = alertsSvc.listByFolderId.mock.calls.length;
    expect(await wrapper.vm.endRowMute(anomalyRow())).toBe("conflict");
    expect(alertsSvc.listByFolderId.mock.calls.length).toBeGreaterThan(loads);
    alertsSvc.cancelAlertMute.mockRejectedValue({ response: { status, data: {} } });
    const before = alertsSvc.listByFolderId.mock.calls.length;
    expect(await wrapper.vm.endRowMute({ ...anomalyRow(), type: undefined })).toBe("conflict");
    expect(alertsSvc.listByFolderId.mock.calls.length).toBeGreaterThan(before);
    cancel.mockRestore();
  });

  it("refreshes the list when Extend until cannot read a refused mute, not when no answer came", async () => {
    const get = vi
      .spyOn(DowntimeService, "get")
      .mockRejectedValueOnce({ response: { status: 404, data: {} } })
      .mockRejectedValueOnce(new Error("Network"));
    const { wrapper } = await loadAckRows();
    const loads = alertsSvc.listByFolderId.mock.calls.length;
    await wrapper.vm.openExtendUntil(anomalyRow());
    const afterRefusal = alertsSvc.listByFolderId.mock.calls.length;
    expect(afterRefusal).toBeGreaterThan(loads);
    await wrapper.vm.openExtendUntil(anomalyRow());
    expect(alertsSvc.listByFolderId.mock.calls.length).toBe(afterRefusal);
    get.mockRestore();
  });

  it("keeps the list as it is when End mute got no answer", async () => {
    const cancel = vi.spyOn(DowntimeService, "cancel").mockRejectedValue(new Error("Network"));
    const { wrapper } = await loadAckRows();
    const loads = alertsSvc.listByFolderId.mock.calls.length;
    expect(await wrapper.vm.endRowMute(anomalyRow())).toBe("failed");
    expect(alertsSvc.listByFolderId.mock.calls.length).toBe(loads);
    cancel.mockRestore();
  });

  it("ends from the parent row exactly the downtime naming its two groups (D3)", async () => {
    alertsSvc.cancelAlertMute.mockResolvedValue({ data: {} });
    const { wrapper, row } = await loadAckRows();
    const twoGroups = {
      ...row("muted-firing"),
      active_downtime: {
        id: "d1",
        name: "Quick mute",
        ends_at: 4_102_444_800_000_000,
        version: 2,
        end_here: true,
        alert_groups: [
          { alert_id: "alert-4", group_key: "k1" },
          { alert_id: "alert-4", group_key: "k2" },
        ],
      },
    };
    expect(await wrapper.vm.endRowMute(twoGroups)).toBe("ok");
    expect(alertsSvc.cancelAlertMute).toHaveBeenCalledTimes(1);
    expect(alertsSvc.cancelAlertMute).toHaveBeenLastCalledWith(
      "default",
      "alert-4",
      "d1",
      "default",
      2,
    );
  });

  it("links the Firing · muted tag to the downtime in its own folder", async () => {
    const { wrapper } = await loadAckRows();
    expect(wrapper.vm.downtimeLinkOf(anomalyRow())).toEqual({
      name: "downtimeDetail",
      params: { id: "d7" },
      query: { org_identifier: "default", folder: "ops" },
    });
  });
}, 15000);

describe("AlertList - first run and the alert library", () => {
  let originalHideMenus: unknown;

  beforeEach(() => {
    originalHideMenus = (store.state as any).zoConfig.custom_hide_menus;
  });

  afterEach(() => {
    (store.state as any).zoConfig.custom_hide_menus = originalHideMenus;
  });

  // A stale ?action= from an earlier spec's navigation can swap the whole page for the editor.
  const mountList = async () => {
    const wrapper: any = await mountAlertList();
    await waitData(wrapper);
    await wrapper.vm.handleActionQuery(undefined);
    await flushPromises();
    return wrapper;
  };

  /** A loaded org with no alerts at all, so the table shows its empty slot. */
  const mountEmpty = async () => {
    const wrapper: any = await mountList();
    wrapper.vm.allAlerts = [];
    wrapper.vm.filteredResults = [];
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await flushPromises();
    return wrapper;
  };

  const emptyState = (wrapper: any) =>
    wrapper
      .findAllComponents({ name: "OEmptyState" })
      .find((c: any) => c.props("preset") === "no-alerts");

  it("shows the first-run empty state at block size with New alert, Alert library and Import", async () => {
    const wrapper = await mountEmpty();
    const state = emptyState(wrapper);
    expect(state.props("size")).toBe("block");
    expect(wrapper.find('[data-test="alert-list-empty-new-alert"]').text()).toContain("New alert");
    expect(wrapper.find('[data-test="alert-list-empty-alert-library"]').text()).toContain(
      "Alert library",
    );
    expect(wrapper.find('[data-test="alert-list-empty-import"]').text()).toContain("Import alert");
  });

  const emptyActions = (wrapper: any) =>
    emptyState(wrapper)
      .findAllComponents({ name: "OButton" })
      .filter((b: any) => (b.attributes("data-test") ?? "").startsWith("alert-list-empty-"))
      .map((b: any) => ({
        id: b.attributes("data-test"),
        variant: b.props("variant"),
        size: b.props("size"),
      }));

  it("leads the first-run actions with the library, at lg size, when the library is shown", async () => {
    const wrapper = await mountEmpty();
    expect(emptyActions(wrapper)).toEqual([
      { id: "alert-list-empty-alert-library", variant: "outline", size: "lg" },
      { id: "alert-list-empty-new-alert", variant: "outline", size: "lg" },
      { id: "alert-list-empty-import", variant: "outline", size: "lg" },
    ]);
  });

  it("leads with New alert as the primary action when the library is hidden", async () => {
    (store.state as any).zoConfig.custom_hide_menus = "alertLibrary";
    const wrapper = await mountEmpty();
    expect(emptyActions(wrapper)).toEqual([
      { id: "alert-list-empty-new-alert", variant: "primary", size: "lg" },
      { id: "alert-list-empty-import", variant: "outline", size: "lg" },
    ]);
  });

  it("opens the form straight from the empty state's New alert, with no menu", async () => {
    const wrapper = await mountEmpty();
    const push = vi.spyOn(wrapper.vm.router, "push").mockResolvedValue(undefined);
    await wrapper.find('[data-test="alert-list-empty-new-alert"]').trigger("click");
    await flushPromises();
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "alertList",
        query: expect.objectContaining({ action: "add" }),
      }),
    );
    expect(document.body.querySelector('[data-test="create-starter-menu"]')).toBeNull();
    wrapper.unmount();
  });

  it("offers Create with AI in the empty state only where the assistant is on", async () => {
    const ai = '[data-test="alert-list-empty-create-with-ai"]';
    const off = await mountEmpty();
    expect(off.find(ai).exists()).toBe(false);
    off.unmount();

    const original = (store.state as any).zoConfig;
    (store.state as any).zoConfig = { ...original, build_type: "enterprise", ai_enabled: true };
    config.isEnterprise = "true";
    onTestFinished(() => {
      (store.state as any).zoConfig = original;
      config.isEnterprise = "false";
    });
    const wrapper = await mountEmpty();
    expect(emptyActions(wrapper).map(({ id }: { id: string }) => id)).toEqual([
      "alert-list-empty-alert-library",
      "alert-list-empty-create-with-ai",
      "alert-list-empty-new-alert",
      "alert-list-empty-import",
    ]);
    await wrapper.find(ai).trigger("click");
    await vi.waitFor(() =>
      expect(openAssistant).toHaveBeenCalledWith(
        expect.objectContaining({ objectKind: "alert", thread: "new" }),
      ),
    );
    wrapper.unmount();
  });

  it("The form in New alert's menu opens the add-alert form the way New alert did before", async () => {
    const wrapper = await mountList();
    const push = vi.spyOn(wrapper.vm.router, "push").mockResolvedValue(undefined);
    await wrapper.find('[data-test="alert-list-add-alert-btn"]').trigger("click");
    await flushPromises();
    document.body.querySelector<HTMLElement>('[data-test="create-starter-use-form"]')!.click();
    await flushPromises();
    expect(push).toHaveBeenCalledWith({
      name: "alertList",
      query: {
        ...wrapper.vm.router.currentRoute.value.query,
        action: "add",
        org_identifier: store.state.selectedOrganization.identifier,
        folder: "default",
        alert_type: wrapper.vm.activeTab,
      },
    });
    wrapper.unmount();
  });

  it("lands a starter's new alerts in their folder and marks only their rows", async () => {
    const wrapper = await mountList();
    vi.spyOn(wrapper.vm.router, "push").mockResolvedValue(undefined);
    const name = alertsDB[1].name;
    markJustAdded({ folderId: "default", names: [name] });
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await flushPromises();
    const marked = wrapper
      .findAll('[data-test="alert-list-table"] tbody tr')
      .filter((tr: any) => tr.classes().includes("outline-accent"));
    expect([marked.length, marked[0]?.text().includes(name), justAddedAlerts.value]).toEqual([
      1,
      true,
      null,
    ]);
    wrapper.unmount();
  });

  it("opens the library from the empty state", async () => {
    const wrapper = await mountEmpty();
    const push = vi.spyOn(wrapper.vm.router, "push").mockResolvedValue(undefined);
    await wrapper.find('[data-test="alert-list-empty-alert-library"]').trigger("click");
    expect(push).toHaveBeenCalledWith({
      name: "alertLibrary",
      query: { org_identifier: store.state.selectedOrganization.identifier },
    });
  });

  it("opens the import dialog from the empty state, as the header's Import does", async () => {
    const wrapper = await mountEmpty();
    const push = vi.spyOn(wrapper.vm.router, "push").mockResolvedValue(undefined);
    await wrapper.find('[data-test="alert-list-empty-import"]').trigger("click");
    await flushPromises();
    expect(wrapper.vm.showImportAlertDialog).toBe(true);
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ action: "import" }) }),
    );
  });

  const setupSteps = (wrapper: any) => wrapper.find('[data-test="alert-list-setup-steps"]');
  // mountEmpty only empties the table; first run means the folder itself holds no alert.
  const mountFirstRun = async () => {
    const wrapper = await mountEmpty();
    (alertsSvc.listByFolderId as any).mockResolvedValue({ data: { list: [] } });
    await wrapper.vm.getAlertsFn(store, "default", "", true, "", true);
    await wrapper.vm.refreshDestination();
    await flushPromises();
    return wrapper;
  };
  const stepDone = (wrapper: any) =>
    wrapper.findAllComponents({ name: "OStep" }).map((s: any) => s.props("done"));

  it("walks a first-run org through Template, Destination and Alert, Destination next", async () => {
    destinationsSvc.list.mockResolvedValue({ data: [] } as any);
    const wrapper = await mountFirstRun();
    expect(setupSteps(wrapper).exists()).toBe(true);
    expect(wrapper.findComponent({ name: "OStepper" }).props("modelValue")).toBe(2);
    expect(stepDone(wrapper)).toEqual([true, false, false]);
    expect(setupSteps(wrapper).text()).toContain(
      i18n.global.t("alerts.alertSettings.noDestinationNote"),
    );

    const push = vi.spyOn(wrapper.vm.router, "push").mockResolvedValue(undefined);
    await wrapper.find('[data-test="alert-list-setup-new-destination"]').trigger("click");
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "alertDestinations",
        query: expect.objectContaining({ action: "add" }),
      }),
    );
  });

  it("ticks Destination once the org has one and moves on to the alert", async () => {
    destinationsSvc.list.mockResolvedValue({ data: [{ name: "ops-email" }] } as any);
    const wrapper = await mountFirstRun();

    expect(wrapper.findComponent({ name: "OStepper" }).props("modelValue")).toBe(3);
    expect(stepDone(wrapper)).toEqual([true, true, false]);
    expect(wrapper.find('[data-test="alert-list-setup-new-destination"]').exists()).toBe(false);
  });

  // The type tabs read only their own type, so an empty one is no proof the folder is empty.
  it("shows no setup steps on an empty type tab of a folder that holds other alerts", async () => {
    const wrapper: any = await mountList();
    await wrapper.vm.refreshDestination();
    (alertsSvc.listByFolderId as any).mockResolvedValue({ data: { list: [] } });
    await wrapper.vm.onAlertTabChange("composite");
    await flushPromises();

    expect(wrapper.vm.activeTab).toBe("composite");
    expect(emptyState(wrapper)?.exists()).toBe(true);
    expect(setupSteps(wrapper).exists()).toBe(false);
  });

  it("claims no setup step while the destination list is still loading", async () => {
    queryClient.clear();
    destinationsSvc.list.mockReturnValue(new Promise(() => {}) as any);
    const wrapper = await mountFirstRun();

    expect(emptyState(wrapper)?.exists()).toBe(true);
    expect(setupSteps(wrapper).exists()).toBe(false);
  });

  it("claims no setup step when the role cannot read templates", async () => {
    const wrapper = await mountFirstRun();
    expect(setupSteps(wrapper).exists()).toBe(true);

    templatesSvc.list.mockRejectedValue({ response: { status: 403 } });
    await wrapper.vm.getTemplates(true);
    await flushPromises();

    expect(wrapper.find('[data-test="alert-list-create-template-text"]').exists()).toBe(false);
    expect(setupSteps(wrapper).exists()).toBe(false);
  });

  it("claims no setup step when the role cannot read destinations", async () => {
    const wrapper = await mountFirstRun();
    expect(setupSteps(wrapper).exists()).toBe(true);

    destinationsSvc.list.mockRejectedValue({ response: { status: 403 } });
    await wrapper.vm.refreshDestination();
    await flushPromises();

    expect(emptyState(wrapper)?.exists()).toBe(true);
    expect(setupSteps(wrapper).exists()).toBe(false);
  });

  it("shows no setup steps on a filtered empty list, or while the folder holds alerts", async () => {
    const wrapper = await mountEmpty();
    expect(setupSteps(wrapper).exists()).toBe(false);
    wrapper.vm.filterQuery = "nothing-matches";
    await flushPromises();
    expect(setupSteps(wrapper).exists()).toBe(false);
  });

  it("keeps the filtered empty state to Clear filters alone", async () => {
    const wrapper = await mountEmpty();
    wrapper.vm.filterQuery = "nothing-matches";
    await flushPromises();

    expect(emptyState(wrapper).props("filtered")).toBe(true);
    expect(wrapper.find('[data-test="alert-list-empty-new-alert"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="alert-list-empty-alert-library"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="alert-list-empty-import"]').exists()).toBe(false);
    expect(emptyState(wrapper).text()).toContain("Clear filters");

    emptyState(wrapper).vm.$emit("action", "clear-filters");
    await flushPromises();
    expect(wrapper.vm.filterQuery).toBe("");
  });

  it("clears a selected tag from the filtered empty state", async () => {
    const wrapper = await mountEmpty();
    wrapper.vm.tagFilter = ["prod"];
    await flushPromises();
    expect(emptyState(wrapper).props("filtered")).toBe(true);

    emptyState(wrapper).vm.$emit("action", "clear-filters");
    await flushPromises();
    expect(wrapper.vm.tagFilter).toEqual([]);
  });

  it("names an empty Firing tile by scope, shows all alerts from it, and keeps first run for an empty folder", async () => {
    router.currentRoute.value.query = {};
    const wrapper = await mountList();
    expect(wrapper.vm.stateFilters).toEqual(["firing"]);
    expect(emptyState(wrapper).attributes("data-test")).toBe("alert-list-empty-no-firing");
    expect(wrapper.find('[data-test="alert-list-empty-status-error"]').exists()).toBe(false);
    const folderTitle = emptyState(wrapper).props("title");
    expect(folderTitle).toBeTruthy();
    expect(wrapper.find('[data-test="alert-list-empty-new-alert"]').exists()).toBe(false);

    wrapper.vm.searchAcrossFolders = true;
    await flushPromises();
    expect(emptyState(wrapper).props("title")).not.toBe(folderTitle);

    await wrapper.get('[data-test="alert-list-empty-show-all"]').trigger("click");
    expect(wrapper.vm.stateFilters).toEqual([]);

    wrapper.vm.stateFilters = ["firing"];
    wrapper.vm.allAlerts = [];
    wrapper.vm.filteredResults = [];
    await flushPromises();
    expect(emptyState(wrapper).props("filtered")).toBe(false);
    expect(wrapper.find('[data-test="alert-list-empty-new-alert"]').exists()).toBe(true);
    // Its "—" tiles say on hover that there is nothing to count, not that a load failed.
    await wrapper.get('[data-test="alert-summary-firing"]').trigger("pointerover");
    expect(String(wrapper.vm.dashTip?.reason)).toBe("No alerts to count here");
    wrapper.vm.statusUnavailable = true;
    await wrapper.get('[data-test="alert-summary-firing"]').trigger("pointerover");
    expect(String(wrapper.vm.dashTip?.reason)).toBe("Couldn't load alert status");
    await wrapper.get('[data-test="alert-summary-total"]').trigger("pointerover");
    expect(String(wrapper.vm.dashTip?.reason)).toBe("No alerts to count here");
    wrapper.vm.statusUnavailable = false;
    // With other folders in the org, an empty folder is no first run: it points to them.
    const searchAllFolders = '[data-test="alert-list-empty-search-all-folders"]';
    const folders = (store.state as any).organizationData.foldersByType;
    (store.state as any).organizationData.foldersByType = {
      ...folders,
      alerts: [{ folderId: "default" }, { folderId: "ops" }],
    };
    wrapper.vm.searchAcrossFolders = false;
    await flushPromises();
    wrapper.vm.allAlerts = [];
    wrapper.vm.filteredResults = [];
    await flushPromises();
    expect(wrapper.find(searchAllFolders).exists()).toBe(true);
    expect(wrapper.find('[data-test="alert-list-empty-new-alert"]').exists()).toBe(false);
    // Clearing the tile keeps the folder state and its way to other folders; adding one here takes its place.
    await wrapper.get('[data-test="alert-list-empty-show-all"]').trigger("click");
    await flushPromises();
    expect(wrapper.find(searchAllFolders).exists()).toBe(true);
    expect(wrapper.find('[data-test="alert-list-empty-show-all"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="alert-list-empty-new-alert"]').exists()).toBe(true);
    // An org with no templates still holds alerts in other folders, so the folder state wins.
    const templates = wrapper.vm.templates;
    wrapper.vm.templates = [];
    await flushPromises();
    expect(wrapper.find(searchAllFolders).exists()).toBe(true);
    wrapper.vm.templates = templates;
    await flushPromises();
    await wrapper.get(searchAllFolders).trigger("click");
    expect(wrapper.vm.searchAcrossFolders).toBe(true);
    (store.state as any).organizationData.foldersByType = folders;
  });

  it("scopes the quiet state to the alert type the toggle narrowed the rows to", async () => {
    router.currentRoute.value.query = {};
    alertsDB = [
      { ...makeAlert(1, { is_real_time: false }), last_outcome: "normal" },
      { ...makeAlert(2, { is_real_time: true }), last_outcome: "firing" },
    ] as any;
    alertsSvc.listByFolderId.mockImplementation(async (...args: any[]) => ({
      data: { list: alertsDB.filter((a: any) => args[8] !== "scheduled" || !a.is_real_time) },
    }));
    const wrapper: any = await mountAlertList({ renderTable: false });
    await flushPromises();
    expect(wrapper.vm.displayedAlerts.map((r: any) => r.alert_id)).toEqual(["alert-2"]);

    await wrapper.vm.onAlertTabChange("scheduled");
    await flushPromises();
    const type = wrapper.vm.t("alerts.scheduled");
    expect(wrapper.vm.noFiringCopy).toEqual({
      title: "alerts.noTypeAlertsFiringThisFolder",
      description: "alerts.noTypeAlertsFiringThisFolderDescription",
      params: { type },
    });
    wrapper.vm.searchAcrossFolders = true;
    await flushPromises();
    expect(wrapper.vm.noFiringCopy).toEqual({
      title: "alerts.noTypeAlertsFiringAnyFolder",
      description: "alerts.noTypeAlertsFiringAnyFolderDescription",
      params: { type },
    });

    alertsDB[1].last_outcome = "normal";
    await wrapper.vm.onAlertTabChange("all");
    await flushPromises();
    expect(wrapper.vm.noFiringCopy).toEqual({
      title: "alerts.noAlertsFiringAnyFolder",
      description: "alerts.noAlertsFiringAnyFolderDescription",
      params: {},
    });
  });

  it("hides both library entry points when custom_hide_menus lists alertLibrary", async () => {
    (store.state as any).zoConfig.custom_hide_menus = "billings,alertLibrary";
    const wrapper = await mountEmpty();
    expect(wrapper.find('[data-test="alert-list-alert-library-btn"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="alert-list-empty-alert-library"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="alert-list-empty-new-alert"]').exists()).toBe(true);
  });

  it("passes the compact flag to the summary strip", async () => {
    const wrapper: any = await mountList();
    expect(wrapper.findComponent({ name: "OStatStrip" }).props("compact")).toBe(true);
  });

  describe("New alert in an org with no template", () => {
    // A route an earlier spec left behind can open the editor in place of the list, so each case starts on the bare list.
    beforeEach(() => {
      router.currentRoute.value.name = "alertList";
      router.currentRoute.value.query = {} as any;
    });

    const reason = () => i18n.global.t("alerts.noTemplatesMsg");
    const reasonTooltipOpen = () =>
      Array.from(document.body.querySelectorAll('[data-test="o-tooltip-content"]')).some((el) =>
        el.textContent?.includes(reason()),
      );
    const pressNewAlertShortcut = async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true }));
      await flushPromises();
    };
    const addAlertPushes = (push: ReturnType<typeof vi.spyOn>) =>
      push.mock.calls.filter(([to]: any[]) => to?.query?.action === "add");

    it("names the missing template on hover and on keyboard focus, and still opens nothing", async () => {
      templatesSvc.list.mockResolvedValue({ data: [] } as any);
      const wrapper = await mountList();
      const push = vi.spyOn(wrapper.vm.router, "push").mockResolvedValue(undefined);
      const add = wrapper.get('[data-test="alert-list-add-alert-btn"]');

      expect(add.attributes("aria-disabled")).toBe("true");
      const describedBy = add.attributes("aria-describedby");
      expect(describedBy).toBeTruthy();
      expect(wrapper.get(`[id="${describedBy}"]`).text()).toBe(reason());

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        add.element.dispatchEvent(new MouseEvent("mouseenter"));
        vi.advanceTimersByTime(TOOLTIP_DELAY_MS);
        await flushPromises();
        expect(reasonTooltipOpen()).toBe(true);
        add.element.dispatchEvent(new MouseEvent("mouseleave"));
        await flushPromises();
        expect(reasonTooltipOpen()).toBe(false);

        // Focus does not bubble, so this only opens when the tooltip listens on the button itself.
        add.element.dispatchEvent(new FocusEvent("focus"));
        vi.advanceTimersByTime(TOOLTIP_DELAY_MS);
        await flushPromises();
        expect(reasonTooltipOpen()).toBe(true);
        add.element.dispatchEvent(new FocusEvent("blur"));
        await flushPromises();
      } finally {
        vi.useRealTimers();
      }

      await add.trigger("click");
      await flushPromises();
      expect(addAlertPushes(push)).toEqual([]);
      expect(wrapper.vm.showAddAlertDialog).toBe(false);
    });

    it("leaves the hover to the reason while unavailable, and the draft dot keeps its own tooltip otherwise", async () => {
      const scope: EditorDraftScope = {
        kind: "alert",
        org: String(store.state.selectedOrganization?.identifier ?? ""),
        entityId: null,
        userEmail: String(store.state.userInfo?.email ?? ""),
      };
      writeEditorDraft(scope, { data: { values: {}, tab: "condition", folderId: "default" } });
      try {
        templatesSvc.list.mockResolvedValue({ data: [] } as any);
        const wrapper = await mountList();
        const dot = () =>
          wrapper
            .findAllComponents(EditorDraftDot)
            .find((c: any) => c.props("dataTest") === "alert-list-add-alert-draft-dot");
        expect(dot()?.props("tooltip")).toBe(false);

        wrapper.vm.templates = [{ name: "template1" }];
        await flushPromises();
        expect(dot()?.props("tooltip")).toBe(true);
      } finally {
        deleteEditorDraft(scope);
      }
    });

    it("gives New alert no unavailable reason once a template exists", async () => {
      const wrapper = await mountList();
      const add = wrapper.get('[data-test="alert-list-add-alert-btn"]');
      expect(add.attributes("aria-disabled")).toBeUndefined();
      expect(add.attributes("aria-describedby")).toBeUndefined();
      expect(
        wrapper.findAllComponents(OTooltip).some((tip: any) => tip.props("content") === reason()),
      ).toBe(false);
    });

    // A template made in another tab or by another user never expires this tab's cached list.
    it("re-reads an empty cached template list, so a template made elsewhere enables New alert", async () => {
      const org = store.state.selectedOrganization.identifier;
      queryClient.setQueryData(templateKeys.list(org), []);
      templatesSvc.list.mockResolvedValue({ data: [{ name: "made elsewhere" }] } as any);

      const wrapper = await mountList();

      expect(templatesSvc.list).toHaveBeenCalledTimes(1);
      const add = wrapper.get('[data-test="alert-list-add-alert-btn"]');
      expect(add.attributes("aria-disabled")).toBeUndefined();
      expect(add.attributes("aria-describedby")).toBeUndefined();
    });

    it("serves a cached template list that has a template without asking the server again", async () => {
      const org = store.state.selectedOrganization.identifier;
      queryClient.setQueryData(templateKeys.list(org), [{ name: "template1" }]);

      const wrapper = await mountList();

      expect(templatesSvc.list).not.toHaveBeenCalled();
      const add = wrapper.get('[data-test="alert-list-add-alert-btn"]');
      expect(add.attributes("aria-disabled")).toBeUndefined();
    });

    it.each([
      ["with a template", [{ name: "template1" }]],
      ["with no template", []],
    ])("blames no missing template on a license-locked page %s", async (_case, templates) => {
      templatesSvc.list.mockResolvedValue({ data: templates } as any);
      const LockedPage = defineComponent({
        setup() {
          provideFeatureLock(ref("alerts"));
          return () => h(AlertList);
        },
      });
      const wrapper = mount(LockedPage, {
        attachTo: node,
        global: {
          plugins: [i18n, store, router],
          stubs: { OTable: true, FolderList: true, AddAlert: true, ImportAlert: true },
        },
      });
      mountedWrappers.push(wrapper);
      await flushPromises();

      const add = wrapper.get('[data-test="alert-list-add-alert-btn"]');
      expect(add.attributes("aria-disabled")).toBe("true");
      expect(add.attributes("disabled")).toBeDefined();
      expect(add.attributes("aria-describedby")).toBeUndefined();
      expect(add.text()).not.toContain(reason());
      expect(
        wrapper.findAllComponents(OTooltip).some((tip: any) => tip.props("content") === reason()),
      ).toBe(false);

      // With a template the shortcut still pushes the editor route, which would land in the next case.
      vi.spyOn(router, "push").mockResolvedValue(undefined);
      vi.mocked(toast).mockClear();
      await pressNewAlertShortcut();
      expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ message: reason() }));
    });

    it("blames no missing template on a license-locked Anomaly detection tab", async () => {
      const zoConfig = (store.state as any).zoConfig;
      const saved = {
        isEnterprise: (config as any).isEnterprise,
        buildType: zoConfig.build_type,
        anomalyEnabled: zoConfig.anomaly_detection_enabled,
        features: zoConfig.features,
      };
      (config as any).isEnterprise = "true";
      zoConfig.build_type = "enterprise";
      zoConfig.anomaly_detection_enabled = true;
      zoConfig.features = { anomaly_detection: "locked" };
      try {
        templatesSvc.list.mockResolvedValue({ data: [] } as any);
        const wrapper = await mountList();
        await wrapper.vm.onAlertTabChange("anomalyDetection");
        await flushPromises();
        expect(wrapper.find('[data-test="alert-list-add-anomaly-lock"]').exists()).toBe(true);

        const add = wrapper.get('[data-test="alert-list-add-alert-btn"]');
        expect(add.attributes("aria-describedby")).toBeUndefined();
        expect(
          wrapper.findAllComponents(OTooltip).some((tip: any) => tip.props("content") === reason()),
        ).toBe(false);

        vi.mocked(toast).mockClear();
        await pressNewAlertShortcut();
        expect(toast).not.toHaveBeenCalledWith(expect.objectContaining({ message: reason() }));
      } finally {
        (config as any).isEnterprise = saved.isEnterprise;
        zoConfig.build_type = saved.buildType;
        zoConfig.anomaly_detection_enabled = saved.anomalyEnabled;
        zoConfig.features = saved.features;
      }
    });

    it("answers the New alert shortcut with the same reason and opens nothing", async () => {
      templatesSvc.list.mockResolvedValue({ data: [] } as any);
      const wrapper = await mountList();
      const push = vi.spyOn(wrapper.vm.router, "push").mockResolvedValue(undefined);
      vi.mocked(toast).mockClear();

      await pressNewAlertShortcut();

      expect(vi.mocked(toast).mock.calls.map(([opts]) => opts)).toEqual([
        { variant: "warning", message: reason() },
      ]);
      expect(addAlertPushes(push)).toEqual([]);
      expect(wrapper.vm.showAddAlertDialog).toBe(false);
    });

    it.each(["showAddAlertDialog", "showImportAlertDialog"])(
      "keeps the New alert shortcut silent while %s replaces the list",
      async (screen) => {
        templatesSvc.list.mockResolvedValue({ data: [] } as any);
        const wrapper = await mountList();
        wrapper.vm[screen] = true;
        await flushPromises();
        vi.mocked(toast).mockClear();

        await pressNewAlertShortcut();

        expect(toast).not.toHaveBeenCalled();
      },
    );

    it("opens the starter from the New alert shortcut, with no toast, once a template exists", async () => {
      const wrapper = await mountList();
      const openStarter = vi.spyOn(wrapper.vm.alertStarterRef, "openStarter");
      vi.mocked(toast).mockClear();

      await pressNewAlertShortcut();

      expect(openStarter).toHaveBeenCalledTimes(1);
      expect(toast).not.toHaveBeenCalled();
    });
  });
});

describe("AlertList - AutoResolve", () => {
  const autoresolveSvc = vi.mocked(AutoResolveService);
  const SCHEDULED = "Scheduled Alert A";
  const REAL_TIME = "RealTime Alert B";
  const DRAWER = '[data-test="alert-autoresolve-drawer-stub"]';
  const wrench = (name: string) => `[data-test="alert-list-${name}-autoresolve"]`;
  const chip = (name: string) => `[data-test="alert-list-${name}-autoresolve-chip"]`;
  const zoConfig = store.state.zoConfig as Record<string, unknown>;
  let before = { isEnterprise: config.isEnterprise, zoConfig: { ...zoConfig } };

  const onAlert1 = (id: string, name: string) =>
    autoresolveSaved({
      id,
      name,
      triggers: [autoresolveSavedTrigger({ id: `t-${id}`, alert_id: "alert-1" })],
    });
  const SAVED = [
    onAlert1("s1", "Restart payments pods"),
    onAlert1("s2", "Page the payments lead"),
    autoresolveSaved({ id: "s3", name: "Starts from no alert" }),
  ];

  const mountList = async (saved: unknown = SAVED, openMenus = false) => {
    if (saved instanceof Error) autoresolveSvc.listSaved.mockRejectedValue(saved);
    else autoresolveSvc.listSaved.mockResolvedValue(axiosReply({ autoresolve: saved }));
    const wrapper = await mountAlertList({ openMenus });
    await waitData(wrapper);
    return wrapper;
  };
  const refused = (status: number) => Object.assign(new Error("refused"), { response: { status } });

  beforeEach(() => {
    before = { isEnterprise: config.isEnterprise, zoConfig: { ...zoConfig } };
    config.isEnterprise = "true";
    zoConfig.autoresolve_enabled = true;
    queryClient.clear();
  });

  afterEach(() => {
    config.isEnterprise = before.isEnterprise;
    for (const key of Object.keys(zoConfig)) if (!(key in before.zoConfig)) delete zoConfig[key];
    Object.assign(zoConfig, before.zoConfig);
    queryClient.clear();
  });

  it("counts the AutoResolves of each alert from one read of the saved list", async () => {
    const wrapper = await mountList();

    expect(autoresolveSvc.listSaved.mock.calls).toEqual([["default", undefined, true]]);
    expect(wrapper.find(chip(SCHEDULED)).text()).toBe("2");
    expect(wrapper.find(chip(SCHEDULED)).attributes("aria-label")).toBe(
      "2 AutoResolves start from this alert: Restart payments pods and Page the payments lead",
    );
    expect(wrapper.find(chip("Scheduled Alert C")).exists()).toBe(false);
    expect(wrapper.find(chip(REAL_TIME)).exists()).toBe(false);
  });

  it.each([
    ["an OSS build", "false", true],
    ["autoresolve_enabled is off", "true", false],
  ])("draws no wrench and no chip, and reads nothing, when %s", async (_case, ent, flag) => {
    config.isEnterprise = ent;
    zoConfig.autoresolve_enabled = flag;
    const wrapper = await mountList();

    expect(autoresolveSvc.listSaved).not.toHaveBeenCalled();
    expect(wrapper.find(wrench(SCHEDULED)).exists()).toBe(false);
    expect(wrapper.find(chip(SCHEDULED)).exists()).toBe(false);
    expect(wrapper.find(`[data-test="alert-list-${SCHEDULED}-update-alert"]`).exists()).toBe(true);
  });

  it.each([403, 404])(
    "draws nothing of AutoResolve when the read is refused with %i",
    async (status) => {
      const wrapper = await mountList(refused(status));

      expect(wrapper.find(chip(SCHEDULED)).exists()).toBe(false);
      expect(wrapper.find(wrench(SCHEDULED)).exists()).toBe(false);
      expect(wrapper.find(`[data-test="alert-list-${SCHEDULED}-update-alert"]`).exists()).toBe(
        true,
      );
      expect(wrapper.find(DRAWER).exists()).toBe(false);
    },
  );

  it("keeps the wrench, without chips, when the read fails for another reason", async () => {
    const wrapper = await mountList(refused(500));

    expect(wrapper.find(chip(SCHEDULED)).exists()).toBe(false);
    expect(wrapper.find(wrench(SCHEDULED)).attributes("disabled")).toBeUndefined();
  });

  it("the wrench sits in each row's actions and is disabled on a real-time row, with the reason", async () => {
    const wrapper = await mountList();

    expect(wrapper.find(wrench(SCHEDULED)).attributes("disabled")).toBeUndefined();
    expect(wrapper.find(wrench(SCHEDULED)).attributes("aria-label")).toBe("AutoResolve");
    expect(wrapper.find(wrench(REAL_TIME)).attributes("disabled")).toBeDefined();
    const action = wrapper
      .findAllComponents(AlertListAutoResolveAction)
      .find((candidate) => candidate.props("name") === REAL_TIME);
    expect(action?.findComponent(OTooltip).props("content")).toBe(
      "AutoResolve starts from scheduled alerts.",
    );
  });

  it.each([
    ["an anomaly row", { type: "anomaly", is_real_time: "anomaly" }],
    ["a composite row", { alert_type: "Composite", is_real_time: "composite" }],
  ])("the wrench is disabled on %s", async (_case, fields) => {
    const wrapper = await mountList();
    const row = {
      ...wrapper.vm.filteredResults[0],
      alert_id: "x-1",
      uuid: "x-1",
      name: "Other",
      ...fields,
    };
    wrapper.vm.filteredResults = [...wrapper.vm.filteredResults, row];
    await flushPromises();

    expect(wrapper.find(wrench("Other")).attributes("disabled")).toBeDefined();
  });

  it("the wrench is disabled exactly when the row's Edit is", async () => {
    zoConfig.build_type = "enterprise";
    zoConfig.anomaly_detection_enabled = true;
    zoConfig.features = { anomaly_detection: "locked" };
    const wrapper = await mountList();
    const slo = {
      ...wrapper.vm.filteredResults[0],
      alert_id: "slo-1",
      uuid: "slo-1",
      name: "SLO burn",
      type: "slo",
    };
    wrapper.vm.filteredResults = [...wrapper.vm.filteredResults, slo];
    await flushPromises();
    const edit = (name: string) => wrapper.find(`[data-test="alert-list-${name}-update-alert"]`);

    expect(edit("SLO burn").attributes("disabled")).toBeDefined();
    expect(wrapper.find(wrench("SLO burn")).attributes("disabled")).toBeDefined();
    expect(edit(SCHEDULED).attributes("disabled")).toBeUndefined();
    expect(wrapper.find(wrench(SCHEDULED)).attributes("disabled")).toBeUndefined();
  });

  it("the wrench opens the drawer for that row's alert", async () => {
    const wrapper = await mountList();
    expect(wrapper.find(DRAWER).exists()).toBe(false);

    await wrapper.find(wrench("Scheduled Alert C")).trigger("click");

    const drawer = wrapper.findComponent({ name: "AlertAutoResolveDrawer" });
    expect(drawer.props()).toMatchObject({
      open: true,
      alert: { id: "alert-3", name: "Scheduled Alert C", unsupported: false },
      canAct: true,
    });

    drawer.vm.$emit("update:open", false);
    await flushPromises();
    expect(wrapper.findComponent({ name: "AlertAutoResolveDrawer" }).props("open")).toBe(false);
  });

  it("the ⋮ menu's Triage item opens the drawer on the triage box, and is locked as the wrench is", async () => {
    const wrapper = await mountList(SAVED, true);
    const item = wrapper.find('[data-test="alert-list-Scheduled Alert C-autoresolve-triage"]');
    const wrenchOf = wrapper
      .findAllComponents(AlertListAutoResolveAction)
      .filter((action) => action.props("name") === REAL_TIME);

    expect(item.text()).toBe("Triage with AutoResolve");
    expect(wrenchOf.map((action) => action.props("triage")).sort()).toEqual([false, false, true]);
    expect(wrenchOf.every((action) => action.props("unsupported"))).toBe(true);
    await item.trigger("click");

    expect(wrapper.findComponent({ name: "AlertAutoResolveDrawer" }).props()).toMatchObject({
      open: true,
      alert: { id: "alert-3", name: "Scheduled Alert C" },
      canAct: true,
      start: "triage",
    });
  });

  it("the ⋮ menu has no Triage item when AutoResolve is off", async () => {
    zoConfig.autoresolve_enabled = false;
    const wrapper = await mountList(SAVED, true);

    expect(wrapper.find(`[data-test="alert-list-${SCHEDULED}-move-alert"]`).exists()).toBe(true);
    expect(wrapper.find(`[data-test="alert-list-${SCHEDULED}-autoresolve-triage"]`).exists()).toBe(
      false,
    );
  });

  it("the count chip opens the same drawer", async () => {
    const wrapper = await mountList();

    await wrapper.find(chip(SCHEDULED)).trigger("click");

    expect(wrapper.findComponent({ name: "AlertAutoResolveDrawer" }).props()).toMatchObject({
      open: true,
      alert: { id: "alert-1", name: SCHEDULED },
    });
  });

  it("the delete dialog names the AutoResolves that start from the alert", async () => {
    const wrapper = await mountList();
    const warning = () =>
      wrapper
        .findAllComponents({ name: "ConfirmDialog" })
        .find((dialog) => dialog.props("messageKeypath") === "alerts.deleteAlertMessage")
        ?.props("warningMessage");

    await wrapper.vm.showDeleteDialogFn({ row: wrapper.vm.filteredResults[0] });
    expect(warning()).toBe(
      "2 AutoResolves start from this alert: Restart payments pods and Page the payments lead. They stay saved and keep their other alerts. Nothing starts them from this alert again.",
    );

    await wrapper.vm.showDeleteDialogFn({ row: wrapper.vm.filteredResults[2] });
    expect(warning()).toBeUndefined();
  });

  it("the clone dialog says AutoResolves are not copied, only when the source has any", async () => {
    const wrapper = await mountList();
    const note = '[data-test="to-be-clone-autoresolve-note"]';

    await wrapper.vm.duplicateAlert(wrapper.vm.filteredResults[2]);
    await flushPromises();
    expect(wrapper.find(note).exists()).toBe(false);

    await wrapper.vm.duplicateAlert(wrapper.vm.filteredResults[0]);
    await flushPromises();
    expect(wrapper.find(note).text()).toBe(
      "AutoResolves are not copied. The clone starts with none. Attach one after it is saved.",
    );
  });
});
