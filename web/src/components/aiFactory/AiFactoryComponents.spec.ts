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

import { mount } from "@vue/test-utils";
import { ref } from "vue";
import { createStore } from "vuex";
import { describe, expect, it, vi } from "vitest";

import i18n from "@/locales";
import type { AttributionResponse, IncidentImpactResponse } from "@/services/ai_factory";
import AiFactoryDashboardLinks from "./AiFactoryDashboardLinks.vue";
import AiFactoryDiagnosisChips from "./AiFactoryDiagnosisChips.vue";
import AiFactoryImpactCard from "./AiFactoryImpactCard.vue";
import AiFactoryMissing from "./AiFactoryMissing.vue";
import AiFactoryPowerAttribution from "./AiFactoryPowerAttribution.vue";

const impactData = ref<IncidentImpactResponse | undefined>(undefined);
const useQueryMock = vi.fn();

vi.mock("@tanstack/vue-query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/vue-query")>()),
  useQuery: (options: () => unknown) => {
    useQueryMock(options());
    return { data: impactData, isPending: ref(false), error: ref(null) };
  },
}));

const pushMock = vi.hoisted(() => vi.fn());

vi.mock("vue-router", () => ({
  useRoute: () => ({ query: { period: "6h" }, name: "aiFactoryOverview" }),
  useRouter: () => ({ push: pushMock }),
}));

const storeWith = (features: Record<string, string>) =>
  createStore({
    state: {
      zoConfig: { features },
      selectedOrganization: { identifier: "default" },
    },
  });

const impact = (overrides: Partial<IncidentImpactResponse> = {}): IncidentImpactResponse => ({
  incident_id: "i1",
  window: { start: 1, end: 2 },
  covered: { start: 1, end: 2 },
  freshness: { data_to: new Date(2026, 10, 29, 10, 35).getTime() * 1000, lag_seconds: 10 },
  racks: ["r03"],
  hosts: ["h12"],
  gpus_affected: 72,
  workloads: [
    {
      id: "w1",
      kind: "training",
      cluster: "pod2b",
      hpc_job: "41490",
      tenant: "acme",
      baseline_tokens_per_s: 1_000_000,
      during_tokens_per_s: 600_000,
      deficit_pct: 40,
    },
  ],
  tenants: [{ id: "acme", display_name: "Acme AI", sla_exposure: null }],
  throttled_fault_energy_mwh: 0.4,
  notes: ["multi_rack_first_row_only", "comparison_not_loss", "energy_upper_bound", "future_code"],
  missing: [],
  ...overrides,
});

describe("AiFactoryMissing", () => {
  const mountMissing = (missing: string[]) =>
    mount(AiFactoryMissing, {
      props: { missing },
      global: {
        plugins: [i18n],
        stubs: { "router-link": { template: "<a data-test='stub-link'><slot /></a>" } },
      },
    });

  it("renders nothing when nothing is missing", () => {
    expect(mountMissing([]).find("[data-test='ai-factory-missing']").exists()).toBe(false);
  });

  it("says what is missing, links to Settings, and names unknown codes verbatim", () => {
    const wrapper = mountMissing(["rate_cards", "slas", "mystery"]);
    expect(wrapper.find("[data-test='ai-factory-missing-rate_cards']").text()).toContain(
      "No rate cards",
    );
    expect(wrapper.find("[data-test='ai-factory-missing-slas']").text()).toContain("No SLAs");
    expect(wrapper.find("[data-test='ai-factory-missing-mystery']").text()).toContain("mystery");
    expect(wrapper.find("[data-test='ai-factory-missing-settings']").exists()).toBe(true);
  });

  it("has a sentence for every code the backend sends", () => {
    const codes = [
      "pue",
      "site_readings",
      "cooling_readings",
      "rollup",
      "rack_power",
      "rack_power_partial",
      "tap_meters",
      "tenants",
      "gpu_energy",
    ];
    const wrapper = mountMissing(codes);
    for (const code of codes) {
      expect(wrapper.find(`[data-test='ai-factory-missing-${code}']`).text()).not.toContain(
        "Not measured:",
      );
    }
  });

  it("can hide the Settings link on the Settings page", () => {
    const wrapper = mount(AiFactoryMissing, {
      props: { missing: ["slas"], hideLink: true },
      global: { plugins: [i18n] },
    });
    expect(wrapper.find("[data-test='ai-factory-missing-settings']").exists()).toBe(false);
  });
});

