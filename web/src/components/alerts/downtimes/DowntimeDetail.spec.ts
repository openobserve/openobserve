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
import DowntimeDetail from "./DowntimeDetail.vue";
import downtimes from "@/services/downtimes";
import type { DowntimeDetail as DowntimeDetailData } from "@/services/downtimes";
import alerts from "@/services/alerts";
import common from "@/services/common";
import { queryClient } from "@/composables/query/queryClient";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import { formatWindowTime } from "@/utils/downtimes/schedule";
import stage8 from "@/test/unit/fixtures/serviceVersions/stage8.json";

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

vi.mock("@/services/alerts", async (importOriginal) => {
  const actual = await importOriginal<{ default: Record<string, unknown> }>();
  return { ...actual, default: { ...actual.default, getHistory: vi.fn() } };
});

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

const serverNow = vi.hoisted(() => ({ ms: null as number | null }));
vi.mock("@/composables/useAnnouncementBanners", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/composables/useAnnouncementBanners")>();
  return { ...actual, serverNowMs: () => serverNow.ms ?? actual.serverNowMs() };
});

const NOW_MICROS = 1_770_000_000_000_000;
const HOUR_MICROS = 3600 * 1_000_000;

const detail: DowntimeDetailData = {
  id: "dt-1",
  org: "default",
  folder_id: "default",
  name: "Kafka upgrade",
  targets: [{ module: "alerts", folders: { kind: "all" } }],
  schedule: {
    repeat: "none",
    starts_at: NOW_MICROS - HOUR_MICROS,
    ends_at: NOW_MICROS + HOUR_MICROS,
    timezone: "UTC",
    duration_secs: 7200,
    weekdays: [],
  },
  show_banner: false,
  created_by: "root@example.com",
  created_at: NOW_MICROS - 2 * HOUR_MICROS,
  updated_by: "root@example.com",
  updated_at: NOW_MICROS - 2 * HOUR_MICROS,
  status: "active",
  current_window: { start: NOW_MICROS - HOUR_MICROS, end: NOW_MICROS + HOUR_MICROS },
  next_window: null,
  matched_alerts: 2,
  matched_anomalies: 0,
  matched_synthetics: 0,
  matched_slos: 0,
  affected: { alerts: [], resolved_at_fire_time: [], anomalies: [], synthetics: [], slos: [] },
};

const mountDetail = async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/downtimes", name: "downtimes", component: { template: "<div />" } },
      { path: "/downtimes/:id", name: "downtimeDetail", component: DowntimeDetail },
      { path: "/downtimes/:id/edit", name: "editDowntime", component: { template: "<div />" } },
    ],
  });
  await router.push({
    name: "downtimeDetail",
    params: { id: "dt-1" },
    query: { org_identifier: "default", folder: "default" },
  });
  await router.isReady();
  const wrapper = mount(DowntimeDetail, {
    global: { plugins: [store, router] },
    attachTo: document.body,
  });
  await flushPromises();
  return { wrapper, router };
};

