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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import { reactive, type Component } from "vue";

vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_by_alert_id: vi.fn(),
      list_groups: vi.fn(),
      list_group_transitions: vi.fn(),
      getHistory: vi.fn(),
      getCompositeReferences: vi.fn(),
      getCompositeTimeline: vi.fn(),
    },
  });
});

vi.mock("@/services/downtimes");

vi.mock("@/components/commandPalette/useRecentlyViewed", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/components/commandPalette/useRecentlyViewed")>();
  return { ...actual, recordResourceVisit: vi.fn() };
});

vi.mock("@/services/anomaly_detection", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { get: vi.fn() } });
});

vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { listSaved: vi.fn() } });
});

// The view reads its identity from the route; a hermetic route beats standing
// up the whole app router with its guards.
const mockRouterPush = vi.fn();
// Mutable so a test can arrive from a non-default folder, the way the list
// navigates here.
const mockRouteQuery: Record<string, string> = reactive({});
const mockRouteParams = reactive({ alert_id: "alert-1" });
beforeEach(() => {
  mockRouteParams.alert_id = "alert-1";
});
vi.mock("vue-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vue-router")>();
  return {
    ...actual,
    useRoute: () => ({
      name: "alertDetail",
      path: "/alerts/detail/alert-1",
      params: mockRouteParams,
      query: mockRouteQuery,
      meta: {},
    }),
    useRouter: () => ({ push: mockRouterPush }),
  };
});

import AlertDetail from "@/views/alerts/AlertDetail.vue";
import DateTime from "@/components/DateTime.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import alertsService from "@/services/alerts";
import { recordResourceVisit } from "@/components/commandPalette/useRecentlyViewed";
import anomalyService from "@/services/anomaly_detection";
import autoresolveService from "@/services/autoresolve";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import downtimes from "@/services/downtimes";
import appConfig from "@/aws-exports";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { queryClient } from "@/composables/query/queryClient";
import { contextRegistry } from "@/composables/contextProviders/registry";
import type { AlertGroupTransition } from "@/ts/interfaces/alert";

// ---------------------------------------------------------------------------
// Factories
// ---------------------------------------------------------------------------

/** A plain scheduled alert — no aggregation, so no groups and no multi_alert. */
function makeSimpleAlert() {
  return {
    id: "alert-1",
    name: "cpu-high",
    stream_name: "default",
    query_condition: {},
  };
}

function makeMultiAlert() {
  return {
    id: "alert-1",
    name: "cpu-per-host",
    stream_name: "default",
    query_condition: {
      aggregation: { group_by: ["host"], multi_alert: true },
    },
  };
}

function makeCompositeAlert(overrides: Record<string, unknown> = {}) {
  return {
    id: "alert-1",
    alert_type: "composite",
    name: "Checkout degraded",
    enabled: true,
    scheduler_job_present: true,
    trigger_condition: { silence: 15 },
    composite_condition: {
      expression: "({id-a} && {id-b})",
      warning_counts_as_firing: true,
      stale_child_policy: "use_last_state",
    },
    evaluation: {
      result: true,
      level: "critical",
      evaluated_at: 1_786_500_015_000_000,
    },
    referenced_by_composite_count: 1,
    children: [
      {
        alert_id: "id-a",
        name: "High error rate",
        alert_type: "scheduled",
        folder_id: "default",
        enabled: true,
        accessible: true,
        level: "critical",
        last_outcome: "firing",
        level_at: 1_786_500_000_000_000,
        stale_deadline: 1_786_500_180_000_000,
        stale: false,
        truth: true,
      },
      {
        alert_id: "id-b",
        name: "High latency",
        alert_type: "scheduled",
        folder_id: "payments",
        enabled: false,
        accessible: true,
        level: null,
        level_at: null,
        stale_deadline: null,
        stale: true,
        truth: false,
      },
    ],
    ...overrides,
  };
}

/** An anomaly config, as the GET falls back to and stamps a discriminator on. */
function makeAnomalyAlert() {
  return {
    id: "alert-1",
    alert_type: "anomaly_detection",
    name: "login-error-spike",
    stream_name: "default",
    stream_type: "logs",
    histogram_interval: "5m",
  };
}

function makeRollupTransition(overrides: Partial<AlertGroupTransition> = {}): AlertGroupTransition {
  return {
    group_key: "",
    group_labels: "",
    from_level: "ok",
    to_level: "critical",
    from_outcome: "resolved",
    to_outcome: "firing",
    at: 1700000000000000,
    value: 1234.5,
    ...overrides,
  };
}

function makeGroupTransition(overrides: Partial<AlertGroupTransition> = {}): AlertGroupTransition {
  return makeRollupTransition({
    group_key: "host=web-1",
    group_labels: "host=web-1",
    value: 6789.1,
    ...overrides,
  });
}

/** One TriggerData record from GET /alerts/history — one evaluation. */
function makeEvaluation(overrides: Record<string, any> = {}) {
  return {
    timestamp: 1700000000000000,
    status: "firing",
    actual_value: 92.5,
    threshold_operator: ">=",
    threshold_value: 80,
    level: "critical",
    evaluation_took_in_secs: 0.412,
    query_took: 231,
    error: null,
    ...overrides,
  };
}

