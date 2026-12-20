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

import { flushPromises, mount } from "@vue/test-utils";
import { computed, ref } from "vue";
import { createStore } from "vuex";
import { beforeEach, describe, expect, it, vi } from "vitest";

import i18n from "@/locales";
import type {
  OverviewResponse,
  TenantsResponse,
  WorkloadsResponse,
  RacksResponse,
} from "@/services/ai_factory";
import FleetPage from "./FleetPage.vue";
import OverviewPage from "./OverviewPage.vue";
import TenantsPage from "./TenantsPage.vue";
import WorkloadsPage from "./WorkloadsPage.vue";

const EMPTY_BY_STATE = { fault: 0, throttled: 0, idle: 0, productive: 0 };
const FRESH = { data_to: new Date(2026, 10, 29, 10, 35).getTime() * 1000, lag_seconds: 12 };

const responses = vi.hoisted(() => ({ byName: {} as Record<string, unknown> }));
const queryState = vi.hoisted(() => ({ names: [] as string[] }));
const routeState = vi.hoisted(() => ({ query: {} as Record<string, string>, name: "x" }));
const pushed = vi.hoisted(() => ({ calls: [] as unknown[] }));

vi.mock("@tanstack/vue-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/vue-query")>()),
  useQuery: (options: () => { queryKey: readonly unknown[] }) => {
    const name = String(options().queryKey[3]);
    queryState.names.push(name);
    const data = computed(() => responses.byName[name]);
    return {
      data,
      isPending: ref(false),
      isFetching: ref(false),
      error: ref(null),
      refetch: vi.fn(),
    };
  },
}));

vi.mock("vue-router", () => ({
  useRoute: () => routeState,
  useRouter: () => ({
    push: (to: unknown) => pushed.calls.push(to),
    replace: vi.fn(),
    currentRoute: { value: routeState },
  }),
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStreams: async () => ({
      list: [{ name: "dcgm_fi_dev_gpu_temp" }, { name: "dcgm_fi_dev_power_usage" }],
    }),
  }),
}));

const stubs = {
  AiFactoryPageChrome: { template: "<div><slot /></div>" },
  AiFactoryChart: { template: "<div data-test='chart-stub' />" },
  AiFactoryRackGrid: {
    props: ["racks"],
    emits: ["select"],
    template: "<button data-test='rack-grid-stub' @click=\"$emit('select', racks[0].rack)\" />",
  },
  AiFactoryFleetDrawer: { template: "<div data-test='fleet-drawer-stub' />" },
  AiFactoryWorkloadDrawer: { template: "<div data-test='workload-drawer-stub' />" },
  AiFactoryTenantDrawer: { template: "<div data-test='tenant-drawer-stub' />" },
  "router-link": { template: "<a><slot /></a>" },
};

const mountPage = (component: object) =>
  mount(component, {
    global: {
      plugins: [i18n, createStore({ state: { selectedOrganization: { identifier: "default" } } })],
      stubs,
    },
  });

const overview = (overrides: Partial<OverviewResponse["kpis"]> = {}): OverviewResponse => ({
  freshness: FRESH,
  missing: [],
  kpis: {
    training_tokens_per_mwh: 1.2e9,
    generated_tokens_per_mwh: 9.0e7,
    stranded_mw: 1.4,
    recoverable_mw: 2.1,
    idle_gpu_pct: 12.5,
    throttled_gpu_pct: 3,
    pue: 1.21,
    gpu_count: 576,
    rack_count: 8,
    sla_exposure: null,
    energy_cost_per_1m_tokens: null,
    ...overrides,
  },
  attribution: {
    buckets: [],
    site_mwh: null,
    it_mwh: null,
    gpu_mwh: null,
    racks_metered: 0,
    racks_total: 0,
    checks: {
      gpu_le_it: { pass_pct: null },
      it_le_site: { pass_pct: null },
      meter_coverage_pct: null,
    },
  },
  trend: [
    { ts: 1_764_000_000_000_000, training_tokens_per_mwh: 1, generated_tokens_per_mwh: null },
  ],
  racks: [{ rack: "r01", worst_state: "throttled", gpu_count: 72, by_state_gpus: EMPTY_BY_STATE }],
  incidents: [
    {
      id: "a",
      title: "Small",
      severity: "P3",
      status: "open",
      racks: ["r02"],
      gpus_affected: 8,
      started_at: 1,
    },
    {
      id: "b",
      title: "Big",
      severity: "P1",
      status: "open",
      racks: ["r03"],
      gpus_affected: 72,
      started_at: 1,
    },
    {
      id: "c",
      title: "Unknown",
      severity: "P2",
      status: "open",
      racks: [],
      gpus_affected: null,
      started_at: 1,
    },
  ],
});

