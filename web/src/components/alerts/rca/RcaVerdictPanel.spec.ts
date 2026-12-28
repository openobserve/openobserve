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

import { describe, expect, it } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { RCA_T0, rcaRunSummary, sec } from "@/test/unit/fixtures/rcaThread";
import RcaVerdictPanel from "./RcaVerdictPanel.vue";

const mountPanel = (props: Record<string, unknown> = {}) =>
  mount(RcaVerdictPanel, {
    props: { summary: rcaRunSummary(), ...props },
    global: { plugins: [i18n, store] },
  });
const byTest = (wrapper: VueWrapper, id: string) => wrapper.find(`[data-test="${id}"]`);
const value = (wrapper: VueWrapper, id: string) =>
  byTest(wrapper, id).get('[data-test="rca-fact-value"]').text();

describe("RcaVerdictPanel", () => {
  it("names the suspect change with its time in the app's zone, or says none was named", async () => {
    const base = rcaRunSummary();
    const change = {
      kind: "deploy" as const,
      reference: "4f2c1e",
      occurred_at: RCA_T0,
      shown_state: "not_read" as const,
    };
    const wrapper = mountPanel({
      summary: { ...base, card: { ...base.card, suspect_change: change } },
      timezone: "Asia/Kolkata",
    });
    expect(value(wrapper, "rca-fact-suspect")).toBe("Deploy · Oct 9, 14:23 GMT+5:30");
    expect(byTest(wrapper, "rca-fact-suspect").text()).toContain("4f2c1e (diff not read)");

    await wrapper.setProps({
      summary: { ...base, card: { ...base.card, suspect_change: undefined } },
    });
    expect(value(wrapper, "rca-fact-suspect")).toBe("None named");
  });

  it("shows the live alert state only when it is known", async () => {
    const wrapper = mountPanel();
    expect(byTest(wrapper, "rca-fact-now").exists()).toBe(false);

    await wrapper.setProps({
      alertsNow: { firing: 1, quiet: 1, unknown: 0, total: 2, lastFiring: RCA_T0 },
    });
    expect(value(wrapper, "rca-fact-now")).toBe("1 of 2 alerts firing now");
  });

  it("says what the agent's paging advice means, and hides it when it gave none", async () => {
    const verdict = (action: string) => ({
      impactedServices: [],
      proposedActions: [],
      pageRecommendation: { action, reason: "Exposure needs review." },
    });
    const wrapper = mountPanel({ verdictDetails: verdict("page") });
    expect(byTest(wrapper, "rca-verdict-page").text()).toContain("wake the on-call team");
    await wrapper.setProps({ verdictDetails: verdict("downgrade") });
    expect(value(wrapper, "rca-verdict-page")).toBe("Downgrade");
    await wrapper.setProps({ verdictDetails: verdict("suppress") });
    expect(byTest(wrapper, "rca-verdict-page").text()).toContain("tell nobody");
    await wrapper.setProps({ verdictDetails: null });
    expect(byTest(wrapper, "rca-verdict-page").exists()).toBe(false);
  });

  it("links the affected services to the service map only when the page has one", async () => {
    const verdictDetails = { impactedServices: ["checkout"], proposedActions: [] };
    const wrapper = mountPanel({ verdictDetails });
    expect(value(wrapper, "rca-fact-impact")).toBe("checkout");
    expect(byTest(wrapper, "rca-fact-open-service-map").exists()).toBe(false);

    await wrapper.setProps({ serviceMap: true });
    await byTest(wrapper, "rca-fact-open-service-map").trigger("click");
    expect(wrapper.emitted("jump")).toEqual([["service-map"]]);
  });

  it("counts lead to their part; an empty part has none, and repeats show only when known", async () => {
    const summary = { ...rcaRunSummary(), blind_spots: [] };
    const firingScope = { firings: 11, alerts: 2, firstAt: RCA_T0, lastAt: RCA_T0 + sec(60) };
    const wrapper = mountPanel({ summary, firingScope });

    expect(byTest(wrapper, "rca-jump-blind-spots").exists()).toBe(false);
    expect(byTest(wrapper, "rca-jump-firings").text()).toBe("11 firings · 2 alerts");
    for (const target of ["evidence", "hypotheses", "events", "firings"]) {
      await byTest(wrapper, `rca-jump-${target}`).trigger("click");
    }
    expect(wrapper.emitted("jump")).toEqual([
      ["evidence"],
      ["hypotheses"],
      ["events"],
      ["firings"],
    ]);

    await wrapper.setProps({ seenBefore: 0 });
    expect(byTest(wrapper, "rca-jump-firings").text()).not.toContain("seen");
    await wrapper.setProps({ seenBefore: 12 });
    expect(byTest(wrapper, "rca-jump-firings").text()).toContain("seen 12 times before");
  });
});