async function mountView({
  alert = makeSimpleAlert(),
  transitions = [] as AlertGroupTransition[],
  evaluations = [] as any[],
  groupsResponse = { list: [], capped: false, group_cap: 100 } as Record<string, any>,
  alertRequest = undefined as Promise<any> | undefined,
  stubs = {} as Record<string, boolean | Component>,
} = {}) {
  if (alertRequest) {
    vi.mocked(alertsService.get_by_alert_id).mockReturnValue(alertRequest);
  } else {
    vi.mocked(alertsService.get_by_alert_id).mockResolvedValue({
      data: alert,
    } as any);
  }
  vi.mocked(anomalyService.get).mockResolvedValue({ data: alert } as any);
  vi.mocked(alertsService.list_groups).mockResolvedValue({
    data: groupsResponse,
  } as any);
  vi.mocked(alertsService.list_group_transitions).mockResolvedValue({
    data: { list: transitions },
  } as any);
  vi.mocked(alertsService.getHistory).mockResolvedValue({
    data: { hits: evaluations, total: evaluations.length },
  } as any);
  vi.mocked(alertsService.getCompositeReferences).mockResolvedValue({
    data: {
      references: [{ alert_id: "parent-1", name: "Customer impact", folder_id: "default" }],
      hidden_reference_count: 0,
    },
  } as any);
  vi.mocked(alertsService.getCompositeTimeline).mockResolvedValue({
    data: {
      from: 0,
      to: 1,
      children: [],
      result: { alert_id: "alert-1", accessible: true, transitions: [] },
    },
  } as any);

  const wrapper = mount(AlertDetail, {
    global: {
      plugins: [i18n, store],
      stubs: {
        // The chart runs its own query pipeline on mount; the tabs under it
        // are what this spec is about.
        AlertGroupChart: true,
        AlertGroupsTable: true,
        AlertConfigSummary: true,
        AlertCalibrationHeadroomCard: true,
        AnomalyDetectionChart: true,
        AlertHeaderActions: true,
        ...stubs,
      },
    },
  });
  await flushPromises();
  // OTable holds its loading skeleton for a minimum of 50ms so it doesn't
  // flash on fast responses; the instantly-resolving mocks land inside that
  // hold, so wait it out before asserting on rows/empty states.
  await new Promise((resolve) => setTimeout(resolve, 75));
  await flushPromises();
  return wrapper;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("AlertDetail — history range", () => {
  let wrapper: VueWrapper | undefined;
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => wrapper?.unmount());

  const custom = { relative: null, start: 1000, end: 2000 };
  const view = (name: string) => `[data-test="alerts-alertdetail-history-view-${name}"]`;
  const rangeControl = () => wrapper!.findComponent({ name: "AlertHistoryRange" });
  const pick = async (range: object) => {
    rangeControl().vm.$emit("update:modelValue", range);
    await flushPromises();
  };

  it("keeps the range in the sticky block on History only", async () => {
    wrapper = await mountView();
    const sticky = () =>
      wrapper!.find('[data-test="alerts-alertdetail-tabs"]').element.parentElement!;
    const range = '[data-test="alerts-alertevaluationhistory-range"]';
    expect(sticky().className).toContain("sticky");
    expect(sticky().querySelector(range)).not.toBeNull();
    expect(sticky().querySelector('[data-test="alerts-alertdetail-history-view"]')).not.toBeNull();
    wrapper.findComponent({ name: "OTabs" }).vm.$emit("update:modelValue", "configuration");
    await flushPromises();
    expect(wrapper.find(range).exists()).toBe(false);
  });

  it("passes on a picked window but not the date picker's own replay", async () => {
    wrapper = await mountView();
    await pick(custom);
    const picker = rangeControl().findComponent(DateTime);
    picker.vm.$emit("on:date-change", { startTime: 1, endTime: 2, userChangedValue: false });
    await flushPromises();
    expect(rangeControl().props("modelValue")).toEqual(custom);
    const picked = { startTime: 3, endTime: 4, userChangedValue: true };
    picker.vm.$emit("on:date-change", { ...picked, relativeTimePeriod: null });
    await flushPromises();
    expect(rangeControl().props("modelValue")).toEqual({ relative: null, start: 3, end: 4 });
    picker.vm.$emit("on:date-change", { ...picked, relativeTimePeriod: "30m" });
    await flushPromises();
    const [, , , , start, end] = vi.mocked(alertsService.list_group_transitions).mock.lastCall!;
    expect(end! - start!).toBe(30 * 60 * 1_000_000);
  });

  it("refreshes only the view on screen, from the button beside the picker", async () => {
    wrapper = await mountView();
    const refresh = async () => {
      vi.mocked(alertsService.getHistory).mockClear();
      vi.mocked(alertsService.list_group_transitions).mockClear();
      await wrapper!.find('[data-test="alerts-alertevaluationhistory-refresh"]').trigger("click");
      await flushPromises();
    };
    await refresh();
    expect(alertsService.getHistory).toHaveBeenCalledTimes(1);
    expect(alertsService.list_group_transitions).not.toHaveBeenCalled();
    await wrapper.find(view("transitions")).trigger("click");
    await refresh();
    expect(alertsService.getHistory).not.toHaveBeenCalled();
    expect(alertsService.list_group_transitions).toHaveBeenCalledTimes(1);
  });

  it("gives the column selector the columns of the table on screen, and hides what it unticks", async () => {
    wrapper = await mountView();
    const toggle = () => wrapper!.findComponent({ name: "OTableColumnToggle" });
    const hideable = () =>
      toggle()
        .props("columns")
        .filter((column: { hideable?: boolean }) => column.hideable)
        .map((column: { id: string }) => column.id);
    expect(wrapper.findAllComponents({ name: "OTableColumnToggle" })).toHaveLength(1);
    expect(hideable()).toEqual(["retries", "evaluation_time", "query_time", "error"]);
    toggle().vm.$emit("update:columnVisibility", { retries: false });
    await flushPromises();
    const table = wrapper.findComponent({ name: "AlertEvaluationHistory" });
    expect(table.findComponent({ name: "OTable" }).props("columnVisibility")).toEqual({
      retries: false,
    });
    await wrapper.find(view("transitions")).trigger("click");
    expect(hideable()).toEqual(["to_outcome"]);
    localStorage.clear();
  });

  it("reads the last hour of level changes, up to 1000 of them", async () => {
    wrapper = await mountView();
    const [, , , limit, start, end] = vi.mocked(alertsService.list_group_transitions).mock
      .lastCall!;
    expect(limit).toBe(1000);
    expect(end! - start!).toBe(60 * 60 * 1_000_000);
  });

  it("keeps one range across both views and refetches level changes with it", async () => {
    wrapper = await mountView();
    await pick(custom);
    expect(alertsService.list_group_transitions).toHaveBeenLastCalledWith(
      expect.anything(),
      "alert-1",
      undefined,
      1000,
      1000,
      2000,
    );
    await wrapper.find(view("transitions")).trigger("click");
    expect(rangeControl().props("modelValue")).toEqual(custom);
    await wrapper.find(view("evaluations")).trigger("click");
    expect(wrapper.findComponent({ name: "AlertEvaluationHistory" }).props("range")).toEqual(
      custom,
    );
  });

  it("opens one group's history on 24h, but keeps a range the user picked", async () => {
    wrapper = await mountView({ alert: makeMultiAlert() });
    const group = { group_key: "host=web-1", group_labels: "host=web-1" };
    const openGroup = async () => {
      wrapper!.findComponent({ name: "AlertGroupsTable" }).vm.$emit("show-history", group);
      await flushPromises();
    };
    const showTab = async (name: string) => {
      wrapper!.findComponent({ name: "OTabs" }).vm.$emit("update:modelValue", name);
      await flushPromises();
    };
    await openGroup();
    const [, , key, , start, end] = vi.mocked(alertsService.list_group_transitions).mock.lastCall!;
    expect(key).toBe("host=web-1");
    expect(end! - start!).toBe(24 * 60 * 60 * 1_000_000);
    expect(rangeControl().props("modelValue").relative).toBe("24h");

    for (const picked of [custom, { relative: "1h", start: 0, end: 0 }]) {
      await pick(picked);
      await showTab("groups");
      await openGroup();
      expect(rangeControl().props("modelValue")).toEqual(picked);
    }
  });

  it("keeps the default hour when the user picks it on purpose", async () => {
    wrapper = await mountView({ alert: makeMultiAlert() });
    const showTab = async (name: string) => {
      wrapper!.findComponent({ name: "OTabs" }).vm.$emit("update:modelValue", name);
      await flushPromises();
    };
    await showTab("history");
    await pick({ relative: "1h", start: 1, end: 2 });
    await showTab("groups");
    wrapper.findComponent({ name: "AlertGroupsTable" }).vm.$emit("show-history", {
      group_key: "host=web-1",
      group_labels: "host=web-1",
    });
    await flushPromises();
    expect(rangeControl().props("modelValue").relative).toBe("1h");
  });

  it("ignores a slower level-change answer for a range the user has already left", async () => {
    wrapper = await mountView();
    await wrapper.find(view("transitions")).trigger("click");
    let finishOld!: (value: unknown) => void;
    vi.mocked(alertsService.list_group_transitions)
      .mockReturnValueOnce(new Promise((resolve) => (finishOld = resolve)) as never)
      .mockResolvedValueOnce({ data: { list: [] } } as never);
    await pick(custom);
    await pick({ relative: null, start: 3000, end: 4000 });
    finishOld({ data: { list: [{ group_key: "", at: 1, to_level: "critical" }] } });
    await flushPromises();
    expect(wrapper.findComponent({ name: "AlertGroupHistory" }).props("transitions")).toEqual([]);
  });
});

