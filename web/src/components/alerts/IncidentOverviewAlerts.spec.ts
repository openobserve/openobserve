// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import { createStore } from "vuex";
import i18n from "@/locales";
import type { IncidentAlert } from "@/services/incidents";
import { makeAlertSectionRouter } from "@/test/unit/helpers/alertSectionRouter";
import IncidentOverviewAlerts from "./IncidentOverviewAlerts.vue";

const now = 1_700_000_000_000_000;

const firing = (alert_id: string, overrides: Partial<IncidentAlert> = {}): IncidentAlert => ({
  incident_id: "incident-1",
  alert_id,
  alert_name: alert_id,
  alert_fired_at: now - 60_000_000,
  correlation_reason: "alert_id",
  created_at: now,
  ...overrides,
});

describe("IncidentOverviewAlerts", () => {
  it("links each lane to its own runbook if its alert definition has one", async () => {
    const checkoutUrl = "https://wiki.example.com/runbooks/checkout";
    const paymentsUrl = "https://wiki.example.com/runbooks/payments";
    const router = makeAlertSectionRouter();
    await router.push("/");
    const store = createStore({ state: { selectedOrganization: { identifier: "test-org" } } });
    const wrapper = mount(IncidentOverviewAlerts, {
      props: {
        triggers: [
          firing("checkout"),
          firing("payments"),
          firing("latency"),
          firing("external", {
            alert_kind: "external",
            source_url: "https://alerts.example.com/notification",
          }),
        ],
        definitions: [
          { id: "checkout", name: "checkout", runbook_url: checkoutUrl },
          { id: "payments", name: "payments", runbook_url: `\u00A0${paymentsUrl}\u00A0` },
          { id: "latency", name: "latency" },
        ],
        rows: null,
        zone: "UTC",
        now,
        open: true,
      },
      global: { plugins: [i18n, store, router] },
    });

    const lanes = wrapper.findAll('[data-test="incident-overview-lane"]');
    const link = (name: string) =>
      lanes
        .find((lane) => lane.get('[data-test="incident-overview-lane-name"]').text() === name)
        ?.find('a[data-test="incident-overview-lane-runbook"]');

    for (const [name, url] of [
      ["checkout", checkoutUrl],
      ["payments", paymentsUrl],
    ]) {
      const runbook = link(name);
      expect(runbook?.text()).toBe("Runbook");
      expect(runbook?.attributes("href")).toBe(url);
      expect(runbook?.attributes("target")).toBe("_blank");
      expect(runbook?.attributes("rel")).toBe("noopener noreferrer");
    }
    expect(link("latency")?.exists()).toBe(false);
    expect(link("external")?.exists()).toBe(false);
    wrapper.unmount();
  });
});
