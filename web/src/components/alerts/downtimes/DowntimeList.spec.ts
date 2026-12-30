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
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import store from "@/test/unit/helpers/store";
import DowntimeList from "./DowntimeList.vue";
import downtimes from "@/services/downtimes";
import type { DowntimeListItem, DowntimeListResponse } from "@/services/downtimes";
import common from "@/services/common";
import { queryClient } from "@/composables/query/queryClient";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import analytics from "@/services/product_analytics";
import stage8 from "@/test/unit/fixtures/serviceVersions/stage8.json";

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

// The route guard opens this page only with downtimes on.
vi.mock("@/composables/downtimes/useDowntimesEnabled", async () => {
  const { computed } = await import("vue");
  return { useDowntimesEnabled: () => computed(() => true) };
});

vi.mock("@/services/downtimes", () => ({
  default: {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    cancel: vi.fn(),
    remove: vi.fn(),
    move: vi.fn(),
    preview: vi.fn(),
    resources: vi.fn(),
    values: vi.fn(),
  },
}));

vi.mock("@/utils/commons", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getFoldersListByType: vi.fn(() => Promise.resolve([])),
}));

vi.mock("@/services/common", async (importOriginal) => {
  const actual = await importOriginal<{ default: Record<string, unknown> }>();
  return {
    ...actual,
    default: {
      ...actual.default,
      list_Folders: vi.fn(() =>
        Promise.resolve({ data: { list: [{ folderId: "default", name: "default" }] } }),
      ),
    },
  };
});

const NOW_MS = 1_770_000_000_000;
const SECOND_MICROS = 1_000_000;
const NOW_MICROS = NOW_MS * 1000;

const row = (overrides: Partial<DowntimeListItem> = {}): DowntimeListItem => ({
  id: "dt-1",
  org: "default",
  folder_id: "default",
  name: "Kafka upgrade",
  targets: [{ module: "alerts", folders: { kind: "all" } }],
  schedule: {
    repeat: "none",
    starts_at: NOW_MICROS + 2 * SECOND_MICROS,
    ends_at: NOW_MICROS + 3600 * SECOND_MICROS,
    timezone: "UTC",
    duration_secs: 3600,
    weekdays: [],
  },
  show_banner: false,
  created_by: "root@example.com",
  created_at: NOW_MICROS,
  updated_by: "root@example.com",
  updated_at: NOW_MICROS,
  status: "scheduled",
  current_window: null,
  next_window: { start: NOW_MICROS + 2 * SECOND_MICROS, end: NOW_MICROS + 3600 * SECOND_MICROS },
  matched_alerts: 3,
  matched_anomalies: 0,
  matched_synthetics: 0,
  matched_slos: 0,
  ...overrides,
});

const page = (items: DowntimeListItem[]): { data: DowntimeListResponse } => ({
  data: {
    items,
    total: items.length,
    counts: { active: 0, scheduled: 0, recurring: 0, ended: 0, cancelled: 0 },
  },
});

const mountList = async (query: Record<string, string> = {}) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/downtimes", name: "downtimes", component: DowntimeList },
      { path: "/downtimes/add", name: "addDowntime", component: { template: "<div />" } },
      { path: "/downtimes/:id", name: "downtimeDetail", component: { template: "<div />" } },
      { path: "/downtimes/:id/edit", name: "editDowntime", component: { template: "<div />" } },
    ],
  });
  await router.push({
    name: "downtimes",
    query: { org_identifier: "default", folder: "default", ...query },
  });
  await router.isReady();
  const wrapper = mount(DowntimeList, {
    global: {
      plugins: [store, router],
      stubs: { FolderList: true, MoveAcrossFolders: true },
    },
    attachTo: document.body,
  });
  await flushPromises();
  return Object.assign(wrapper, { router });
};