describe("AlertDetail — route reuse", () => {
  let wrapper: VueWrapper | undefined;
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => wrapper?.unmount());
  it("reloads another alert in place and ignores the previous target's late reply", async () => {
    wrapper = await mountView({ alert: makeSimpleAlert() });
    let finishOld!: (value: unknown) => void;
    vi.mocked(alertsService.get_by_alert_id).mockReturnValueOnce(
      new Promise((resolve) => {
        finishOld = resolve;
      }) as never,
    );
    mockRouteParams.alert_id = "slow-alert";
    await flushPromises();
    expect(alertsService.get_by_alert_id).toHaveBeenLastCalledWith(
      expect.anything(),
      "slow-alert",
      undefined,
    );
    vi.mocked(alertsService.get_by_alert_id).mockResolvedValueOnce({
      data: { ...makeSimpleAlert(), id: "new-alert", name: "New alert" },
    } as never);
    mockRouteParams.alert_id = "new-alert";
    await flushPromises();
    expect(wrapper.text()).toContain("New alert");
    finishOld({ data: { ...makeSimpleAlert(), id: "slow-alert", name: "Stale alert" } });
    await flushPromises();
    expect(wrapper.text()).toContain("New alert");
    expect(wrapper.text()).not.toContain("Stale alert");
    expect(recordResourceVisit).toHaveBeenLastCalledWith(
      null,
      expect.objectContaining({ type: "alert", id: "new-alert", name: "New alert" }),
    );
    expect(recordResourceVisit).not.toHaveBeenCalledWith(
      null,
      expect.objectContaining({ id: "slow-alert" }),
    );
  });

  it.each(["open", "pending"] as const)(
    "discards the previous anomaly's %s Extend until dialog",
    async (state) => {
      const enterprise = appConfig.isEnterprise;
      const settings = store.state.zoConfig;
      appConfig.isEnterprise = "true";
      store.commit("setConfig", { ...settings, downtimes_enabled: true });
      const mute = {
        id: "mute-a",
        name: "Mute for anomaly A",
        folder_id: "default",
        version: 3,
        end_here: true,
        ends_at: 4_102_444_800_000_000,
      };
      const reply = axiosReply({ ...mute, current_window: { start: 1, end: mute.ends_at } });
      let finishRead: (() => void) | undefined;
      try {
        vi.mocked(alertsService.listByFolderId).mockResolvedValue(
          axiosReply({
            list: [{ alert_id: "alert-1", folder_id: "default", active_downtime: mute }],
          }),
        );
        vi.mocked(alertsService.listAlertAcks).mockResolvedValue(axiosReply({ acks: [] }));
        if (state === "pending") {
          vi.mocked(downtimes.get).mockReturnValueOnce(
            new Promise((resolve) => {
              finishRead = () => resolve(reply);
            }),
          );
        } else {
          vi.mocked(downtimes.get).mockResolvedValueOnce(reply);
        }

        wrapper = await mountView({
          alert: makeAnomalyAlert(),
          stubs: {
            ODropdown: { template: '<div><slot name="trigger" /><slot /></div>' },
            RowMuteMenu: true,
            ExtendDowntimeDialog: true,
          },
        });
        const dialog = () => wrapper!.findComponent({ name: "ExtendDowntimeDialog" });
        wrapper.findComponent({ name: "RowMuteMenu" }).vm.$emit("until");
        await flushPromises();
        expect(downtimes.get).toHaveBeenCalledWith(expect.anything(), mute.id, "default");
        expect(dialog().props("open")).toBe(state === "open");

        vi.mocked(alertsService.get_by_alert_id).mockResolvedValueOnce(
          axiosReply({ ...makeAnomalyAlert(), id: "alert-2", name: "Anomaly B" }),
        );
        mockRouteParams.alert_id = "alert-2";
        await flushPromises();
        finishRead?.();
        await flushPromises();
        expect(wrapper.text()).toContain("Anomaly B");
        expect(dialog().props("open")).toBe(false);
        expect(dialog().props("downtime")).toBeNull();
      } finally {
        appConfig.isEnterprise = enterprise;
        store.commit("setConfig", settings);
      }
    },
  );

  it("keeps the page when a token refresh replaces the user info for the same user", async () => {
    wrapper = await mountView({ alert: makeSimpleAlert() });
    expect(alertsService.get_by_alert_id).toHaveBeenCalledTimes(1);
    store.state.userInfo = { ...store.state.userInfo };
    await flushPromises();
    expect(alertsService.get_by_alert_id).toHaveBeenCalledTimes(1);
  });
});