describe("AiFactoryDiagnosisChips", () => {
  it("renders one chip per diagnosis and an explicit none state", () => {
    const wrapper = mount(AiFactoryDiagnosisChips, {
      props: {
        diagnoses: [
          { code: "throttled", severity: "critical", evidence: "31% of GPU-minutes throttled" },
          { code: "kv_cache_pressure", severity: "warn", evidence: "KV cache at 96%" },
          { code: "queueing", severity: "warn", evidence: "12 requests waiting" },
        ],
      },
      global: { plugins: [i18n] },
    });
    expect(wrapper.find("[data-test='ai-factory-diagnosis-throttled']").text()).toContain(
      "Throttled",
    );
    expect(wrapper.find("[data-test='ai-factory-diagnosis-kv_cache_pressure']").text()).toContain(
      "KV-cache pressure",
    );
    expect(wrapper.find("[data-test='ai-factory-diagnosis-queueing']").text()).toContain(
      "Requests queueing",
    );
    const empty = mount(AiFactoryDiagnosisChips, {
      props: { diagnoses: [] },
      global: { plugins: [i18n] },
    });
    expect(empty.text()).toContain("No diagnoses");
  });
});

describe("AiFactoryPowerAttribution", () => {
  const attribution = (): AttributionResponse => ({
    freshness: { data_to: 1, lag_seconds: 1 },
    missing: ["site_meter"],
    buckets: [
      { key: "cooling", mwh: 1.2, measured: true },
      { key: "other_facility", mwh: null, measured: false },
      { key: "non_gpu_it", mwh: 1, measured: true },
      { key: "gpu_productive", mwh: 5, measured: true },
      { key: "gpu_throttled", mwh: 0.5, measured: true },
      { key: "gpu_idle", mwh: 0.4, measured: true },
      { key: "gpu_fault", mwh: 0, measured: true },
    ],
    site_mwh: null,
    it_mwh: 8.1,
    gpu_mwh: 6.9,
    racks_metered: 6,
    racks_total: 15,
    checks: {
      gpu_le_it: { pass_pct: 97.2, failing_racks: ["r07"] },
      it_le_site: { pass_pct: null },
      meter_coverage_pct: 99.5,
    },
    stranded_mw: 1.4,
    recoverable_mw: 2.1,
  });

  const mountAttribution = () =>
    mount(AiFactoryPowerAttribution, {
      props: { attribution: attribution() },
      global: { plugins: [i18n] },
    });

  it("shows an unmeasured bucket as not measured, never as 0 MWh", () => {
    const text = mountAttribution()
      .find("[data-test='ai-factory-attribution-bucket-other_facility']")
      .text();
    expect(text).toContain("not measured");
    expect(text).not.toContain("0 MWh");
  });

  it("draws no bar segment for an unmeasured bucket", () => {
    const wrapper = mountAttribution();
    expect(
      wrapper.find("[data-test='ai-factory-attribution-segment-other_facility']").exists(),
    ).toBe(false);
    expect(wrapper.find("[data-test='ai-factory-attribution-segment-cooling']").exists()).toBe(
      true,
    );
  });

  it("shows the unmeasured site total as a dash with units on measured totals", () => {
    const text = mountAttribution().text();
    expect(text).toContain("8.1 MWh");
    expect(text).toContain("6.9 MWh");
    expect(text).toContain("—");
  });

  it("says how many GPU racks are metered", () => {
    expect(mountAttribution().find("[data-test='ai-factory-attribution-racks']").text()).toBe(
      "Racks metered: 6 of 15",
    );
  });

  it("reports each check, failing racks, and an unmeasured check as such", () => {
    const wrapper = mountAttribution();
    expect(wrapper.find("[data-test='ai-factory-check-gpu_le_it']").text()).toContain("check");
    expect(wrapper.find("[data-test='ai-factory-check-meter_coverage']").text()).toContain("pass");
    expect(wrapper.find("[data-test='ai-factory-check-it_le_site']").text()).toContain(
      "not measured",
    );
    expect(wrapper.find("[data-test='ai-factory-check-failing-racks']").text()).toContain("r07");
  });
});

