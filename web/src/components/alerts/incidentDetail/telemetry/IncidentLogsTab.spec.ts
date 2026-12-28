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
import { mount } from "@vue/test-utils";
import { createStore } from "vuex";
import i18n from "@/locales";
import type { IncidentWithAlerts } from "@/services/incidents";
import type { IncidentCorrelationView } from "../composables/useIncidentCorrelation";
import type { IncidentFindingView } from "../composables/useIncidentFinding";
import IncidentLogsTab from "./IncidentLogsTab.vue";

const MIN = 60_000_000;
const render = (state: string, finding: object = {}) =>
  mount(IncidentLogsTab, {
    props: {
      incident: { id: "i1", group_values: { namespace: "shop" } } as unknown as IncidentWithAlerts,
      correlation: {
        state,
        data: state === "ready" ? {} : null,
        alertLogStreams: [],
        blocked: { logs: [] },
        alertFirings: [],
        timeRange: { startTime: MIN, endTime: 2 * MIN },
      } as unknown as IncidentCorrelationView,
      finding: finding as IncidentFindingView,
      anchor: "cluster-events",
    },
    global: {
      plugins: [
        i18n,
        createStore({
          state: { timezone: "UTC", selectedOrganization: { identifier: "acme" }, zoConfig: {} },
        }),
      ],
      stubs: {
        IncidentLogs: true,
        IncidentClusterEvents: true,
        IncidentTelemetryState: { template: "<div><slot /></div>" },
        IssueLogsLink: true,
      },
    },
  });

describe("IncidentLogsTab", () => {
  it.each(["empty", "error", "locked"])(
    "still opens the linked cluster events when correlation is %s",
    (state) => {
      const events = render(state).findComponent({ name: "IncidentClusterEvents" });
      expect(events.props()).toMatchObject({
        place: { namespace: "shop" },
        range: { startTime: MIN, endTime: 2 * MIN },
        zone: "UTC",
        reveal: true,
      });
    },
  );

  it.each(["loading", "ready"])("leaves them to the log view when correlation is %s", (state) => {
    expect(render(state).findComponent({ name: "IncidentClusterEvents" }).exists()).toBe(false);
  });

  it("shows a finding its own stream only", () => {
    const wrapper = render("empty", { logsRoute: { name: "logs" }, logStreams: ["app"] });
    expect(wrapper.findComponent({ name: "IssueLogsLink" }).exists()).toBe(true);
    expect(wrapper.findComponent({ name: "IncidentClusterEvents" }).exists()).toBe(false);
  });
});