describe("AlertDetail — History tab", () => {
  let wrapper: VueWrapper;

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    wrapper?.unmount();
  });

  /** Flip the simple-alert History tab from Evaluations to Level changes. */
  async function switchToLevelChanges(w: VueWrapper) {
    await w.find('[data-test="alerts-alertdetail-history-view-transitions"]').trigger("click");
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 75));
    await flushPromises();
  }

  describe("simple alert", () => {
    it("defaults to the per-evaluation record, not the old apology banner", async () => {
      wrapper = await mountView({
        evaluations: [makeEvaluation()],
        transitions: [makeRollupTransition()],
      });
      expect(wrapper.find('[data-test="alerts-alertdetail-history-view"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="alerts-alertevaluationhistory-table"]').exists()).toBe(true);
      expect(wrapper.text()).not.toContain("Per-group history is available for multi-alerts only");
      // The evaluation's value context is on the page.
      expect(wrapper.text()).toContain("92.5 >= 80");
      expect(alertsService.getHistory).toHaveBeenCalledWith(
        "default",
        expect.objectContaining({ alert_id: "alert-1" }),
      );
    });

    it("shows the evaluations empty state when no runs are in the window", async () => {
      wrapper = await mountView({ evaluations: [] });
      expect(wrapper.find('[data-test="alerts-alertevaluationhistory-empty"]').exists()).toBe(true);
    });

    it("Level changes view shows rollup transitions without the group column", async () => {
      wrapper = await mountView({
        transitions: [makeRollupTransition()],
      });
      await switchToLevelChanges(wrapper);
      expect(wrapper.find('[data-test="alerts-alertgrouphistory-table"]').exists()).toBe(true);
      // The rollup transition's value is on the page.
      expect(wrapper.text()).toContain("1234.5");
      expect(wrapper.find('[data-test="o2-table-th-group"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="o2-table-th-at"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="alerts-alertgrouphistory-filter"]').exists()).toBe(false);
    });

    it("Level changes keeps only rollup rows, hiding stale per-group leftovers", async () => {
      wrapper = await mountView({
        transitions: [makeRollupTransition(), makeGroupTransition()],
      });
      await switchToLevelChanges(wrapper);
      expect(wrapper.text()).toContain("1234.5");
      expect(wrapper.text()).not.toContain("6789.1");
      expect(wrapper.text()).not.toContain("host=web-1");
    });

    it("Level changes shows the normal empty state when the rollup has no transitions yet", async () => {
      wrapper = await mountView({ transitions: [] });
      await switchToLevelChanges(wrapper);
      expect(wrapper.find('[data-test="alerts-alertgrouphistory-empty"]').exists()).toBe(true);
    });

    it("Level changes shows the empty state when only stale per-group rows exist", async () => {
      wrapper = await mountView({
        transitions: [makeGroupTransition()],
      });
      await switchToLevelChanges(wrapper);
      expect(wrapper.find('[data-test="alerts-alertgrouphistory-empty"]').exists()).toBe(true);
    });

    it("has no groups tab and never fetches groups", async () => {
      wrapper = await mountView({
        transitions: [makeRollupTransition()],
      });
      expect(wrapper.find('[data-otab-name="groups"]').exists()).toBe(false);
      expect(alertsService.list_groups).not.toHaveBeenCalled();
    });
  });

  describe("multi alert (unchanged behaviour)", () => {
    it("defaults to the groups tab and fetches groups", async () => {
      wrapper = await mountView({ alert: makeMultiAlert() });
      expect(wrapper.find('[data-otab-name="groups"]').exists()).toBe(true);
      expect(alertsService.list_groups).toHaveBeenCalledWith("default", "alert-1");
      const table = wrapper.findComponent({ name: "AlertGroupsTable" });
      expect(table.props("loadError")).toBe(false);
    });

    it("tells the groups table its load failed, rather than that nothing is tracked", async () => {
      vi.mocked(alertsService.list_groups).mockRejectedValueOnce(new Error("boom"));
      wrapper = await mountView({ alert: makeMultiAlert() });
      const table = wrapper.findComponent({ name: "AlertGroupsTable" });
      expect(table.props("loadError")).toBe(true);
    });

    it("keeps the group column and shows every group's transitions", async () => {
      wrapper = await mountView({
        alert: makeMultiAlert(),
        transitions: [makeRollupTransition(), makeGroupTransition()],
      });
      // Reka's TabsTrigger activates on mousedown/focus, not click.
      const historyTab = wrapper.find('[data-otab-name="history"]');
      await historyTab.trigger("mousedown", { button: 0 });
      await historyTab.trigger("focus");
      await historyTab.trigger("click");
      await flushPromises();

      expect(wrapper.find('[data-test="o2-table-th-group"]').exists()).toBe(true);
      // Unfiltered: the per-group row AND the rollup row both render.
      expect(wrapper.text()).toContain("host=web-1");
      expect(wrapper.text()).toContain("6789.1");
      expect(wrapper.text()).toContain("1234.5");
      // No Evaluations/Level-changes toggle and no per-evaluation fetch —
      // the multi-alert history view is exactly what it was.
      expect(wrapper.find('[data-test="alerts-alertdetail-history-view"]').exists()).toBe(false);
      expect(alertsService.getHistory).not.toHaveBeenCalled();
    });

    it("shows the firing count as a badge on the Groups tab", async () => {
      wrapper = await mountView({
        alert: makeMultiAlert(),
        groupsResponse: {
          list: [],
          capped: false,
          group_cap: 100,
          groups_firing: 3,
          groups_observed: 12,
        },
      });
      const badge = wrapper.find('[data-test="alerts-alertdetail-tab-groups-count"]');
      expect(badge.exists()).toBe(true);
      expect(badge.text()).toBe("3");
    });

    it("marks a lower-bound firing count with ≥ on the badge", async () => {
      wrapper = await mountView({
        alert: makeMultiAlert(),
        groupsResponse: {
          list: [],
          capped: false,
          group_cap: 100,
          groups_firing: 5,
          groups_firing_is_lower_bound: true,
        },
      });
      expect(wrapper.find('[data-test="alerts-alertdetail-tab-groups-count"]').text()).toBe("≥5");
    });

    it("shows no badge when nothing is firing — zero is calm", async () => {
      wrapper = await mountView({
        alert: makeMultiAlert(),
        groupsResponse: {
          list: [],
          capped: false,
          group_cap: 100,
          groups_firing: 0,
          groups_observed: 12,
        },
      });
      expect(wrapper.find('[data-otab-name="groups"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="alerts-alertdetail-tab-groups-count"]').exists()).toBe(
        false,
      );
    });
  });

  describe("load failures", () => {
    const rejectWith = (status: number) =>
      Promise.reject(Object.assign(new Error("request failed"), { response: { status } }));

    it("shows not found for a 404", async () => {
      wrapper = await mountView({ alertRequest: rejectWith(404) });
      expect(wrapper.find('[data-test="alerts-alertdetail-not-found"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="alerts-alertdetail-edit"]').exists()).toBe(false);
    });

    it("shows no access for a 403, not not found", async () => {
      wrapper = await mountView({ alertRequest: rejectWith(403) });
      expect(wrapper.find('[data-test="alerts-alertdetail-no-access"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="alerts-alertdetail-not-found"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="alerts-alertdetail-edit"]').exists()).toBe(false);
    });

    it("shows could not load with a Retry that loads the alert again for a 500", async () => {
      wrapper = await mountView({ alertRequest: rejectWith(500) });
      const failed = wrapper.find('[data-test="alerts-alertdetail-load-error"]');
      expect(failed.exists()).toBe(true);
      expect(wrapper.find('[data-test="alerts-alertdetail-not-found"]').exists()).toBe(false);
      vi.mocked(alertsService.get_by_alert_id).mockResolvedValue({
        data: makeSimpleAlert(),
      } as any);
      await failed.find("button").trigger("click");
      await flushPromises();
      expect(alertsService.get_by_alert_id).toHaveBeenCalledTimes(2);
      expect(wrapper.find('[data-test="alerts-alertdetail-load-error"]').exists()).toBe(false);
      expect(alertsService.list_group_transitions).toHaveBeenCalledTimes(1);
    });
  });

  describe("page title", () => {
    it("never shows the alert id while the alert is loading", async () => {
      let resolveAlert: (value: any) => void = () => {};
      const alertRequest = new Promise((resolve) => {
        resolveAlert = resolve;
      });
      wrapper = await mountView({ alertRequest });
      const title = () => wrapper.find('[data-test="alerts-alertdetail-title"]');
      expect(title().exists()).toBe(true);
      expect(title().text()).not.toContain("alert-1");

      resolveAlert({ data: makeSimpleAlert() });
      await flushPromises();
      expect(title().text()).toContain("cpu-high");
    });
  });

  describe("tab strip placement", () => {
    it("renders the tabs in the body, below the evaluation chart, not in the header", async () => {
      wrapper = await mountView({ evaluations: [makeEvaluation()] });
      const tabs = wrapper.find('[data-test="alerts-alertdetail-tabs"]');
      expect(tabs.exists()).toBe(true);
      // Not inside the page header...
      expect(tabs.element.closest(".app-page-header")).toBeNull();
      // ...but after the chart in document order.
      const chart = wrapper.find("alert-group-chart-stub");
      expect(chart.exists()).toBe(true);
      expect(
        chart.element.compareDocumentPosition(tabs.element) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    });
  });

  describe("back navigation", () => {
    beforeEach(() => {
      for (const key of Object.keys(mockRouteQuery)) delete mockRouteQuery[key];
    });

    it("returns to the folder the alert was opened from", async () => {
      // The list navigates here with the row's folder; dropping it on the way
      // back stranded the user in "default", not where their alert lives.
      mockRouteQuery.folder = "team-a";

      const wrapper = await mountView({});
      const back = wrapper.findComponent({ name: "OPageHeader" }).props("back") as any;

      expect(back.to.query.folder).toBe("team-a");
    });

    it("fetches the alert with the folder it was opened from", async () => {
      // The server checks folder-scoped grants against this folder; without it they never match.
      mockRouteQuery.folder = "team-a";

      await mountView({});

      expect(alertsService.get_by_alert_id).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        "team-a",
      );
    });

    it("falls back to the default folder when none was carried in", async () => {
      const wrapper = await mountView({});
      const back = wrapper.findComponent({ name: "OPageHeader" }).props("back") as any;

      expect(back.to.query.folder).toBe("default");
    });

    it("keeps the org identifier on the way back", async () => {
      mockRouteQuery.folder = "team-a";

      const wrapper = await mountView({});
      const back = wrapper.findComponent({ name: "OPageHeader" }).props("back") as any;

      expect(back.to.name).toBe("alertList");
      expect(back.to.query.org_identifier).toBeTruthy();
    });
  });

  describe("edit navigation", () => {
    beforeEach(() => {
      for (const key of Object.keys(mockRouteQuery)) delete mockRouteQuery[key];
      mockRouterPush.mockClear();
    });

    it("goes straight to the editor, not through the list", async () => {
      // Editing used to push the list route with ?action=update, so the list
      // rendered and refetched before the form appeared.
      const wrapper = await mountView({});
      await wrapper.find('[data-test="alerts-alertdetail-edit"]').trigger("click");

      expect(mockRouterPush).toHaveBeenCalledTimes(1);
      const target = mockRouterPush.mock.calls[0][0];

      expect(target.name).toBe("editAlert");
      expect(target.params.alert_id).toBe("alert-1");
      expect(target.query.action).toBeUndefined();
    });

    it("carries the folder so saving returns to the right one", async () => {
      mockRouteQuery.folder = "team-a";

      const wrapper = await mountView({});
      await wrapper.find('[data-test="alerts-alertdetail-edit"]').trigger("click");

      expect(mockRouterPush.mock.calls[0][0].query.folder).toBe("team-a");
    });

    it("falls back to the default folder when none was carried in", async () => {
      const wrapper = await mountView({});
      await wrapper.find('[data-test="alerts-alertdetail-edit"]').trigger("click");

      expect(mockRouterPush.mock.calls[0][0].query.folder).toBe("default");
    });
  });

  describe("composite detail integration", () => {
    it("renders why-firing diagnostics instead of query and group surfaces", async () => {
      wrapper = await mountView({ alert: makeCompositeAlert() });

      expect(wrapper.findComponent({ name: "CompositeAlertDetail" }).exists()).toBe(true);
      expect(wrapper.find('[data-test="alerts-composite-detail-result"]').text()).toMatch(
        /critical/i,
      );
      expect(wrapper.find('[data-test="alerts-composite-detail-child-id-a"]').text()).toMatch(
        /critical.*firing/i,
      );
      expect(wrapper.find('[data-test="alerts-composite-detail-child-id-b"]').text()).toMatch(
        /disabled/i,
      );
      expect(wrapper.findComponent({ name: "AlertGroupChart" }).exists()).toBe(false);
      expect(wrapper.find('[data-otab-name="groups"]').exists()).toBe(false);
      expect(alertsService.list_groups).not.toHaveBeenCalled();
    });

    it("opens the reference drawer from the detail chip using the shared endpoint", async () => {
      wrapper = await mountView({ alert: makeCompositeAlert() });
      await wrapper.find('[data-test="alerts-composite-reference-chip"]').trigger("click");
      await flushPromises();

      expect(alertsService.getCompositeReferences).toHaveBeenCalledWith("default", "alert-1");
      expect(
        wrapper.find('[data-test="alerts-composite-reference-parent-parent-1"]').text(),
      ).toContain("Customer impact");
    });

    it("shows missing-job repair guidance only for an enabled composite", async () => {
      wrapper = await mountView({
        alert: makeCompositeAlert({ enabled: true, scheduler_job_present: false }),
      });
      expect(wrapper.find('[data-test="alerts-composite-detail-missing-job"]').exists()).toBe(true);
      wrapper.unmount();

      wrapper = await mountView({
        alert: makeCompositeAlert({ enabled: false, scheduler_job_present: false }),
      });
      expect(wrapper.find('[data-test="alerts-composite-detail-missing-job"]').exists()).toBe(
        false,
      );
    });
  });
});

