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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import type { IncidentWithAlerts } from "@/services/incidents";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";
import { byTest, firingFixture, incidentFixture } from "./header/incidentHeader.fixtures";
import IncidentTitleTrail from "./IncidentTitleTrail.vue";

describe("IncidentTitleTrail", () => {
  let wrapper: VueWrapper;
  const mountTrail = (incident: Partial<IncidentWithAlerts> = {}, props = {}) => {
    wrapper = mount(IncidentTitleTrail, {
      props: {
        incident: incidentFixture(incident),
        triggers: [],
        findingBadge: null,
        updating: false,
        ...props,
      },
      global: { plugins: [i18n, store, router] },
      attachTo: document.body,
    });
  };
  beforeEach(() => (document.body.innerHTML = ""));
  afterEach(() => wrapper.unmount());

  it("names the affected workload, and nothing when the labels name none", async () => {
    mountTrail();
    expect(byTest("incident-target")!.textContent).toContain("ledger-operator");
    await wrapper.setProps({ incident: incidentFixture({ group_values: {} }) });
    expect(byTest("incident-target")).toBeNull();
  });

  it.each([
    ["open", "Open"],
    ["acknowledged", "Acknowledged"],
    ["resolved", "Resolved"],
    ["paused", "paused"],
  ])("shows the status %s as a label, not a control", (status, label) => {
    mountTrail({ status: status as "open" });
    const chip = byTest("incident-detail-status-chip")!;
    expect(chip.textContent!.trim()).toBe(label);
    expect(chip.closest("button, [role=button]")).toBeNull();
    expect(chip.getAttribute("aria-haspopup")).toBeNull();
  });

  it("changes the severity from its menu, and not to the one it has", async () => {
    mountTrail();
    const chip = byTest("incident-detail-severity-chip")!;
    expect(chip.textContent).toContain("P1 Critical");
    chip.click();
    await flushPromises();
    expect(byTest("incident-severity-menu-P1")!.getAttribute("aria-checked")).toBe("true");
    byTest("incident-severity-menu-P1")!.click();
    await flushPromises();
    expect(wrapper.emitted("change-severity")).toBeUndefined();

    byTest("incident-detail-severity-chip")!.click();
    await flushPromises();
    byTest("incident-severity-menu-P3")!.click();
    await flushPromises();
    expect(wrapper.emitted("change-severity")).toEqual([["P3"]]);
  });

  it("shows a severity it has no word for as it came", () => {
    mountTrail({ severity: "P9" as "P1" });
    expect(byTest("incident-detail-severity-chip")!.textContent!.trim()).toBe("P9");
  });

  it("names each outside source once", () => {
    const outside = { alert_kind: "external" as const, detected_source: "Grafana" };
    mountTrail({}, { triggers: [firingFixture(outside), firingFixture(outside), firingFixture()] });
    expect(byTest("incident-external-source-badge")!.textContent!.trim()).toBe("Grafana");
  });

  it("shows the finding badge", () => {
    mountTrail({}, { findingBadge: { quiet: false, label: "Security finding" } });
    expect(byTest("incident-detail-security-source")!.textContent).toContain("Security finding");
  });
});