describe("AiFactoryImpactCard", () => {
  const mountCard = (features: Record<string, string>) =>
    mount(AiFactoryImpactCard, {
      props: { incidentId: "i1" },
      global: {
        plugins: [i18n, storeWith(features)],
        stubs: { OButton: { template: "<button><slot /></button>" } },
      },
    });

  it("renders nothing and does not query when the feature is not licensed", () => {
    impactData.value = impact();
    useQueryMock.mockClear();
    const wrapper = mountCard({ ai_factory: "locked" });
    expect(wrapper.find("[data-test='ai-factory-impact-card']").exists()).toBe(false);
    expect(useQueryMock.mock.calls[0][0]).toMatchObject({ enabled: false });
  });

  it("renders nothing on a build that does not name the feature", () => {
    impactData.value = impact();
    expect(mountCard({}).find("[data-test='ai-factory-impact-card']").exists()).toBe(false);
  });

  it("shows blast radius, labelled comparison and upper bound, and unattributed exposure", () => {
    impactData.value = impact();
    const wrapper = mountCard({ ai_factory: "enabled" });
    expect(wrapper.find("[data-test='ai-factory-impact-blast']").text()).toContain("r03");
    expect(wrapper.find("[data-test='ai-factory-impact-blast']").text()).toContain("72");
    expect(wrapper.find("[data-test='ai-factory-impact-workloads']").text()).toContain(
      "not a loss",
    );
    expect(wrapper.find("[data-test='ai-factory-impact-workloads']").text()).toContain("41490");
    expect(wrapper.find("[data-test='ai-factory-impact-workloads']").text()).not.toContain("w1");
    expect(wrapper.find("[data-test='ai-factory-impact-energy']").text()).toContain("upper bound");
    expect(wrapper.find("[data-test='ai-factory-impact-energy']").text()).toContain("0.4 MWh");
    expect(wrapper.find("[data-test='ai-factory-impact-tenants']").text()).toContain(
      "not attributed to this incident",
    );
    expect(wrapper.find("[data-test='ai-factory-impact-tenants']").text()).toContain("—");
  });

  it("opens Fleet on the window the impact card measured", async () => {
    impactData.value = impact({ window: { start: 1_000, end: 9_000 } });
    pushMock.mockClear();
    await mountCard({ ai_factory: "enabled" }).find("button").trigger("click");
    expect(pushMock).toHaveBeenCalledWith({
      name: "aiFactoryFleet",
      query: { from: "1000", to: "9000" },
    });
  });

  it("renders known notes codes as fixed sentences and skips unknown codes", () => {
    impactData.value = impact();
    const wrapper = mountCard({ ai_factory: "enabled" });
    const notes = wrapper.find("[data-test='ai-factory-impact-notes']");
    expect(notes.findAll("li")).toHaveLength(3);
    expect(
      wrapper.find("[data-test='ai-factory-impact-note-multi_rack_first_row_only']").text(),
    ).toContain("several racks at once");
    expect(notes.text()).not.toContain("future_code");
  });

  it("says when the incident's hosts were capped", () => {
    impactData.value = impact({ notes: ["hosts_truncated"] });
    const wrapper = mountCard({ ai_factory: "enabled" });
    expect(wrapper.find("[data-test='ai-factory-impact-note-hosts_truncated']").text()).toContain(
      "first 10 hosts",
    );
  });

  it("says when only part of the incident window was read", () => {
    impactData.value = impact({ notes: ["window_truncated"] });
    const wrapper = mountCard({ ai_factory: "enabled" });
    expect(wrapper.find("[data-test='ai-factory-impact-note-window_truncated']").text()).toContain(
      "Only part of this incident's window",
    );
  });

  it("says when a read of the incident's hosts failed", () => {
    impactData.value = impact({ missing: ["host_reads"] });
    const wrapper = mountCard({ ai_factory: "enabled" });
    expect(wrapper.find("[data-test='ai-factory-missing-host_reads']").exists()).toBe(true);
  });

  it("renders nothing for an incident that names no factory racks or hosts", () => {
    impactData.value = impact({ racks: [], hosts: [], workloads: [], tenants: [], notes: [] });
    const wrapper = mountCard({ ai_factory: "enabled" });
    expect(wrapper.find("[data-test='ai-factory-impact-card']").exists()).toBe(false);
  });
});

describe("AiFactoryDashboardLinks", () => {
  const to = { name: "aiFactoryComputeTrays", query: { "var-hostname": "h1" } };

  it("renders nothing without items", () => {
    const wrapper = mount(AiFactoryDashboardLinks, {
      props: { items: [] },
      global: { plugins: [i18n] },
    });
    expect(wrapper.find("[data-test='ai-factory-dashboard-links']").exists()).toBe(false);
  });

  it("labels each button with its tab and opens the location it was given", async () => {
    const wrapper = mount(AiFactoryDashboardLinks, {
      props: { items: [{ key: "computeTrays", label: "aiFactory.tabs.computeTrays", to }] },
      global: { plugins: [i18n] },
    });
    const button = wrapper.find("[data-test='ai-factory-dashboard-link-computeTrays']");
    expect(button.text()).toBe("Compute Trays");
    await button.trigger("click");
    expect(pushMock).toHaveBeenCalledWith(to);
  });
});