describe("AlertDetail — alert calibration headroom", () => {
  let wrapper: VueWrapper;

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    wrapper?.unmount();
  });

  const configuration = async (alert: Record<string, unknown>) => {
    wrapper = await mountView({ alert });
    (wrapper.vm as any).activeTab = "configuration";
    await flushPromises();
    return wrapper;
  };

  it("alert_detail_puts_headroom_last_in_configuration", async () => {
    const scheduled = await configuration(makeSimpleAlert());
    const summary = scheduled.find("alert-config-summary-stub");
    const card = scheduled.find("alert-calibration-headroom-card-stub");
    expect(card.exists()).toBe(true);
    expect(scheduled.findComponent({ name: "AlertCalibrationHeadroomCard" }).props("alertId")).toBe(
      "alert-1",
    );
    expect(summary.element.nextElementSibling).toBe(card.element);
    expect(card.element.nextElementSibling).toBeNull();
    scheduled.unmount();

    for (const alert of [makeCompositeAlert(), makeAnomalyAlert()]) {
      const other = await configuration(alert);
      expect(other.find("alert-calibration-headroom-card-stub").exists()).toBe(false);
      other.unmount();
    }
  });
});

describe("AlertDetail — anomaly alerts", () => {
  let wrapper: VueWrapper;

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    wrapper?.unmount();
  });

  it("opens on the charts tab — the detection record is what this page is read for", async () => {
    wrapper = await mountView({ alert: makeAnomalyAlert() });
    expect(wrapper.find('[data-test="alerts-alertdetail-tab-charts"]').exists()).toBe(true);
    expect(wrapper.findComponent({ name: "AnomalyDetectionChart" }).exists()).toBe(true);
  });

  it("shows the duplicate-rows notice with the server's text on the charts tab", async () => {
    const notice =
      "Last run kept one row per time bucket and dropped 214 rows. Edit the query to return one value per bucket.";
    wrapper = await mountView({
      alert: { ...makeAnomalyAlert(), notice_class: "duplicate_rows", last_error: notice } as any,
    });
    const banner = wrapper.find('[data-test="alerts-alertdetail-anomaly-duplicate-rows"]');
    expect(banner.exists()).toBe(true);
    expect(banner.text()).toContain("dropped 214 rows");
  });

  it("shows no duplicate-rows notice after a clean run", async () => {
    wrapper = await mountView({ alert: { ...makeAnomalyAlert(), notice_class: null } as any });
    expect(wrapper.find('[data-test="alerts-alertdetail-anomaly-duplicate-rows"]').exists()).toBe(
      false,
    );
  });

  it("raises then clears the duplicate-rows notice as scheduled refreshes land", async () => {
    const banner = '[data-test="alerts-alertdetail-anomaly-duplicate-rows"]';
    const clean = { ...makeAnomalyAlert(), notice_class: null, last_error: null };
    wrapper = await mountView({ alert: clean as any });
    await flushPromises();
    expect(wrapper.find(banner).exists()).toBe(false);
    const chart = wrapper.findComponent({ name: "AnomalyDetectionChart" });

    const notice = "Last run kept one row per time bucket and dropped 37 rows.";
    vi.mocked(anomalyService.get).mockResolvedValue({
      data: { ...clean, notice_class: "duplicate_rows", last_error: notice },
    } as any);
    chart.vm.$emit("refreshed");
    await flushPromises();
    expect(wrapper.find(banner).text()).toContain("dropped 37 rows");

    vi.mocked(anomalyService.get).mockResolvedValue({ data: clean } as any);
    chart.vm.$emit("refreshed");
    await flushPromises();
    expect(wrapper.find(banner).exists()).toBe(false);
    expect(alertsService.get_by_alert_id).toHaveBeenCalledTimes(1);
  });

  it("reloads the config when the chart reports another model", async () => {
    wrapper = await mountView({ alert: makeAnomalyAlert() });
    expect(alertsService.get_by_alert_id).toHaveBeenCalledTimes(1);
    wrapper.findComponent({ name: "AnomalyDetectionChart" }).vm.$emit("reload");
    await flushPromises();
    expect(alertsService.get_by_alert_id).toHaveBeenCalledTimes(2);
  });

  it("does not draw the generic evaluation chart, which has no SQL to build", async () => {
    wrapper = await mountView({ alert: makeAnomalyAlert() });
    expect(wrapper.findComponent({ name: "AlertGroupChart" }).exists()).toBe(false);
  });

  it("never asks for transitions — an anomaly config writes none", async () => {
    wrapper = await mountView({ alert: makeAnomalyAlert() });
    expect(alertsService.list_group_transitions).not.toHaveBeenCalled();
  });

  it("switches tab before the next await, so History never fires a fetch first", async () => {
    wrapper = await mountView({ alert: makeAnomalyAlert() });
    expect(alertsService.getHistory).not.toHaveBeenCalled();
  });

  it("leaves every other alert family without a charts tab", async () => {
    wrapper = await mountView({ alert: makeSimpleAlert() });
    expect(wrapper.find('[data-test="alerts-alertdetail-tab-charts"]').exists()).toBe(false);
  });

  it("locks the charts tab and Edit while anomaly_detection is license-locked", async () => {
    store.state.zoConfig.features = { anomaly_detection: "locked" };
    try {
      wrapper = await mountView({ alert: makeAnomalyAlert() });
      expect(wrapper.find('[data-test="alerts-alertdetail-anomaly-license-denied"]').exists()).toBe(
        true,
      );
      expect(wrapper.findComponent({ name: "AnomalyDetectionChart" }).exists()).toBe(false);
      const edit = wrapper.find('[data-test="alerts-alertdetail-edit"]');
      expect(edit.attributes("disabled")).toBeDefined();
      expect(wrapper.find('[data-test="alerts-alertdetail-edit-lock"]').exists()).toBe(true);
    } finally {
      delete store.state.zoConfig.features;
    }
  });

  it("keeps Edit open on a scheduled alert while anomaly_detection is license-locked", async () => {
    store.state.zoConfig.features = { anomaly_detection: "locked" };
    try {
      wrapper = await mountView({ alert: makeSimpleAlert() });
      const edit = wrapper.find('[data-test="alerts-alertdetail-edit"]');
      expect(edit.attributes("disabled")).toBeUndefined();
    } finally {
      delete store.state.zoConfig.features;
    }
  });
});

