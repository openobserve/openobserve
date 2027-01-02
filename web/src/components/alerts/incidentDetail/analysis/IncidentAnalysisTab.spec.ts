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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { mount } from "@vue/test-utils";

const nav = vi.hoisted(() => ({ mapBuilt: true }));
vi.mock("@/components/alerts/incidentMap/useMapIncidentNav", () => ({
  useMapIncidentNav: () => nav,
}));

import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import type { IncidentWithAlerts } from "@/services/incidents";
import type { IncidentAnalysisState } from "../composables/useIncidentAnalysis";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import IncidentAnalysisTab from "./IncidentAnalysisTab.vue";

const openEvidence = vi.fn();
const AnalysisStub = defineComponent({
  name: "IncidentRCAAnalysis",
  inheritAttrs: false,
  emits: ["open-page", "open-report", "open-analysis"],
  setup(_props, { slots, expose }) {
    expose({ openEvidence });
    return () => h("div", [slots["view-switch"]?.(), slots.runbooks?.()]);
  },
});

const incident = (over: Record<string, unknown> = {}) =>
  ({
    id: "inc-1",
    title: "checkout latency",
    group_values: { service: "checkout", env: "prod" },
    triggers: [],
    alerts: [{ id: "a1", name: "checkout_p99", folder_id: "f1" }],
    ...over,
  }) as unknown as IncidentWithAlerts;

const mountTab = (props: Record<string, unknown> = {}, analysis: Record<string, unknown> = {}) =>
  mount(IncidentAnalysisTab, {
    props: {
      orgId: "default",
      view: "analysis",
      incident: incident(),
      analysis: { rca: {}, fromCase: null, ...analysis } as unknown as IncidentAnalysisState,
      live: { alertsNow: null } as unknown as IncidentLiveView,
      ...props,
    },
    global: {
      plugins: [i18n, store],
      stubs: {
        IncidentRCAAnalysis: AnalysisStub,
        RouterLink: { props: ["to"], template: "<a><slot /></a>" },
      },
    },
  });
const passed = (wrapper: ReturnType<typeof mountTab>) =>
  wrapper.findComponent(AnalysisStub).vm.$attrs;

describe("IncidentAnalysisTab", () => {
  beforeEach(() => {
    nav.mapBuilt = true;
    openEvidence.mockClear();
  });

  it("switches between the analysis and its report", async () => {
    const wrapper = mountTab();
    await wrapper.get('[data-test="incident-analysis-view-report"]').trigger("click");
    expect(wrapper.emitted("update:view")).toEqual([["report"]]);

    wrapper.findComponent(AnalysisStub).vm.$emit("open-analysis");
    expect(wrapper.emitted("update:view")?.at(-1)).toEqual(["analysis"]);
  });

  it("jumps from the verdict to the tab that holds the rest", () => {
    const wrapper = mountTab();
    const analysis = wrapper.findComponent(AnalysisStub);
    analysis.vm.$emit("open-page", "firings");
    analysis.vm.$emit("open-page", "service-map");
    expect(wrapper.emitted("open-tab")).toEqual([["alertTriggers"], ["serviceGraph"]]);
  });

  it("hands over the incident's own labels, without the service it already names", () => {
    const attrs = passed(mountTab());
    expect(attrs.dimensions).toHaveLength(1);
    expect(attrs.dimensions).toEqual([expect.objectContaining({ key: "env", value: "prod" })]);
    expect(attrs["service-map"]).toBe(true);
  });

  it("a case's analysis is not explained with this incident's labels or map", () => {
    const attrs = passed(mountTab({}, { fromCase: { id: "case-1", title: null, state: "ready" } }));
    expect(attrs.dimensions).toEqual([]);
    expect(attrs["service-map"]).toBe(false);
  });

  it("counts earlier incidents only when the server says which one this is", () => {
    expect(passed(mountTab())["seen-before"]).toBeNull();
    const repeat = mountTab({ incident: incident({ repeat: { position: 3 } }) });
    expect(passed(repeat)["seen-before"]).toBe(2);
  });

  it("shows the alert's runbook, or where to add one", () => {
    const without = mountTab();
    expect(without.find('[data-test="incident-runbooks-none"]').exists()).toBe(true);
    expect(without.get('[data-test="incident-runbooks-add"]').text()).toContain("checkout_p99");

    const alerts = [
      { id: "a1", name: "checkout_p99", runbook_url: "https://wiki.example.com/p99" },
    ];
    const linked = mountTab({ incident: incident({ alerts }) });
    expect(linked.findAll('[data-test="incident-runbook-row"]')).toHaveLength(1);
    expect(linked.find('[data-test="incident-runbooks-none"]').exists()).toBe(false);
  });

  it("shows the analysis view while there is no run, whatever the link asked for", async () => {
    const trigger = vi.fn();
    const wrapper = mountTab({ view: "report" }, { rca: { summary: null, trigger } });
    expect(passed(wrapper).view).toBe("analysis");

    const withRun = mountTab({ view: "report" }, { rca: { summary: { run_id: "r1" } } });
    expect(passed(withRun).view).toBe("report");
  });

  it("goes back to the analysis to show an evidence entry", async () => {
    const wrapper = mountTab({ view: "report" });
    await (wrapper.vm as unknown as { openEvidence: (n: number) => Promise<void> }).openEvidence(3);
    expect(wrapper.emitted("update:view")).toEqual([["analysis"]]);
    expect(openEvidence).toHaveBeenCalledWith(3);
  });
});