describe("DowntimeDetail", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.mocked(downtimes.get).mockReset();
    vi.mocked(alerts.getHistory).mockReset();
    vi.mocked(alerts.getHistory).mockResolvedValue({ data: { hits: [], total: 0 } } as never);
    store.state.selectedOrganization = {
      ...store.state.selectedOrganization,
      identifier: "default",
    };
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("names the service in the condition chip by its display name and keeps the key on hover", async () => {
    vi.mocked(downtimes.values).mockResolvedValue({ data: stage8.downtime_values } as never);
    vi.mocked(downtimes.get).mockResolvedValue({
      data: {
        ...detail,
        condition: { type: "pair", key: "service", operator: "=", value: "checkoutservice" },
      },
    } as never);
    const { wrapper } = await mountDetail();
    const chip = wrapper.get('[data-test="downtime-detail-condition"]');
    expect(chip.text()).toContain("service=CheckoutService");
    expect(chip.attributes("title")).toBe("service=checkoutservice");
    wrapper.unmount();
  });

  it("shows the tags of an alerts target and counts the alerts it matched", async () => {
    vi.mocked(downtimes.get).mockResolvedValue({
      data: {
        ...detail,
        targets: [{ module: "alerts", folders: { kind: "all" }, tags: ["component:payments"] }],
        matched_alerts: 1,
        affected: {
          ...detail.affected,
          alerts: [{ id: "a1", name: "payments-latency", folder_id: "default" }],
        },
      },
    } as never);
    const { wrapper } = await mountDetail();
    expect(wrapper.text()).toContain("Alertsall folders · tag component:payments");
    expect(wrapper.text()).toContain("Affected · 1");
    wrapper.unmount();
  });

  it("renders the Suppressed tab from a 200 with two hits", async () => {
    vi.mocked(downtimes.get).mockResolvedValue({ data: detail } as never);
    vi.mocked(alerts.getHistory).mockResolvedValue({
      data: {
        total: 2,
        from: 0,
        size: 500,
        hits: [
          { timestamp: NOW_MICROS - 60_000_000, alert_name: "kafka-lag", status: "suppressed" },
          { timestamp: NOW_MICROS - 30_000_000, alert_name: "kafka-isr", status: "suppressed" },
        ],
      },
    } as never);

    const { wrapper } = await mountDetail();
    const tab = wrapper.get('[data-test="downtime-detail-tab-suppressed"]');
    expect(tab.text()).toContain("2");
    await tab.trigger("mousedown", { button: 0 });
    await flushPromises();

    const table = '[data-test="downtime-detail-suppressed-table"]';
    await vi.waitFor(() => expect(wrapper.get(table).text()).toContain("kafka-lag"));
    expect(wrapper.get(table).text()).toContain("kafka-isr");
    expect(wrapper.get(table).attributes("data-test-loading")).not.toBe("true");
    expect(alerts.getHistory).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ downtime_id: "dt-1", status: "suppressed" }),
    );
    wrapper.unmount();
  });

  it("keys the suppressed table on the downtime so a switch shows the skeleton, not the last one's rows", async () => {
    vi.mocked(downtimes.get).mockResolvedValue({ data: detail } as never);
    const { wrapper, router } = await mountDetail();
    await wrapper.get('[data-test="downtime-detail-tab-suppressed"]').trigger("mousedown", {
      button: 0,
    });
    await flushPromises();
    const table = () => wrapper.findComponent(OTable);
    expect(table().props("loadingResetKey")).toBe("dt-1");

    await router.push({
      name: "downtimeDetail",
      params: { id: "dt-2" },
      query: { org_identifier: "default", folder: "default" },
    });
    await flushPromises();
    expect(table().props("loadingResetKey")).toBe("dt-2");
    wrapper.unmount();
  });

  it("shows suppressed times in the app's zone, the zone every downtime view uses", async () => {
    store.state.timezone = "Pacific/Chatham";
    vi.mocked(downtimes.get).mockResolvedValue({ data: detail } as never);
    vi.mocked(alerts.getHistory).mockResolvedValue({
      data: {
        total: 1,
        from: 0,
        size: 500,
        hits: [
          { timestamp: NOW_MICROS - 60_000_000, alert_name: "kafka-lag", status: "suppressed" },
        ],
      },
    } as never);
    const { wrapper } = await mountDetail();
    await wrapper.get('[data-test="downtime-detail-tab-suppressed"]').trigger("mousedown", {
      button: 0,
    });
    await flushPromises();
    await vi.waitFor(() => expect(wrapper.findAllComponents(OTimeCell).length).toBeGreaterThan(0));
    const zones = wrapper.findAllComponents(OTimeCell).map((c) => c.props("timezone"));
    expect(zones.every((z) => z === "Pacific/Chatham")).toBe(true);
    store.state.timezone = "UTC";
    wrapper.unmount();
  });

  it("notes an SLO whose window holds no slice start, and no other", async () => {
    const slo = (id: string, applies?: boolean) => ({
      id,
      name: `${id}-name`,
      folder_id: "default",
      ...(applies === undefined ? {} : { applies }),
    });
    vi.mocked(downtimes.get).mockResolvedValue({
      data: {
        ...detail,
        targets: [{ module: "slos", folders: { kind: "all" } }],
        matched_alerts: 0,
        matched_slos: 3,
        affected: {
          ...detail.affected,
          slos: [slo("hourly", false), slo("minutely", true), slo("unknown")],
        },
      },
    } as never);

    const { wrapper } = await mountDetail();
    await wrapper
      .get('[data-test="downtime-detail-tab-affected"]')
      .trigger("mousedown", { button: 0 });
    await flushPromises();

    const section = '[data-test="downtime-detail-affected-slos"]';
    await vi.waitFor(() => expect(wrapper.get(section).text()).toContain("hourly-name"));
    const inert = (id: string) =>
      wrapper.find(`[data-test="downtime-detail-affected-slos-${id}-inert"]`);
    expect(inert("hourly").text()).toContain("shorter than the SLO's slice");
    expect(inert("minutely").exists()).toBe(false);
    expect(inert("unknown").exists()).toBe(false);
    wrapper.unmount();
  });

  it("reloads the status when the open window ends, without a refresh", async () => {
    const endsSoon = Date.now() * 1000 + 300_000;
    vi.mocked(downtimes.get)
      .mockResolvedValueOnce({
        data: { ...detail, current_window: { start: NOW_MICROS, end: endsSoon } },
      } as never)
      .mockResolvedValue({
        data: { ...detail, status: "ended", current_window: null },
      } as never);

    const { wrapper } = await mountDetail();
    expect(downtimes.get).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(downtimes.get).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    wrapper.unmount();
  });

  it("reads no synthetics folders while synthetics is license-locked", async () => {
    vi.mocked(downtimes.get).mockResolvedValue({ data: detail } as never);
    vi.mocked(common.list_Folders).mockClear();
    store.state.zoConfig.features = { synthetics: "locked" };
    try {
      const { wrapper } = await mountDetail();
      await flushPromises();
      const types = vi.mocked(common.list_Folders).mock.calls.map((call) => call[1]);
      expect(types).toContain("alerts");
      expect(types).not.toContain("synthetics");
      wrapper.unmount();
    } finally {
      delete store.state.zoConfig.features;
    }
  });

  it("shows a not-found state on a 404", async () => {
    vi.mocked(downtimes.get).mockRejectedValue({ response: { status: 404 } });

    const { wrapper } = await mountDetail();
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="downtime-detail-not-found"]').exists()).toBe(true),
    );
    expect(wrapper.text()).toContain("Downtime not found");
    expect(wrapper.find('[data-test="downtime-detail-error"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("shows an error state on any other failure", async () => {
    vi.mocked(downtimes.get).mockRejectedValue({ response: { status: 500 } });

    const { wrapper } = await mountDetail();
    await vi.waitFor(
      () => expect(wrapper.find('[data-test="downtime-detail-error"]').exists()).toBe(true),
      { timeout: 10_000 },
    );
    expect(wrapper.find('[data-test="downtime-detail-not-found"]').exists()).toBe(false);
    wrapper.unmount();
  });
  describe("Mute for an hour", () => {
    const finished: DowntimeDetailData = {
      ...detail,
      status: "ended",
      current_window: null,
      targets: [{ module: "alerts", folders: { kind: "all" }, ids: ["a1"] }],
      alert_groups: [{ alert_id: "a1", group_key: "k1", group_labels: { region: "pune" } }],
      end_on_clear: { alert_id: "a1", group_key: "k1" },
    };

    afterEach(() => {
      serverNow.ms = null;
    });

    it("is absent on an active and on a scheduled row", async () => {
      vi.mocked(downtimes.get).mockResolvedValue({ data: detail } as never);
      const active = await mountDetail();
      expect(active.wrapper.find('[data-test="downtime-detail-mute-hour"]').exists()).toBe(false);
      active.wrapper.unmount();
      queryClient.clear();
      vi.mocked(downtimes.get).mockResolvedValue({
        data: { ...detail, status: "scheduled", current_window: null },
      } as never);
      const scheduled = await mountDetail();
      expect(scheduled.wrapper.find('[data-test="downtime-detail-mute-hour"]').exists()).toBe(
        false,
      );
      scheduled.wrapper.unmount();
    });

    const dialog = () => document.body.querySelector<HTMLElement>('[data-test="confirm-dialog"]');
    const press = async (which: "primary" | "secondary") => {
      dialog()!.querySelector<HTMLButtonElement>(`[data-test="o-dialog-${which}-btn"]`)!.click();
      await flushPromises();
    };
    const open = async () => {
      serverNow.ms = NOW_MICROS / 1000;
      vi.mocked(downtimes.get).mockResolvedValue({
        data: { ...finished, alert_groups: null, end_on_clear: null },
      } as never);
      vi.mocked(downtimes.create).mockReset();
      vi.mocked(downtimes.create).mockResolvedValue({ data: { id: "dt-2" } } as never);
      const { wrapper } = await mountDetail();
      const button = wrapper.get('[data-test="downtime-detail-mute-hour"]');
      await button.trigger("click");
      await flushPromises();
      return { wrapper, button };
    };

    const HEAD = 'A new downtime "Kafka upgrade · mute 1 h" will be created.';
    const TAIL = "It sends no notifications of its own and shows no banner.";
    const LEAD = "For 1 hour from when you confirm,";
    const UNCHANGED = "SLO scores are not changed.";

    it("asks first, naming the new downtime and what stops", async () => {
      const { wrapper, button } = await open();
      expect(button.text()).toBe("New 1 h downtime");
      expect(downtimes.create).not.toHaveBeenCalled();
      const text = dialog()!.textContent;
      expect(text).toContain("Create a 1 h downtime?");
      expect(text).toContain(
        `${HEAD} ${LEAD} alerts limited to 1 named item stop notifying. ${UNCHANGED} ${TAIL}`,
      );
      expect(text).not.toContain("until about");
      expect(text).toContain("Create downtime");
      wrapper.unmount();
    });

    const askWith = async (over: Partial<DowntimeDetailData>) => {
      vi.mocked(downtimes.get).mockResolvedValue({
        data: { ...finished, alert_groups: null, ...over },
      } as never);
      const { wrapper } = await mountDetail();
      await wrapper.get('[data-test="downtime-detail-mute-hour"]').trigger("click");
      await flushPromises();
      const text = dialog()!.textContent;
      wrapper.unmount();
      return text;
    };
    const named = (ids: string[]) => ids.map((id) => ({ id, name: `rule ${id}`, folder_id: "d" }));
    const all = { kind: "all" } as const;
    const pair = (key: string, value: string, operator: "=" | "!=" = "=") =>
      ({ type: "pair", key, operator, value }) as const;

    it("never applies the condition to synthetics, and keeps the groups on the alerts", async () => {
      const text = await askWith({
        alert_groups: finished.alert_groups,
        condition: pair("env", "prod"),
        targets: [
          { module: "slos", folders: all },
          { module: "synthetics", folders: all },
          { module: "alerts", folders: all },
        ],
      });
      expect(text).toContain(
        `${LEAD} alerts with env=prod with these alert groups only: a1 (Group: region=pune); synthetics checks stop notifying. SLOs with env=prod exclude the window from their score.`,
      );
    });

    it.each([
      ["exclude", "SLOs exclude the window from their score."],
      ["count_as_good", "SLOs count the window as good time."],
    ] as const)("says what an SLO-only %s downtime does to scores", async (slo_mode, clause) => {
      const text = await askWith({ targets: [{ module: "slos", folders: all, slo_mode }] });
      expect(text).toContain(`${HEAD} ${clause} ${TAIL}`);
      expect(text).not.toContain("stop notifying");
    });

    it("spells out a condition the short summary cannot express", async () => {
      const text = await askWith({
        targets: [{ module: "alerts", folders: all }],
        condition: {
          type: "group",
          op: "and",
          items: [
            pair("service", "payments"),
            pair("env", "dev", "!="),
            { type: "group", op: "or", items: [pair("region", "a"), pair("zone", "b", "!=")] },
          ],
        },
      });
      expect(text).toContain(
        "alerts with service=payments AND env!=dev AND (region=a OR zone!=b) stop notifying.",
      );
    });

    it.each([
      [["a1", "a2"], "alerts limited to rule a1, rule a2 stop notifying."],
      [
        ["a1", "a2", "a3", "a4", "a5"],
        "alerts limited to rule a1, rule a2, rule a3 +2 more stop notifying.",
      ],
    ])("names the listed ids %s", async (ids, sentence) => {
      const text = await askWith({
        targets: [{ module: "alerts", folders: all, ids }],
        affected: { ...detail.affected, alerts: named(ids) },
      });
      expect(text).toContain(`${LEAD} ${sentence}`);
    });

    it("spells out the values of a same-key OR instead of counting them", async () => {
      const text = await askWith({
        targets: [{ module: "alerts", folders: all }],
        condition: {
          type: "group",
          op: "or",
          items: [pair("host", "db-1"), pair("host", "db-2")],
        },
      });
      expect(text).toContain("alerts with host=db-1 OR host=db-2 stop notifying.");
    });

    it("names alerts that are resolved only at fire time", async () => {
      const text = await askWith({
        targets: [{ module: "alerts", folders: all, ids: ["a1", "a2"] }],
        affected: {
          ...detail.affected,
          alerts: named(["a1"]),
          resolved_at_fire_time: named(["a2"]),
        },
      });
      expect(text).toContain("alerts limited to rule a1, rule a2 stop notifying.");
    });

    it("keeps the names it has and counts the ids without one", async () => {
      const text = await askWith({
        targets: [{ module: "alerts", folders: all, ids: ["a1", "a2", "a3"] }],
        affected: { ...detail.affected, alerts: named(["a2"]) },
      });
      expect(text).toContain("alerts limited to rule a2 +2 more stop notifying.");
    });

    it("keeps each alert with its own groups", async () => {
      const group = (alert_id: string, group_key: string, region: string) => ({
        alert_id,
        group_key,
        group_labels: { region },
      });
      const text = await askWith({
        targets: [{ module: "alerts", folders: all, ids: ["a1", "a2"] }],
        alert_groups: [
          group("a1", "k1", "pune"),
          group("a2", "k2", "london"),
          group("a1", "k3", "goa"),
        ],
        affected: { ...detail.affected, alerts: named(["a1", "a2"]) },
      });
      expect(text).toContain(
        "alerts limited to rule a1, rule a2 with these alert groups only: rule a1 (Group: region=pune; Group: region=goa), rule a2 (Group: region=london) stop notifying.",
      );
    });

    it("closes the question when the page moves to another downtime", async () => {
      const { wrapper } = await open();
      vi.mocked(downtimes.get).mockResolvedValue({
        data: { ...finished, id: "dt-9", name: "Other" },
      } as never);
      await wrapper.vm.$router.push({
        name: "downtimeDetail",
        params: { id: "dt-9" },
        query: { org_identifier: "default", folder: "default" },
      });
      await flushPromises();
      expect(dialog()).toBeNull();
      expect(downtimes.create).not.toHaveBeenCalled();
      wrapper.unmount();
    });

    it("creates the downtime it described, even if the row changed meanwhile", async () => {
      const { wrapper } = await open();
      vi.mocked(downtimes.get).mockResolvedValue({
        data: { ...finished, name: "Renamed", targets: [{ module: "synthetics", folders: all }] },
      } as never);
      await queryClient.invalidateQueries();
      await flushPromises();
      expect(wrapper.text()).toContain("Renamed");
      await press("primary");
      const [, body] = vi.mocked(downtimes.create).mock.calls[0];
      expect(body.name).toBe("Kafka upgrade · mute 1 h");
      expect(body.targets).toEqual(finished.targets);
      wrapper.unmount();
    });

    it("creates nothing on Cancel", async () => {
      const { wrapper } = await open();
      await press("secondary");
      expect(downtimes.create).not.toHaveBeenCalled();
      wrapper.unmount();
    });

    it("creates one downtime when confirm is pressed twice", async () => {
      const { wrapper, button } = await open();
      vi.mocked(downtimes.create).mockReturnValue(new Promise(() => {}) as never);
      const primary = dialog()!.querySelector<HTMLButtonElement>(
        '[data-test="o-dialog-primary-btn"]',
      )!;
      primary.click();
      primary.click();
      await flushPromises();
      await button.trigger("click");
      await flushPromises();
      if (dialog()) await press("primary");
      expect(downtimes.create).toHaveBeenCalledTimes(1);
      wrapper.unmount();
    });

    it("keeps the groups, drops the end and starts at the server time on a finished row", async () => {
      serverNow.ms = NOW_MICROS / 1000 + 180_000;
      vi.mocked(downtimes.get).mockResolvedValue({ data: finished } as never);
      vi.mocked(downtimes.create).mockReset();
      vi.mocked(downtimes.create).mockResolvedValue({ data: { id: "dt-2" } } as never);
      const { wrapper } = await mountDetail();
      await wrapper.get('[data-test="downtime-detail-mute-hour"]').trigger("click");
      await flushPromises();
      expect(downtimes.create).not.toHaveBeenCalled();
      await press("primary");
      expect(downtimes.create).toHaveBeenCalledTimes(1);
      const [, body] = vi.mocked(downtimes.create).mock.calls[0];
      expect(body.alert_groups).toEqual(finished.alert_groups);
      expect(body.end_on_clear).toBeNull();
      expect(body.schedule.starts_at).toBe(NOW_MICROS + 180_000_000);
      expect(body.schedule.ends_at).toBe(NOW_MICROS + 180_000_000 + HOUR_MICROS);
      wrapper.unmount();
    });
  });

  describe("recurring rows and an early end", () => {
    const confirm = () => document.body.querySelector<HTMLElement>('[data-test="confirm-dialog"]');
    const weekly = {
      repeat: "weekly" as const,
      starts_at: NOW_MICROS - 10 * 24 * HOUR_MICROS,
      ends_at: null,
      timezone: "UTC",
      start_time_local: "02:00",
      duration_secs: 3600,
      weekdays: [1],
    };

    it("says End now of a series stops every future window", async () => {
      vi.mocked(downtimes.get).mockResolvedValue({
        data: { ...detail, schedule: weekly },
      } as never);
      const { wrapper } = await mountDetail();
      await wrapper.get('[data-test="downtime-detail-end-now"]').trigger("click");
      await flushPromises();
      expect(confirm()?.textContent).toContain("This downtime repeats.");
      expect(confirm()?.textContent).toContain("End now and stop future windows");
      wrapper.unmount();
    });

    it("says Cancel of a scheduled series stops every future window", async () => {
      vi.mocked(downtimes.get).mockResolvedValue({
        data: { ...detail, schedule: weekly, status: "scheduled", current_window: null },
      } as never);
      const { wrapper } = await mountDetail();
      await wrapper.get('[data-test="downtime-detail-cancel"]').trigger("click");
      await flushPromises();
      expect(confirm()?.textContent).toContain(
        "This downtime repeats. Cancelling it stops every future window.",
      );
      wrapper.unmount();
    });

    it("keeps the one-time End now text", async () => {
      vi.mocked(downtimes.get).mockResolvedValue({ data: detail } as never);
      const { wrapper } = await mountDetail();
      await wrapper.get('[data-test="downtime-detail-end-now"]').trigger("click");
      await flushPromises();
      expect(confirm()?.textContent).toContain("Notifications resume at once.");
      expect(confirm()?.textContent).not.toContain("This downtime repeats.");
      wrapper.unmount();
    });

    it("shows the real end after an early end, and labels the planned schedule", async () => {
      const endedAt = NOW_MICROS - HOUR_MICROS / 2;
      vi.mocked(downtimes.get).mockResolvedValue({
        data: { ...detail, status: "ended_early", current_window: null, cancelled_at: endedAt },
      } as never);
      const { wrapper } = await mountDetail();
      const stopped = wrapper.get('[data-test="downtime-detail-stopped-at"]');
      expect(stopped.text()).toContain("Ended early at");
      expect(stopped.text()).toContain(formatWindowTime(endedAt, "UTC"));
      expect(wrapper.text()).toContain("Planned schedule");
      wrapper.unmount();
    });
  });
});