describe("AlertDetail — Acknowledge and Mute in the header (MK-1, MK-2)", () => {
  let wrapper: VueWrapper;
  const ack = {
    group_key: "",
    firing_started_at: 1,
    acked_by: "bob@acme.io",
    acked_at: 1_786_500_000_000_000,
    ack_source: "slack",
  };
  const quickMute = {
    id: "d1",
    name: "Quick mute",
    ends_at: 4_102_444_800_000_000,
    end_on_clear: { alert_id: "alert-1", group_key: null },
  };

  const withListRow = (row: Record<string, unknown>, acks: unknown[] = []) => {
    vi.mocked(alertsService.listByFolderId).mockResolvedValue({
      data: { list: [{ alert_id: "alert-1", folder_id: "default", enabled: true, ...row }] },
    } as any);
    vi.mocked(alertsService.listAlertAcks).mockResolvedValue({ data: { acks } } as any);
  };
  const header = () => wrapper.findComponent({ name: "AlertHeaderActions" });

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
  });
  afterEach(() => {
    wrapper?.unmount();
  });

  it.each([
    ["a firing run", { last_outcome: "firing", last_outcome_since: 1_700_000_000_000_000 }],
    [
      "an errored run during an open firing",
      { last_outcome: "error", firing_started_at: 1_700_000_000_000_000 },
    ],
  ])("hands a single-row alert with %s to the header actions as firing", async (_case, row) => {
    withListRow(row);
    wrapper = await mountView();
    expect(header().exists()).toBe(true);
    expect(wrapper.find('[data-test="alerts-alertdetail-firing-for"]').exists()).toBe(true);
    expect(header().props()).toMatchObject({
      alertId: "alert-1",
      name: "cpu-high",
      folderId: "default",
      firing: true,
      unackedGroups: null,
      ack: null,
      downtime: null,
    });
  });

  it("lists only the alerts named like this one, not the whole folder", async () => {
    withListRow({ last_outcome: "firing" });
    wrapper = await mountView();
    expect(vi.mocked(alertsService.listByFolderId).mock.calls[0][7]).toBe("cpu-high");
    expect(header().props("firing")).toBe(true);
  });

  it("reads the alert's own folder from the cross-folder list when the URL names none", async () => {
    for (const key of Object.keys(mockRouteQuery)) delete mockRouteQuery[key];
    withListRow({ folder_id: "prod", last_outcome: "firing" });
    wrapper = await mountView();
    expect(vi.mocked(alertsService.listByFolderId).mock.calls[0][6]).toBe("");
    expect(header().props()).toMatchObject({ folderId: "prod", firing: true });
    expect(alertsService.listAlertAcks).toHaveBeenCalledWith(expect.anything(), "alert-1", "prod");
  });

  it("shows the ack and the mute after the title", async () => {
    withListRow({ last_outcome: "firing", active_downtime: quickMute }, [ack]);
    wrapper = await mountView();
    expect(wrapper.find('[data-test="alerts-alertdetail-ack-chip"]').text()).toContain("bob");
    expect(wrapper.find('[data-test="alerts-alertdetail-muted-chip"]').text()).toContain(
      "Muted until it clears",
    );
    expect(header().props("ack")).toMatchObject({ acked_by: "bob@acme.io" });
    expect(header().props("downtime")).toMatchObject({ id: "d1" });
  });

  it("counts the firing groups left to acknowledge on a multi-alert", async () => {
    withListRow({ last_outcome: "firing" });
    wrapper = await mountView({
      alert: makeMultiAlert(),
      groupsResponse: {
        list: [
          { group_key: "a", last_outcome: "firing" },
          { group_key: "b", last_outcome: "firing", ack: { ...ack, group_key: "b" } },
          { group_key: "c", last_outcome: "firing" },
          { group_key: "d", last_outcome: "ok" },
        ],
        groups_firing: 3,
        groups_observed: 12,
        capped: false,
        group_cap: 100,
      },
    });
    expect(header().props("unackedGroups")).toBe(2);
    expect(wrapper.find('[data-test="alerts-alertdetail-firing-summary"]').text()).toContain(
      "1 acknowledged",
    );
    const table = wrapper.findComponent({ name: "AlertGroupsTable" });
    expect(table.props()).toMatchObject({ alertId: "alert-1", folderId: "default" });
  });

  it("keeps Mute in the header while only one group is muted, and hands the mute to the groups", async () => {
    const groupMute = {
      id: "d2",
      name: "Quick mute",
      ends_at: 4_102_444_800_000_000,
      alert_groups: [{ alert_id: "alert-1", group_key: "a" }],
    };
    withListRow({ last_outcome: "firing", active_downtime: groupMute });
    wrapper = await mountView({
      alert: makeMultiAlert(),
      groupsResponse: {
        list: [{ group_key: "a", last_outcome: "firing" }],
        capped: false,
        group_cap: 100,
      },
    });
    expect(header().props("downtime")).toBeNull();
    const table = wrapper.findComponent({ name: "AlertGroupsTable" });
    expect(table.props("downtime")).toMatchObject({ id: "d2" });
  });

  it("gives a composite alert the same header Acknowledge", async () => {
    withListRow({ last_outcome: "firing" });
    wrapper = await mountView({ alert: makeCompositeAlert() });
    expect(header().exists()).toBe(true);
    expect(header().props("firing")).toBe(true);
  });

  it("shows the Level and Firing since tiles and how long a single-row alert has fired", async () => {
    // Half a minute of slack: the shared clock ticks once a minute.
    const since = (Date.now() - 150_000) * 1000;
    withListRow({ last_outcome: "firing", last_outcome_since: since, level: "critical" });
    wrapper = await mountView();
    const tiles = wrapper.find('[data-test="alerts-alertdetail-tiles"]');
    expect(tiles.exists()).toBe(true);
    expect(wrapper.find('[data-test="alerts-alertdetail-tile-level"]').text()).toContain("Level");
    expect(wrapper.find('[data-test="alerts-alertdetail-tile-level"]').text()).toContain(
      "Critical",
    );
    expect(wrapper.find('[data-test="alerts-alertdetail-tile-firing-since"]').text()).toContain(
      "Firing since",
    );
    expect(wrapper.find('[data-test="alerts-alertdetail-firing-for"]').text()).toBe(
      "firing for 2 min",
    );
  });

  it("keeps counting from the firing's start when a send fails mid-firing", async () => {
    const started = (Date.now() - 150_000) * 1000;
    withListRow({
      last_outcome: "notify_failed",
      last_outcome_since: Date.now() * 1000,
      firing_started_at: started,
      level: "critical",
    });
    wrapper = await mountView();
    expect(wrapper.find('[data-test="alerts-alertdetail-firing-for"]').text()).toBe(
      "firing for 2 min",
    );
  });

  it("adds the Incident tile when the firing has one, and the tile opens the incident (MK-1)", async () => {
    withListRow({
      last_outcome: "firing",
      last_outcome_since: Date.now() * 1000,
      level: "critical",
      incident: { id: "inc-1", title: "Checkout errors", status: "open" },
    });
    wrapper = await mountView();
    const tile = wrapper.find('[data-test="alerts-alertdetail-tile-incident"]');
    expect(tile.text()).toContain("Incident");
    expect(tile.text()).toContain("Checkout errors");
    mockRouterPush.mockClear();
    await tile.trigger("click");
    expect(mockRouterPush).toHaveBeenCalledWith(
      expect.objectContaining({ name: "incidentDetail", params: { id: "inc-1" } }),
    );
  });

  it("falls back to the incident id when it has no title", async () => {
    withListRow({
      last_outcome: "firing",
      last_outcome_since: Date.now() * 1000,
      incident: { id: "inc-2", status: "open" },
    });
    wrapper = await mountView();
    expect(wrapper.find('[data-test="alerts-alertdetail-tile-incident"]').text()).toContain(
      "inc-2",
    );
  });

  it("leaves out the Level tile when the alert never classified a level", async () => {
    withListRow({ last_outcome: "firing", last_outcome_since: Date.now() * 1000 });
    wrapper = await mountView();
    expect(wrapper.find('[data-test="alerts-alertdetail-tile-level"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="alerts-alertdetail-tile-firing-since"]').exists()).toBe(true);
  });

  it("shows no tiles and no firing time while the alert is not firing", async () => {
    withListRow({ last_outcome: "ok", last_outcome_since: Date.now() * 1000, level: "ok" });
    wrapper = await mountView();
    expect(wrapper.find('[data-test="alerts-alertdetail-tiles"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="alerts-alertdetail-firing-for"]').exists()).toBe(false);
  });

  it("keeps the group strip, not the tiles, on a multi-alert", async () => {
    withListRow({
      last_outcome: "firing",
      last_outcome_since: Date.now() * 1000,
      level: "critical",
    });
    wrapper = await mountView({
      alert: makeMultiAlert(),
      groupsResponse: { list: [], capped: false, group_cap: 100 },
    });
    expect(wrapper.find('[data-test="alerts-alertdetail-tiles"]').exists()).toBe(false);
  });

  it("hands the firing groups to the header so its Until… can scope the mute", async () => {
    withListRow({ last_outcome: "firing" });
    wrapper = await mountView({
      alert: makeMultiAlert(),
      groupsResponse: {
        list: [
          { group_key: "a", group_labels: "cluster=eu", last_outcome: "firing" },
          { group_key: "d", last_outcome: "ok" },
        ],
        capped: false,
        group_cap: 100,
      },
    });
    expect(header().props("groups")).toEqual([
      { group_key: "a", group_labels: "cluster=eu", last_outcome: "firing" },
    ]);
  });

  it("offers no Acknowledge or Mute on an anomaly config, which has no alert route", async () => {
    withListRow({ last_outcome: "firing" });
    wrapper = await mountView({ alert: makeAnomalyAlert() });
    expect(header().exists()).toBe(false);
  });
});

