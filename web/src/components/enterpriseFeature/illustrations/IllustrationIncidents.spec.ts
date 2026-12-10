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
import { describe, expect, it } from "vitest";
import i18n from "@/locales";
import enLocale from "@/locales/languages/en-US.json";
import IllustrationIncidents from "./IllustrationIncidents.vue";

const copy = enLocale.enterpriseFeature.lockedPage.illustration.incidents;
const incident = (id: string) => `[data-test="enterprise-feature-illustration-incident-${id}"]`;
const tab = (id: string) => `[data-test="enterprise-feature-illustration-tab-${id}"]`;
const panel = (id: string) => `[data-test="enterprise-feature-illustration-panel-${id}"]`;

function mountIncidents() {
  return mount(IllustrationIncidents, { global: { plugins: [i18n] } });
}

describe("IllustrationIncidents", () => {
  it("opens on the first incident's overview with its grouped alerts", () => {
    const wrapper = mountIncidents();
    expect(wrapper.find(incident("paymentFailures")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(incident("checkoutLatency")).attributes("aria-pressed")).toBe("false");
    expect(wrapper.find(tab("overview")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(tab("graph")).attributes("aria-pressed")).toBe("false");
    expect(wrapper.find(panel("overview")).attributes("role")).toBe("region");
    expect(wrapper.find(panel("overview")).attributes("aria-label")).toBe(copy.tabs.overview);
    expect(wrapper.find(panel("overview")).text()).toContain("42 firings");
    expect(wrapper.find(panel("overview")).text()).toContain(
      copy.items.paymentFailures.alert.errorRate,
    );
  });

  it("lists three incidents with severity and status", () => {
    const wrapper = mountIncidents();
    const options = wrapper.findAll('[data-test^="enterprise-feature-illustration-incident-"]');
    expect(options).toHaveLength(3);
    expect(options[0]!.text()).toContain("P1 - critical");
    expect(options[0]!.text()).toContain(copy.severity.p1);
    expect(options[2]!.text()).toContain(copy.status.resolved);
  });

  it("switches the detail when another incident is selected", async () => {
    const wrapper = mountIncidents();
    await wrapper.find(incident("ledgerDisk")).trigger("click");
    expect(wrapper.find(incident("ledgerDisk")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find('[data-test="enterprise-feature-illustration-detail"]').text()).toContain(
      copy.items.ledgerDisk.title,
    );
  });

  it("switches between the four tabs", async () => {
    const wrapper = mountIncidents();
    await wrapper.find(tab("graph")).trigger("click");
    expect(wrapper.find(panel("graph")).text()).toContain("payments");
    await wrapper.find(tab("rca")).trigger("click");
    expect(wrapper.find(tab("rca")).text()).toBe("Incident analysis");
    expect(wrapper.find(tab("rca")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(tab("graph")).attributes("aria-pressed")).toBe("false");
    expect(wrapper.find('[data-test="enterprise-feature-illustration-cause"]').text()).toBe(
      copy.items.paymentFailures.cause,
    );
    await wrapper.find(tab("activity")).trigger("click");
    expect(wrapper.find(panel("activity")).text()).toContain(copy.items.paymentFailures.comment);
  });

  it("shows the resolved incident as recovered, with no failing service", async () => {
    const wrapper = mountIncidents();
    await wrapper.find(tab("graph")).trigger("click");
    await wrapper.find(incident("ledgerDisk")).trigger("click");
    expect(
      wrapper.findAll('[data-test="enterprise-feature-illustration-node-failing"]'),
    ).toHaveLength(0);
    expect(
      wrapper.findAll('[data-test="enterprise-feature-illustration-node-healthy"]'),
    ).toHaveLength(4);
  });
});