describe("DowntimeList", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.mocked(downtimes.list).mockReset();
    vi.mocked(common.list_Folders).mockClear();
    store.state.selectedOrganization = {
      ...store.state.selectedOrganization,
      identifier: "default",
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = "";
  });

  it("flips a row to Active within a second of its start, without a reload", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(NOW_MS);
    const started = row({
      status: "active",
      current_window: {
        start: NOW_MICROS + 2 * SECOND_MICROS,
        end: NOW_MICROS + 3600 * SECOND_MICROS,
      },
      next_window: null,
    });
    vi.mocked(downtimes.list)
      .mockResolvedValueOnce(page([row()]) as never)
      .mockResolvedValue(page([started]) as never);

    const wrapper = await mountList();
    const activeCount = () => wrapper.get('[data-test="downtime-summary-active"]').text();
    expect(activeCount()).toContain("0");
    expect(downtimes.list).toHaveBeenCalledTimes(1);

    // Just before the start (plus the one second of slack) nothing has refetched.
    await vi.advanceTimersByTimeAsync(2_900);
    expect(downtimes.list).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(200);
    await flushPromises();
    expect(downtimes.list).toHaveBeenCalledTimes(2);
    expect(activeCount()).toContain("1");
    wrapper.unmount();
  });

  it("words each condition as the detail does, with and without a display name", async () => {
    vi.mocked(downtimes.values).mockResolvedValue({ data: stage8.downtime_values } as never);
    const cases = [
      ["service", "checkoutservice", "service=CheckoutService"],
      ["env", "prod", "env=prod"],
    ] as const;
    const rows = cases.map(([key, value], i) =>
      row({ id: `dt-${i}`, condition: { type: "pair", key, operator: "=", value } }),
    );
    vi.mocked(downtimes.list).mockResolvedValue(page(rows) as never);
    const wrapper = await mountList();
    for (const [i, [, , text]] of cases.entries()) {
      const chip = `[data-test="downtime-list-dt-${i}-targets-condition"]`;
      await vi.waitFor(() => expect(wrapper.get(chip).text()).toContain(text));
    }
    wrapper.unmount();
  });

  it("shows the When column in the app's zone, the zone every downtime view uses", async () => {
    store.state.timezone = "Pacific/Chatham";
    vi.mocked(downtimes.list).mockResolvedValue(page([row()]) as never);
    const wrapper = await mountList();
    await vi.waitFor(() => expect(wrapper.findAllComponents(OTimeCell).length).toBeGreaterThan(0));
    const cells = wrapper.findAllComponents(OTimeCell);
    expect(cells.every((c) => c.props("timezone") === "Pacific/Chatham")).toBe(true);
    store.state.timezone = "UTC";
    wrapper.unmount();
  });

  const cutList = () =>
    vi.mocked(downtimes.list).mockResolvedValue({
      data: {
        items: [
          row({ id: "a1", folder_id: "team-a", status: "active" }),
          row({ id: "a2", folder_id: "team-a", status: "active" }),
          row({ id: "a3", folder_id: "team-a", status: "active" }),
          row({ id: "d1", folder_id: "default", status: "active" }),
        ],
        total: 600,
        counts: {
          active: 120,
          scheduled: 300,
          recurring: 50,
          ended: 100,
          cancelled: 80,
          ended_early: 0,
        },
      },
    } as never);

  it("reads no synthetics folders while synthetics is license-locked", async () => {
    cutList();
    store.state.zoConfig.features = { synthetics: "locked" };
    try {
      const wrapper = await mountList();
      const types = vi.mocked(common.list_Folders).mock.calls.map((call) => call[1]);
      expect(types).toContain("alerts");
      expect(types).not.toContain("synthetics");
      wrapper.unmount();
    } finally {
      delete store.state.zoConfig.features;
    }
  });

  it("reads the synthetics folders while synthetics is enabled", async () => {
    cutList();
    const wrapper = await mountList();
    const types = vi.mocked(common.list_Folders).mock.calls.map((call) => call[1]);
    expect(types).toContain("synthetics");
    wrapper.unmount();
  });

  it("says when the list is cut and keeps a folder's tiles on the rows it shows", async () => {
    cutList();
    const wrapper = await mountList({ folder: "team-a" });
    expect(wrapper.get('[data-test="downtime-list-truncated"]').text()).toContain(
      "Showing the first 4 of 600 downtimes",
    );
    expect(wrapper.get('[data-test="downtime-summary-active"]').text()).toContain("3");
    expect(wrapper.get('[data-test="downtime-summary-active"]').text()).not.toContain("120");
    expect(wrapper.get('[data-test="downtime-summary-total"]').text()).toContain("3");
    expect(wrapper.get('[data-test="downtime-summary-total"]').text()).not.toContain("600");
    wrapper.unmount();
  });

  it("takes the tiles from the server counts when a cut list is viewed across the org", async () => {
    cutList();
    const wrapper = await mountList({ scope: "all", status: "active" });
    expect(wrapper.get('[data-test="downtime-summary-active"]').text()).toContain("120");
    expect(wrapper.get('[data-test="downtime-summary-total"]').text()).toContain("600");
    wrapper.unmount();
  });

  it("counts every folder in All folders with no search, as a click on the tile lists", async () => {
    vi.mocked(downtimes.list).mockResolvedValue(
      page([
        row({ id: "dt-1", status: "scheduled" }),
        row({ id: "dt-2", folder_id: "ops", status: "scheduled" }),
        row({ id: "dt-3", folder_id: "ops", status: "active" }),
      ]) as never,
    );
    const wrapper = await mountList({ scope: "all" });
    await vi.waitFor(() =>
      expect(wrapper.get('[data-test="downtime-summary-scheduled"]').text()).toContain("2"),
    );
    expect(wrapper.get('[data-test="downtime-summary-total"]').text()).toContain("3");
    wrapper.unmount();
  });

  it("finds a row by a word of its reason", async () => {
    vi.mocked(downtimes.list).mockResolvedValue(
      page([
        row({ id: "dt-1", name: "Kafka", reason: "planned CHG-4471 failover" }),
        row({ id: "dt-2", name: "Redis" }),
      ]) as never,
    );
    const wrapper = await mountList();
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="downtime-list-dt-2-name"]').exists()).toBe(true),
    );
    await wrapper.get('[data-test="downtime-list-search"] input').setValue("chg-4471");
    await flushPromises();
    expect(wrapper.find('[data-test="downtime-list-dt-1-name"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="downtime-list-dt-2-name"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("shows no cut notice when one page holds the org", async () => {
    vi.mocked(downtimes.list).mockResolvedValue(page([row()]) as never);
    const wrapper = await mountList();
    expect(wrapper.find('[data-test="downtime-list-truncated"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("shows a load error instead of the first-run empty state", async () => {
    vi.mocked(downtimes.list).mockRejectedValue({ response: { status: 500 } });

    const wrapper = await mountList();
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="downtime-list-error"]').exists()).toBe(true),
    );
    expect(wrapper.find('[data-test="downtime-list-empty"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("keeps the targets on one row and folds the rest behind +N", async () => {
    vi.mocked(downtimes.list).mockResolvedValue(
      page([
        row({
          targets: [
            { module: "alerts", folders: { kind: "all" } },
            { module: "anomaly_detections", folders: { kind: "all" } },
            { module: "synthetics", folders: { kind: "all" } },
            { module: "slos", folders: { kind: "all" } },
          ],
        }),
      ]) as never,
    );

    const wrapper = await mountList();
    const more = '[data-test="downtime-list-dt-1-targets-more"]';
    await vi.waitFor(() => expect(wrapper.find(more).exists()).toBe(true));
    expect(wrapper.get(more).text()).toContain("+2");
    wrapper.unmount();
  });

  it("shows the tags of an alerts target on its chip", async () => {
    vi.mocked(downtimes.list).mockResolvedValue(
      page([
        row({
          targets: [{ module: "alerts", folders: { kind: "all" }, tags: ["component:payments"] }],
        }),
      ]) as never,
    );

    const wrapper = await mountList();
    const chip = '[data-test="downtime-list-dt-1-targets-alerts"]';
    await vi.waitFor(() => expect(wrapper.find(chip).exists()).toBe(true));
    expect(wrapper.get(chip).text()).toContain("tag component:payments");
    wrapper.unmount();
  });

  it("keeps the user's folder narrowing when the status filter changes after a banner link", async () => {
    vi.mocked(downtimes.list).mockResolvedValue(
      page([
        row({ id: "dt-1", status: "active" }),
        row({ id: "dt-2", folder_id: "ops", status: "scheduled" }),
      ]) as never,
    );
    const wrapper = await mountList({ status: "active", scope: "all" });
    const total = () => wrapper.get('[data-test="downtime-summary-total"]').text();
    await vi.waitFor(() => expect(total()).toContain("2"));

    await wrapper.get('[data-test="downtime-list-scope-this"]').trigger("click");
    await flushPromises();
    expect(total()).toContain("1");
    expect(wrapper.router.currentRoute.value.query.scope).toBeUndefined();

    await wrapper.get('[data-test="downtime-summary-scheduled"]').trigger("click");
    await flushPromises();
    expect(wrapper.router.currentRoute.value.query.status).toBe("active,scheduled");
    expect(total()).toContain("1");
    wrapper.unmount();
  });

  it("tracks the status and type filters a user picks", async () => {
    vi.mocked(downtimes.list).mockResolvedValue(page([row()]) as never);
    const wrapper = await mountList();
    vi.mocked(analytics.track).mockClear();
    await wrapper.get('[data-test="downtime-summary-scheduled"]').trigger("click");
    (wrapper.vm as any).onTypeChange("recurring");
    expect(vi.mocked(analytics.track).mock.calls).toEqual([
      ["downtime_list_filtered", { filter: "status", value: "scheduled" }],
      ["downtime_list_filtered", { filter: "type", value: "recurring" }],
    ]);
    wrapper.unmount();
  });

  it("filters to the ended-early rows when the URL changes to that status after mount", async () => {
    vi.mocked(downtimes.list).mockResolvedValue(
      page([
        row({ id: "dt-1", status: "active" }),
        row({ id: "dt-2", status: "ended_early" }),
      ]) as never,
    );
    const wrapper = await mountList();
    const shown = (id: string) => wrapper.find(`[data-test="downtime-list-${id}-name"]`).exists();
    await vi.waitFor(() => expect(shown("dt-1")).toBe(true));
    expect(shown("dt-2")).toBe(true);

    await wrapper.router.push({
      query: { ...wrapper.router.currentRoute.value.query, status: "ended_early" },
    });
    await flushPromises();
    expect(shown("dt-1")).toBe(false);
    expect(shown("dt-2")).toBe(true);
    wrapper.unmount();
  });

  it("ORs two picked status chips and keeps both in the URL", async () => {
    vi.mocked(downtimes.list).mockResolvedValue(
      page([
        row({ id: "dt-1", status: "active" }),
        row({ id: "dt-2", status: "ended_early" }),
        row({ id: "dt-3", status: "scheduled" }),
      ]) as never,
    );
    const wrapper = await mountList({ status: "active,ended_early" });
    const shown = (id: string) => wrapper.find(`[data-test="downtime-list-${id}-name"]`).exists();
    await vi.waitFor(() => expect(shown("dt-1")).toBe(true));
    expect(shown("dt-2")).toBe(true);
    expect(shown("dt-3")).toBe(false);

    await wrapper.get('[data-test="downtime-summary-active"]').trigger("click");
    await flushPromises();
    expect(wrapper.router.currentRoute.value.query.status).toBe("ended_early");
    expect(shown("dt-1")).toBe(false);
    wrapper.unmount();
  });

  describe("quick mutes from an alert (MK-19)", () => {
    const alertTarget = [
      { module: "alerts" as const, folders: { kind: "all" as const }, ids: ["a1"] },
    ];
    const window = { start: NOW_MICROS, end: NOW_MICROS + 86400 * SECOND_MICROS };
    const cell = (
      wrapper: { find: (s: string) => { text: () => string } },
      id: string,
      col: string,
    ) => wrapper.find(`[data-test="downtime-list-${id}-${col}"]`).text();

    it("shows the group target, Until it clears and the end on clear for a live group mute", async () => {
      vi.mocked(downtimes.list).mockResolvedValue(
        page([
          row({
            id: "q1",
            name: "Quick mute · checkout-error-rate-by-cluster",
            targets: alertTarget,
            alert_groups: [
              { alert_id: "a1", group_key: "k1", group_labels: { cluster: "prod-eu" } },
            ],
            end_on_clear: { alert_id: "a1", group_key: "k1" },
            status: "active",
            current_window: window,
            next_window: null,
          }),
        ]) as never,
      );
      const wrapper = await mountList();
      await vi.waitFor(() =>
        expect(wrapper.find('[data-test="downtime-list-q1-name"]').exists()).toBe(true),
      );
      expect(cell(wrapper, "q1", "targets")).toContain("Group: cluster=prod-eu");
      expect(cell(wrapper, "q1", "schedule")).toContain("Until it clears");
      expect(cell(wrapper, "q1", "schedule")).toContain("24 h at most");
      expect(cell(wrapper, "q1", "when")).toContain("ends when it clears");
      expect(wrapper.find('[data-test="downtime-list-q1-quick-mute"]').exists()).toBe(true);
      wrapper.unmount();
    });

    it("names the 24 h safety end as a time tomorrow (MK-19)", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW_MS);
      vi.mocked(downtimes.list).mockResolvedValue(
        page([
          row({
            id: "q3",
            targets: alertTarget,
            end_on_clear: { alert_id: "a1", group_key: null },
            status: "active",
            current_window: {
              start: NOW_MICROS - 3600 * SECOND_MICROS,
              end: NOW_MICROS + (86400 - 3600) * SECOND_MICROS,
            },
            next_window: null,
          }),
        ]) as never,
      );
      const wrapper = await mountList();
      await vi.waitFor(() =>
        expect(wrapper.find('[data-test="downtime-list-q3-name"]').exists()).toBe(true),
      );
      expect(cell(wrapper, "q3", "when")).toMatch(/by \d{2}:\d{2} tomorrow/);
      wrapper.unmount();
      vi.useRealTimers();
    });

    it("says a mute the clear ended ended when it cleared, and leaves who ended it to Created by", async () => {
      vi.mocked(downtimes.list).mockResolvedValue(
        page([
          row({
            id: "q2",
            targets: alertTarget,
            end_on_clear: { alert_id: "a1", group_key: null },
            cancelled_by: "system@openobserve.ai",
            cancelled_at: NOW_MICROS - 60 * SECOND_MICROS,
            status: "ended_early",
            current_window: null,
            next_window: null,
          }),
        ]) as never,
      );
      const wrapper = await mountList();
      await vi.waitFor(() =>
        expect(wrapper.find('[data-test="downtime-list-q2-name"]').exists()).toBe(true),
      );
      const when = cell(wrapper, "q2", "when");
      expect(when).toContain("ended");
      expect(when).toContain("when it cleared");
      expect(when).not.toContain("ended by");
      wrapper.unmount();
    });

    it("reads a timed quick mute as once for its length, and leaves other rows alone", async () => {
      vi.mocked(downtimes.list).mockResolvedValue(
        page([
          row({ id: "q3", targets: alertTarget, status: "active", current_window: window }),
          row({ id: "dt-9" }),
        ]) as never,
      );
      const wrapper = await mountList();
      await vi.waitFor(() =>
        expect(wrapper.find('[data-test="downtime-list-q3-name"]').exists()).toBe(true),
      );
      expect(cell(wrapper, "q3", "schedule")).toBe("Once, 1 h");
      expect(cell(wrapper, "dt-9", "schedule")).toContain("Once ·");
      expect(wrapper.find('[data-test="downtime-list-dt-9-quick-mute"]').exists()).toBe(false);
      wrapper.unmount();
    });
  });

  describe("Schedule, Status and Name columns", () => {
    const lines = async (overrides: Partial<DowntimeListItem>) => {
      vi.mocked(downtimes.list).mockResolvedValue(page([row(overrides)]) as never);
      const wrapper = await mountList();
      await vi.waitFor(() =>
        expect(wrapper.find('[data-test="downtime-list-dt-1-schedule"]').exists()).toBe(true),
      );
      const spans = wrapper
        .get('[data-test="downtime-list-dt-1-schedule"]')
        .findAll("span.truncate")
        .map((s) => s.text());
      return { wrapper, spans };
    };
    const recurring = {
      repeat: "daily" as const,
      starts_at: NOW_MICROS,
      ends_at: null,
      timezone: "UTC",
      start_time_local: "02:00",
      duration_secs: 3600,
      weekdays: [],
    };

    it("puts a one-time window's dates above repeat and timezone", async () => {
      const { wrapper, spans } = await lines({});
      expect(spans).toHaveLength(2);
      expect(spans[0]).toContain(" to ");
      expect(spans[0]).not.toContain("Once");
      expect(spans[1]).toBe("Once · UTC");
      wrapper.unmount();
    });

    it.each([
      [recurring, "Daily · UTC"],
      [{ ...recurring, repeat: "weekly" as const, weekdays: [1] }, "Weekly on Mon · UTC"],
    ])("puts a recurring time and duration above its repeat", async (schedule, second) => {
      const { wrapper, spans } = await lines({ schedule });
      expect(spans).toEqual(["02:00 for 1 h", second]);
      wrapper.unmount();
    });

    it("anchors the schedule tooltip to both lines", async () => {
      const { wrapper } = await lines({});
      const block = wrapper.get('[data-test="downtime-list-dt-1-schedule"]');
      expect(block.attributes("data-o-tooltip-trigger")).toBeDefined();
      expect(block.find("span.truncate[data-o-tooltip-trigger]").exists()).toBe(false);
      wrapper.unmount();
    });

    it("sizes Status for its longest chip and keeps Name at 260 on desktop", async () => {
      const { wrapper } = await lines({});
      const columns = wrapper.findComponent(OTable).props("columns") as {
        id: string;
        size?: number;
      }[];
      const size = (id: string) => columns.find((c) => c.id === id)?.size;
      expect([size("name"), size("status"), size("schedule")]).toEqual([260, 195, 240]);
      wrapper.unmount();
    });
  });
});