describe("AlertDetail — runbook link in the header", () => {
  let wrapper: VueWrapper;
  const runbook = () => wrapper.find('[data-test="alerts-alertdetail-runbook"]');

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    wrapper?.unmount();
  });

  it("opens the alert's runbook in a new tab", async () => {
    const url = "https://wiki.example.com/runbooks/cpu";
    wrapper = await mountView({ alert: { ...makeSimpleAlert(), runbook_url: url } });
    expect(runbook().attributes()).toMatchObject({
      href: url,
      target: "_blank",
      rel: "noopener noreferrer",
    });
    expect(runbook().text()).toContain("Runbook");
  });

  it.each([
    ["no runbook", undefined],
    ["a link that is not a web address", "javascript:alert(1)"],
  ])("shows nothing with %s", async (_case, url) => {
    wrapper = await mountView({ alert: { ...makeSimpleAlert(), runbook_url: url } });
    expect(runbook().exists()).toBe(false);
  });
});

describe("AlertDetail — Triage with AutoResolve in the header", () => {
  let wrapper: VueWrapper;
  const enterprise = appConfig.isEnterprise;
  const triage = () => wrapper.find('[data-test="alerts-alertdetail-autoresolve-triage"]');
  const drawer = () => wrapper.findComponent({ name: "AlertAutoResolveDrawer" });
  // The flag is set here, in the same tick as the mount: every read of AutoResolve then
  // answers with the mock the case chose.
  const mountTriage = (options: Parameters<typeof mountView>[0] = {}, enabled = true) => {
    store.state.zoConfig.autoresolve_enabled = enabled;
    return mountView({
      ...options,
      stubs: {
        AlertAutoResolveDrawer: {
          name: "AlertAutoResolveDrawer",
          props: ["open", "alert", "canAct", "start"],
          template: "<div />",
        },
      },
    });
  };
  const blockedBy = (reason: string) =>
    wrapper
      .findAllComponents(OTooltip)
      .some((tip) => tip.props("content") === reason && tip.props("disabled") === false);

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    appConfig.isEnterprise = "true";
    vi.mocked(autoresolveService.listSaved).mockResolvedValue(axiosReply({ autoresolve: [] }));
  });
  afterEach(() => {
    wrapper?.unmount();
    appConfig.isEnterprise = enterprise;
    delete store.state.zoConfig.autoresolve_enabled;
    delete store.state.zoConfig.features;
    queryClient.clear();
  });

  it("opens the alert's AutoResolve drawer on the triage box", async () => {
    wrapper = await mountTriage();
    expect(triage().text()).toContain("Triage with AutoResolve");
    expect(triage().attributes("disabled")).toBeUndefined();
    expect(drawer().exists()).toBe(false);

    await triage().trigger("click");

    expect(drawer().props()).toMatchObject({
      open: true,
      alert: { id: "alert-1", name: "cpu-high", unsupported: false },
      canAct: true,
      start: "triage",
    });
  });

  it("is hidden when AutoResolve is off", async () => {
    wrapper = await mountTriage({}, false);

    expect(autoresolveService.listSaved).not.toHaveBeenCalled();
    expect(triage().exists()).toBe(false);
    expect(wrapper.find('[data-test="alerts-alertdetail-edit"]').exists()).toBe(true);
  });

  it("is hidden for someone AutoResolve refuses", async () => {
    vi.mocked(autoresolveService.listSaved).mockRejectedValue(
      Object.assign(new Error("refused"), { response: { status: 403 } }),
    );
    wrapper = await mountTriage();

    expect(triage().exists()).toBe(false);
  });

  it("is hidden when the alert could not be loaded", async () => {
    wrapper = await mountTriage({
      alertRequest: Promise.reject(
        Object.assign(new Error("request failed"), { response: { status: 404 } }),
      ),
    });

    expect(triage().exists()).toBe(false);
  });

  it.each([
    ["a real-time alert", { ...makeSimpleAlert(), is_real_time: true }],
    ["a composite alert", makeCompositeAlert()],
  ])("is disabled on %s, with the reason", async (_case, alert) => {
    wrapper = await mountTriage({ alert });

    expect(triage().attributes("disabled")).toBeDefined();
    expect(blockedBy("AutoResolve starts from scheduled alerts.")).toBe(true);
  });

  it("is locked where the page's Edit is locked", async () => {
    store.state.zoConfig.features = { anomaly_detection: "locked" };
    wrapper = await mountTriage({ alert: makeAnomalyAlert() });

    expect(wrapper.find('[data-test="alerts-alertdetail-edit"]').attributes("disabled")).toBe("");
    expect(triage().attributes("disabled")).toBeDefined();
    expect(blockedBy("AutoResolve starts from scheduled alerts.")).toBe(false);
  });
});