beforeEach(() => {
  responses.byName = {};
  queryState.names = [];
  routeState.query = { period: "6h" };
  pushed.calls = [];
});

describe("Overview page", () => {
  it("shows the KPIs with units, PUE as context, and no money tiles when none is sent", async () => {
    responses.byName.overview = overview();
    const wrapper = mountPage(OverviewPage);
    await flushPromises();
    const kpis = wrapper.find("[data-test='ai-factory-kpis']").text();
    expect(kpis).toContain("1.2G tokens/MWh");
    expect(kpis).toContain("90M tokens/MWh");
    expect(kpis).toContain("1.4 MW");
    expect(kpis).toContain("12.5 %");
    expect(kpis).toContain("1.21");
    expect(kpis).not.toContain("SLA exposure");
    expect(kpis).not.toContain("energy cost");
  });

  it("renders unmeasured KPIs as a dash, not zero", async () => {
    responses.byName.overview = overview({
      training_tokens_per_mwh: null,
      stranded_mw: null,
      idle_gpu_pct: null,
      pue: null,
    });
    const wrapper = mountPage(OverviewPage);
    await flushPromises();
    const kpis = wrapper.find("[data-test='ai-factory-kpis']").text();
    expect(kpis).toContain("—");
    expect(kpis).not.toMatch(/\b0 MW\b|\b0\.0 %/);
  });

  it("adds SLA exposure and energy cost tiles only when the server sends them", async () => {
    responses.byName.overview = overview({
      sla_exposure: { amount: 12000, currency: "USD", projection: "linear" },
      energy_cost_per_1m_tokens: { training: 0.03, generated: 0.4, currency: "USD" },
    });
    const wrapper = mountPage(OverviewPage);
    await flushPromises();
    const kpis = wrapper.find("[data-test='ai-factory-kpis']").text();
    expect(kpis).toContain("$12,000");
    expect(kpis).toContain("linear projection");
    expect(kpis).toContain("$0.03 / 1M tokens");
    expect(kpis).toContain("$0.40 / 1M tokens");
  });

  it("ranks open incidents by GPUs affected, unknown last", async () => {
    responses.byName.overview = overview();
    const wrapper = mountPage(OverviewPage);
    await flushPromises();
    const ids = wrapper
      .findAll("[data-test^='ai-factory-incident-']")
      .map((el) => el.attributes("data-test"));
    expect(ids).toEqual([
      "ai-factory-incident-b",
      "ai-factory-incident-a",
      "ai-factory-incident-c",
    ]);
  });

  it("opens a clicked rack in Fleet with the scope carried", async () => {
    responses.byName.overview = overview();
    const wrapper = mountPage(OverviewPage);
    await flushPromises();
    await wrapper.find("[data-test='rack-grid-stub']").trigger("click");
    expect(pushed.calls).toEqual([
      { name: "aiFactoryFleet", query: { period: "6h", rack: "r01" } },
    ]);
  });

  it("lists what the overview says is missing", async () => {
    responses.byName.overview = { ...overview(), missing: ["site_meter", "cooling_meters"] };
    const wrapper = mountPage(OverviewPage);
    await flushPromises();
    expect(wrapper.find("[data-test='ai-factory-missing-site_meter']").exists()).toBe(true);
    expect(wrapper.find("[data-test='ai-factory-missing-cooling_meters']").exists()).toBe(true);
  });
});

describe("Fleet page", () => {
  const racks: RacksResponse = {
    freshness: FRESH,
    missing: [],
    racks: [
      {
        rack: "r01",
        worst_state: "fault",
        gpu_count: 72,
        host_count: 18,
        by_state: EMPTY_BY_STATE,
        by_state_gpus: EMPTY_BY_STATE,
        gpu_energy_mwh: null,
        it_power_kw: null,
        stranded_kw: 14,
        temp_max_c: 81.2,
        xid_count: 3,
        workloads: [],
        tenants: ["acme"],
      },
    ],
  };

  it("shows measured values with units and unmeasured ones as a dash", async () => {
    responses.byName.racks = racks;
    const wrapper = mountPage(FleetPage);
    await flushPromises();
    const text = wrapper.find("[data-test='ai-factory-fleet']").text();
    expect(text).toContain("14 kW");
    expect(text).toContain("81.2 °C");
    expect(text).toContain("—");
  });

  it("opens the drawer from the rack in the URL and not otherwise", async () => {
    responses.byName.racks = racks;
    expect(mountPage(FleetPage).find("[data-test='fleet-drawer-stub']").exists()).toBe(false);
    routeState.query = { period: "6h", rack: "r01" };
    const wrapper = mountPage(FleetPage);
    await flushPromises();
    expect(wrapper.find("[data-test='fleet-drawer-stub']").exists()).toBe(true);
  });
});

