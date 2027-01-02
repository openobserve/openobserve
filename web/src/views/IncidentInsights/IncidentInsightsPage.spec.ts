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

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { createMemoryHistory, createRouter, type Router } from "vue-router";
import { createStore } from "vuex";
import i18n from "@/locales";
import type * as NoisyAlertsModule from "@/composables/useNoisyAlerts";
import incidentInsights, { type IncidentInsights } from "@/services/incidentInsights";
import oncallService from "@/services/oncall";
import { withQueryClient } from "@/test/unit/helpers/queryClient";
import type { NoisyAlert } from "@/utils/incidents/noisyAlerts";
import IncidentInsightsPage from "./IncidentInsightsPage.vue";

vi.mock("@/services/incidentInsights", () => ({ default: { insights: vi.fn(), labels: vi.fn() } }));
vi.mock("@/services/oncall", async (original) => {
  const actual = await original<typeof import("@/services/oncall")>();
  return { ...actual, default: { ...actual.default, analyticsDeliveries: vi.fn() } };
});

const noisy = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@/composables/useNoisyAlerts", () => ({ useNoisyAlerts: () => noisy.current }));
const noisyReading = (over: Record<string, unknown> = {}) => {
  const reading = {
    enabled: true,
    loading: false,
    refused: false,
    failed: false,
    hasRun: true,
    byAlertId: new Map<string, NoisyAlert>(),
    ...over,
  };
  const refs = Object.fromEntries(Object.entries(reading).map(([key, value]) => [key, ref(value)]));
  return { ...refs, retry: vi.fn() } as unknown as ReturnType<
    typeof NoisyAlertsModule.useNoisyAlerts
  >;
};

const report = (over: Partial<IncidentInsights> = {}): IncidentInsights => ({
  from: 100,
  to: 200,
  open: {
    total: 13,
    unowned: 5,
    acknowledged: 3,
    by_severity: { P1: 4, P2: 9 },
    by_ai: { root_cause: 8, inconclusive: 2, failed: 1, running: 2, not_run: 0 },
    by_alert: [{ alert_id: "a", alert_name: "Disk full", count: 3 }],
    by_cluster: [{ cluster: "prod", count: 6 }],
    longest: [{ id: "inc1", title: "Slow writes", severity: "P1", created_at: 1 }],
  },
  new_per_day: Array.from({ length: 7 }, (_, i) => ({ day_start: i * 86_400_000_000, count: i })),
  resolved: { total: 10, automatic: 6, by_person: 3, not_recorded: 1 },
  ...over,
});

const PAGE = { template: "<div />" };
const status = (code: number, data: unknown = {}) => ({ response: { status: code, data } });

