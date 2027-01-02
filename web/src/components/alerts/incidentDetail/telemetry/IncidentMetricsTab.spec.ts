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
import { describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import i18n from "@/locales";
import type { IncidentWithAlerts } from "@/services/incidents";
import store from "@/test/unit/helpers/store";
import type { IncidentCorrelationView } from "../composables/useIncidentCorrelation";
import IncidentMetricsTab from "./IncidentMetricsTab.vue";

const get = vi.hoisted(() => vi.fn());
vi.mock("@/services/http", () => ({ default: () => ({ get }) }));
vi.mock("@/plugins/correlation/TelemetryCorrelationDashboard.vue", () => ({
  default: {
    name: "TelemetryCorrelationDashboard",
    props: ["aiMetrics", "alertFirings", "trustServerDataCheck"],
    template: "<div />",
  },
}));

const alertFirings = [{ alert_id: "a", fired_at: 1, labels: {} }];
const correlation = {
  state: "ready",
  data: {
    serviceName: "api",
    matchedDimensions: {},
    additionalDimensions: {},
    logStreams: [],
    metricStreams: [{ stream_name: "cpu_usage", stream_type: "metrics", filters: {} }],
    traceStreams: [],
  },
  timeRange: { startTime: 1, endTime: 2 },
  alertFirings,
} as unknown as IncidentCorrelationView;

const render = async (incident: object) => {
  const wrapper = mount(IncidentMetricsTab, {
    props: { incident: incident as IncidentWithAlerts, correlation },
    global: { plugins: [i18n, store] },
  });
  await flushPromises();
  return wrapper.findComponent({ name: "TelemetryCorrelationDashboard" });
};

describe("IncidentMetricsTab", () => {
  it("hands over the metrics the latest analysis read", async () => {
    get.mockResolvedValue({
      data: {
        evidence: [{ link: { signal: "metrics", streams: [], promql: "rate(cpu_usage[5m])" } }],
      },
    });
    const dashboard = await render({ id: "i1", rca: { run_id: "r1", state: "completed" } });
    expect(dashboard.props("aiMetrics")).toEqual(["cpu_usage"]);
    expect(dashboard.props("alertFirings")).toEqual(alertFirings);
  });

  it("works as before for an incident without an analysis", async () => {
    get.mockClear();
    const dashboard = await render({ id: "i2" });
    expect(dashboard.props("aiMetrics")).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });
});