describe("AlertDetail — first paint", () => {
  let wrapper: VueWrapper;

  beforeEach(() => vi.clearAllMocks());
  afterEach(() => {
    wrapper?.unmount();
  });

  const pendingAlert = () => {
    let resolveAlert: (value: any) => void = () => {};
    const alertRequest = new Promise((resolve) => {
      resolveAlert = resolve;
    });
    return { alertRequest, resolveAlert: (alert: any) => resolveAlert({ data: alert }) };
  };
  const chart = () => wrapper.findComponent({ name: "AlertGroupChart" });
  const tabs = () => wrapper.find('[data-test="alerts-alertdetail-tabs"]');
  const banner = () => wrapper.find('[data-test="alerts-alertdetail-simple-grouped-banner"]');
  const groupedButSimple = () => ({
    ...makeSimpleAlert(),
    query_condition: { aggregation: { group_by: ["host"], multi_alert: false } },
  });

  it("mounts the evaluation chart with no alert while the GET runs, ahead of the tabs", async () => {
    const { alertRequest, resolveAlert } = pendingAlert();
    wrapper = await mountView({ alertRequest });

    expect(chart().exists()).toBe(true);
    expect(chart().props("alert")).toBeNull();
    expect(tabs().exists()).toBe(false);

    resolveAlert(makeSimpleAlert());
    await flushPromises();
    expect(chart().props("alert")).toMatchObject({ name: "cpu-high" });
    expect(tabs().exists()).toBe(true);
  });

  it("drops the held chart when the alert turns out to be an anomaly config", async () => {
    const { alertRequest, resolveAlert } = pendingAlert();
    wrapper = await mountView({ alertRequest });
    expect(chart().exists()).toBe(true);

    resolveAlert(makeAnomalyAlert());
    await flushPromises();
    expect(chart().exists()).toBe(false);
  });

  it("puts the grouped-but-simple banner below the tabs, so the tabs never move when it lands", async () => {
    wrapper = await mountView({ alert: groupedButSimple() });

    expect(banner().exists()).toBe(true);
    expect(
      tabs().element.compareDocumentPosition(banner().element) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});

describe("AlertDetail — assistant context", () => {
  afterEach(() => contextRegistry.cleanup());

  it("tells the assistant which alert is open, and stops when the page closes", async () => {
    const wrapper = await mountView();
    const context = await contextRegistry.getActiveContext();
    expect(context).toMatchObject({
      currentPage: "Alerts",
      alertId: "alert-1",
      alertName: makeSimpleAlert().name,
      selectedStreams: [makeSimpleAlert().stream_name],
    });

    wrapper.unmount();
    expect((await contextRegistry.getActiveContext())?.alertId).toBeUndefined();
  });
});