describe("IncidentInsightsPage", () => {
  let router: Router;
  let wrapper: VueWrapper;
  const sel = (name: string) => `[data-test="incident-insights-${name}"]`;

  const mountPage = async (query: Record<string, string> = {}, oncall = true) => {
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/insights", name: "incidentInsights", component: PAGE },
        { path: "/list", name: "incidentList", component: PAGE },
        { path: "/incident/:id", name: "incidentDetail", component: PAGE },
        { path: "/calibration", name: "alertCalibration", component: PAGE },
      ],
    });
    await router.push({ name: "incidentInsights", query });
    wrapper = mount(IncidentInsightsPage, {
      global: {
        plugins: [
          i18n,
          router,
          withQueryClient(),
          createStore({
            state: {
              theme: "light",
              selectedOrganization: { identifier: "acme" },
              zoConfig: { oncall_enabled: oncall },
            },
          }),
        ],
        stubs: {
          IncidentSectionTabs: true,
          AiFactoryChart: { props: ["label"], template: "<div :aria-label='label' />" },
        },
      },
    });
    await flushPromises();
    await flushPromises();
  };

  beforeEach(() => {
    noisy.current = noisyReading();
    vi.mocked(incidentInsights.insights)
      .mockReset()
      .mockResolvedValue({ data: report() } as never);
    vi.mocked(incidentInsights.labels)
      .mockReset()
      .mockResolvedValue({
        data: { labels: [{ key: "k8s-cluster", value: "prod", count: 6 }], cut: false },
      } as never);
    vi.mocked(oncallService.analyticsDeliveries)
      .mockReset()
      .mockResolvedValue({ data: { pages: 20, delivered: 18, not_recorded: 0 } } as never);
  });

  it("opens the list from a tile with that tile's filters only", async () => {
    await mountPage({ days: "30" });

    await wrapper.get(sel("tile-p1")).trigger("click");
    await flushPromises();

    expect(router.currentRoute.value).toMatchObject({
      name: "incidentList",
      query: { org_identifier: "acme", status: "active", severity: "P1" },
    });
    expect(router.currentRoute.value.query).not.toHaveProperty("days");
  });

  it("links the rows of each card to what they count", async () => {
    await mountPage();
    const query = (test: string) =>
      new URL(wrapper.get(sel(test)).attributes("href")!, "http://x").searchParams;

    expect(query("severity-row-P2").get("severity")).toBe("P2");
    expect(query("ai-row-failed").get("ai")).toBe("failed");
    expect(query("alerts-row").get("alert")).toBe("a");
    expect(query("alerts-row").get("alert_name")).toBe("Disk full");
    expect(query("clusters-row").get("labels")).toBe('{"k8s-cluster":["prod"]}');
    expect(wrapper.get(sel("longest-row")).attributes("href")).toContain("/incident/inc1");
    expect(wrapper.get(sel("severity-row-P2")).attributes("aria-label")).toBe(
      "P2 · High, 9, 69%. Open in the list",
    );
  });

  it("keeps the range in the URL and reads the numbers of that range", async () => {
    await mountPage({ days: "90" });

    expect(incidentInsights.insights).toHaveBeenCalledWith("acme", 90);
    expect(wrapper.get(sel("range")).text()).toContain("Past 90 days");
    expect(wrapper.get(sel("new")).text()).toContain("New incidents per week");

    wrapper.findComponent({ name: "InsightRangePicker" }).vm.$emit("update:modelValue", 30);
    await flushPromises();
    expect(router.currentRoute.value.query).toEqual({ days: "30" });

    wrapper.findComponent({ name: "InsightRangePicker" }).vm.$emit("update:modelValue", 7);
    await flushPromises();
    expect(router.currentRoute.value.query).toEqual({});
  });

  it("keeps the open counts while the trends of a new range load", async () => {
    await mountPage();
    vi.mocked(incidentInsights.insights).mockReturnValue(new Promise(() => {}) as never);

    await router.replace({ query: { days: "30" } });
    await flushPromises();

    expect(wrapper.get(sel("tile-open")).text()).toContain("13");
    expect(wrapper.find(sel("severity-row-P1")).exists()).toBe(true);
    expect(wrapper.find(sel("new-loading")).exists()).toBe(true);
    expect(wrapper.find(sel("resolved-loading")).exists()).toBe(true);
    expect(wrapper.get(sel("tile-resolved")).text()).toContain("—");
  });

  it("lists the new incidents as a table for readers who cannot see the chart", async () => {
    await mountPage();

    expect(wrapper.findAll(`${sel("new-table")} tbody tr`)).toHaveLength(7);
    expect(wrapper.get(sel("new-table")).attributes("aria-label")).toBe(
      "21 new incidents in 7 days",
    );
  });

  describe("pages delivered", () => {
    it("asks for the same window as the insights", async () => {
      await mountPage();

      expect(oncallService.analyticsDeliveries).toHaveBeenCalledWith({
        org_identifier: "acme",
        from: 100,
        to: 200,
      });
      expect(wrapper.get(sel("tile-pages")).text()).toContain("18");
    });

    it("asks for nothing and shows no tile while on-call is off", async () => {
      await mountPage({}, false);

      expect(oncallService.analyticsDeliveries).not.toHaveBeenCalled();
      expect(wrapper.find(sel("tile-pages")).exists()).toBe(false);
      expect(wrapper.find(sel("tile-resolved")).exists()).toBe(true);
    });

    it("leaves the tile out for a refused user and says so when the read fails", async () => {
      vi.mocked(oncallService.analyticsDeliveries).mockRejectedValue(status(403));
      await mountPage();
      expect(wrapper.find(sel("tile-pages")).exists()).toBe(false);

      vi.mocked(oncallService.analyticsDeliveries).mockRejectedValue(status(500));
      await mountPage();
      expect(wrapper.get(sel("tile-pages")).text()).toContain("The pages could not be read");
    });
  });

  describe("when the page cannot be read", () => {
    it("offers a retry that loads it", async () => {
      vi.mocked(incidentInsights.insights).mockRejectedValueOnce(status(500));
      await mountPage();
      expect(wrapper.find(sel("tiles")).exists()).toBe(false);

      await wrapper.get(`${sel("error")} button`).trigger("click");
      await flushPromises();

      expect(wrapper.find(sel("error")).exists()).toBe(false);
      expect(wrapper.find(sel("tile-open")).exists()).toBe(true);
    });

    it("tells a refused role from a missing license", async () => {
      vi.mocked(incidentInsights.insights).mockRejectedValue(status(403));
      await mountPage();
      expect(wrapper.find(sel("forbidden")).exists()).toBe(true);

      vi.mocked(incidentInsights.insights).mockRejectedValue(
        status(403, { code: 40001, error_detail: "incidents" }),
      );
      await mountPage();
      expect(wrapper.find(sel("locked")).exists()).toBe(true);
      expect(wrapper.find(sel("forbidden")).exists()).toBe(false);
    });

    it("keeps the last numbers and says they are old when a refresh fails", async () => {
      await mountPage();
      vi.mocked(incidentInsights.insights).mockRejectedValue(status(500));

      await wrapper.get(sel("refresh")).trigger("click");
      await flushPromises();

      expect(wrapper.find(sel("stale")).exists()).toBe(true);
      expect(wrapper.get(sel("tile-open")).text()).toContain("13");
    });
  });

  it("explains each empty card", async () => {
    const none = {
      total: 0,
      unowned: 0,
      acknowledged: 0,
      by_severity: {},
      by_ai: { root_cause: 0, inconclusive: 0, failed: 0, running: 0, not_run: 0 },
      by_alert: [],
      by_cluster: [],
      longest: [],
    };
    vi.mocked(incidentInsights.insights).mockResolvedValue({
      data: report({
        open: none,
        new_per_day: [],
        resolved: { total: 0, automatic: 0, by_person: 0, not_recorded: 0 },
      }),
    } as never);
    await mountPage();

    for (const card of ["severity", "ai", "alerts", "clusters", "longest"]) {
      expect(wrapper.get(sel(`${card}-empty`)).text()).toBe("No open incidents.");
    }
    expect(wrapper.find(sel("new-empty")).exists()).toBe(true);
    expect(wrapper.find(sel("resolved-empty")).exists()).toBe(true);
    expect(incidentInsights.labels).not.toHaveBeenCalled();
  });

  describe("noisy alerts", () => {
    it("opens the recurring incidents of an alert and says why it is noisy", async () => {
      noisy.current = noisyReading({
        byAlertId: new Map([
          ["a", { alertId: "a", alertName: "Disk full", patterns: ["short_blips"] }],
        ]),
      });
      await mountPage();

      const row = wrapper.get(sel("noisy-row"));
      expect(row.text()).toContain(i18n.global.t("alertCalibration.noisePattern.shortBlips"));
      const params = new URL(row.attributes("href")!, "http://x").searchParams;
      expect([params.get("view"), params.get("alert"), params.get("alert_name")]).toEqual([
        "recurring",
        "a",
        "Disk full",
      ]);
    });

    it("leaves the card out when calibration is off", async () => {
      noisy.current = noisyReading({ enabled: false });
      await mountPage();

      expect(wrapper.find(sel("noisy")).exists()).toBe(false);
    });

    it.each([
      [{ hasRun: false }, "Alert calibration has not run yet."],
      [{}, "The latest calibration run found no noisy alerts."],
      [{ refused: true }, "You don't have access to Alert calibration."],
    ])("says why it is empty for %j", async (reading, text) => {
      noisy.current = noisyReading(reading);
      await mountPage();

      expect(wrapper.get(sel("noisy-empty")).text()).toBe(text);
    });

    it("offers a retry when the findings could not be loaded", async () => {
      const reading = noisyReading({ failed: true });
      noisy.current = reading;
      await mountPage();

      await wrapper.get(`${sel("noisy-error")} button`).trigger("click");

      expect(reading.retry).toHaveBeenCalled();
    });
  });
});