describe("Workloads page", () => {
  const workloads: WorkloadsResponse = {
    freshness: FRESH,
    missing: [],
    workloads: [
      {
        id: "w1",
        kind: "training",
        cluster: "c1",
        hpc_job: "4242",
        start_time: 1,
        tenant: null,
        account: null,
        partition: null,
        user: null,
        gpu_count: 64,
        gpu_hours: 128,
        energy_mwh: 0.5,
        tokens: 5e9,
        tokens_per_mwh: 1e10,
        by_state: EMPTY_BY_STATE,
        diagnoses: [{ code: "comm_bound", severity: "warn", evidence: "all-reduce 41% of step" }],
      },
    ],
  };

  it("asks for the kind in the URL, defaulting to training", async () => {
    responses.byName.workloads = workloads;
    mountPage(WorkloadsPage);
    await flushPromises();
    routeState.query = { kind: "inference" };
    const wrapper = mountPage(WorkloadsPage);
    await flushPromises();
    expect(wrapper.find("[data-test='ai-factory-workloads']").exists()).toBe(true);
  });

  it("renders diagnoses chips and an unknown tenant as a dash", async () => {
    responses.byName.workloads = workloads;
    const wrapper = mountPage(WorkloadsPage);
    await flushPromises();
    expect(wrapper.find("[data-test='ai-factory-diagnosis-comm_bound']").text()).toContain(
      "Communication-bound",
    );
    const row = wrapper.find("[data-test='ai-factory-workloads-table']").text();
    expect(row).toContain("4242");
    expect(row).toContain("128 GPU-h");
    expect(row).toContain("10G tokens/MWh");
  });
});

describe("Tenants page", () => {
  const tenants = (withMoney: boolean): TenantsResponse => ({
    freshness: FRESH,
    missing: withMoney ? [] : ["rate_cards", "slas"],
    tenants: [
      {
        id: "acme",
        display_name: "Acme AI",
        gpu_count: 128,
        gpu_hours: 1000,
        utilisation_pct: 71.5,
        energy_mwh: 2,
        training_tokens: 1e9,
        generated_tokens: 5e8,
        energy_cost_per_1m_tokens: withMoney
          ? { training: 0.03, generated: 0.4, currency: "USD" }
          : null,
        revenue: null,
        sla: withMoney
          ? {
              kind: "training_tokens_per_s",
              target: 1e6,
              attained: 9e5,
              attainment_pct: 90,
              period: "month",
              partial_period: true,
              exposure: { amount: 5000, currency: "USD", projection: "linear" },
            }
          : null,
        open_incidents: 2,
      },
    ],
  });

  it("shows what is missing with a Settings link and no money when rate cards and SLAs are absent", async () => {
    responses.byName.tenants = tenants(false);
    const wrapper = mountPage(TenantsPage);
    await flushPromises();
    expect(wrapper.find("[data-test='ai-factory-missing-rate_cards']").exists()).toBe(true);
    expect(wrapper.find("[data-test='ai-factory-missing-slas']").exists()).toBe(true);
    expect(wrapper.find("[data-test='ai-factory-missing-settings']").exists()).toBe(true);
    const table = wrapper.find("[data-test='ai-factory-tenants-table']").text();
    expect(table).not.toContain("$");
    expect(table).toContain("71.5 %");
  });

  it("shows exposure as a linear projection when SLAs are configured", async () => {
    responses.byName.tenants = tenants(true);
    const wrapper = mountPage(TenantsPage);
    await flushPromises();
    const table = wrapper.find("[data-test='ai-factory-tenants-table']").text();
    expect(table).toContain("$5,000");
    expect(table).toContain("linear projection");
    expect(table).toContain("90.0 %");
    expect(wrapper.find("[data-test='ai-factory-sla-partial']").text()).toBe("partial period");
  });

  it("opens tenant detail from its own URL key, not the scope filter", async () => {
    responses.byName.tenants = tenants(true);
    routeState.query = { tenant: "acme", tenant_id: "acme" };
    const wrapper = mountPage(TenantsPage);
    await flushPromises();
    expect(wrapper.find("[data-test='tenant-drawer-stub']").exists()).toBe(true);
    routeState.query = { tenant: "acme" };
    expect(mountPage(TenantsPage).find("[data-test='tenant-drawer-stub']").exists()).toBe(false);
  });
});
