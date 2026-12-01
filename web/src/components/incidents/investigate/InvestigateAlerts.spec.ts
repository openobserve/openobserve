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
import type { IncidentWithAlerts } from "@/services/incidents";
import InvestigateAlerts from "./InvestigateAlerts.vue";

const incident: IncidentWithAlerts = {
  id: "incident",
  org_id: "org",
  phase: "open",
  status: "open",
  severity: "P2",
  alert_count: 3,
  first_alert_at: 1,
  last_alert_at: 3,
  created_at: 1,
  updated_at: 3,
  rca: null,
  alerts: [],
  triggers: [1, 2, 3].map((time) => ({
    incident_id: "incident",
    alert_id: time < 3 ? "one" : "two",
    alert_name: time < 3 ? "First rule" : "Second rule",
    alert_fired_at: time,
    created_at: time,
    correlation_reason: "primary_match",
  })),
};

describe("Investigate Alerts", () => {
  it("disables Split when every distinct alert is selected, even with repeated firings", async () => {
    const wrapper = mount(InvestigateAlerts, {
      props: {
        incident,
        org: "org",
        dark: false,
        timezone: "UTC",
        nameOf: (name) => name,
        merges: [],
      },
      attachTo: document.body,
    });
    try {
      const checkboxes = wrapper.findAll('[data-test="incident-alert-select"] [role="checkbox"]');
      expect(checkboxes).toHaveLength(2);
      await checkboxes[0].trigger("click");
      const split = () => wrapper.get('[data-test="incident-split-trigger"]');
      expect(split().attributes("disabled")).toBeUndefined();
      await checkboxes[1].trigger("click");
      expect(split().attributes("disabled")).toBeDefined();
      expect(wrapper.text()).toContain("Keep at least one alert");
    } finally {
      wrapper.unmount();
    }
  });
});
