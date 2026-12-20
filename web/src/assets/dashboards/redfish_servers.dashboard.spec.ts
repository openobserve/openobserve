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

// The dashboard the Redfish setup card auto-imports when redfish_thermal_temperatures_reading_celsius arrives.

import { describe, it, expect } from "vitest";
import { gt } from "@/types/i18n";
import { getUnitOptions } from "@/composables/dashboard/useColumnFormatting";
import dashboard from "./redfish_servers.dashboard.json";
import { REDFISH_SERVERS_DASHBOARD } from "@/composables/useSetupDashboardImport";

// Metric names as OpenObserve stores them: Telegraf's measurement and field, lower-cased.
const METRICS = [
  "redfish_thermal_temperatures_reading_celsius",
  "redfish_thermal_fans_reading_rpm",
  "redfish_thermal_fans_reading_percent",
  "redfish_power_powercontrol_power_consumed_watts",
  "redfish_power_powersupplies_last_power_output_watts",
];

const doc: any = dashboard;
const panels: any[] = (doc.tabs ?? []).flatMap((t: any) => t.panels ?? []);
const promql = panels.filter((p) => p.queryType === "promql");
const query = (id: string) => panels.find((p) => p.id === id).queries[0].query;

describe("redfish_servers.dashboard.json", () => {
  it("carries the title the import dedupes on and no baked-in id", () => {
    expect(doc.version).toBe(8);
    expect(doc.title).toBe(REDFISH_SERVERS_DASHBOARD.title);
    expect(doc.dashboardId).toBe("");
  });

  it("reads only the Redfish metric names, filtered by the Server variable", () => {
    expect(promql.length).toBe(panels.length);
    for (const p of promql) {
      for (const q of p.queries) {
        const names = q.query.match(/[a-z_]+(?=\{)/g) ?? [];
        expect(names.length, p.id).toBeGreaterThan(0);
        for (const n of names) expect(METRICS, `${p.id}: ${n}`).toContain(n);
        expect(q.query, p.id).toContain('address=~"$address"');
        expect(q.query, p.id).not.toMatch(/[A-Z][A-Za-z]*\{/);
      }
    }
    expect(doc.variables.list.map((v: any) => [v.name, v.query_data.stream, v.query_data.field])).toEqual([
      ["address", "redfish_thermal_temperatures_reading_celsius", "address"],
    ]);
  });

  it("loads every server address in one label_values call, so large fleets list and search in full", () => {
    const { query_data } = doc.variables.list[0];
    expect(query_data.query_type).toBe("promql");
    expect(query_data.max_record_size).toBeGreaterThanOrEqual(3000);
  });

  it("counts servers by address and the hottest sensor across them", () => {
    expect(query("redfish_servers_reporting")).toMatch(/^count\(count by \(address\)\(/);
    expect(query("redfish_max_temperature")).toMatch(/^max\(redfish_thermal_temperatures_reading_celsius\{/);
  });

  it("sums power once per power control, so redundant series do not double count", () => {
    expect(query("redfish_total_power")).toMatch(
      /^sum\(max by \(address, member_id\)\(redfish_power_powercontrol_power_consumed_watts\{/,
    );
    expect(query("redfish_power_by_server")).toContain("sum by (address, source)(max by (address, source, member_id)(");
  });

  it("lists sensors, fans and power supplies whose health is Warning or Critical", () => {
    for (const id of ["redfish_unhealthy", "redfish_components_not_ok"]) {
      for (const m of [
        "redfish_thermal_temperatures_reading_celsius",
        "redfish_thermal_fans_reading_rpm",
        "redfish_thermal_fans_reading_percent",
        "redfish_power_powersupplies_last_power_output_watts",
      ])
        expect(query(id), `${id} ${m}`).toContain(`${m}{address=~"$address",health=~"Warning|Critical"}`);
    }
    expect(query("redfish_components_not_ok")).toMatch(/ or vector\(0\)$/);
  });

  it("uses known units and fits the 192-column grid", () => {
    const known = new Set(getUnitOptions(gt).map((o) => o.value));
    for (const p of promql) expect(known.has(p.config.unit), `${p.id} ${p.config.unit}`).toBe(true);
    for (const p of panels) expect(p.layout.x + p.layout.w, p.id).toBeLessThanOrEqual(192);
    expect(new Set(panels.map((p) => p.id)).size).toBe(panels.length);
  });

  it("ships no custom-code panels (auto-imported without review)", () => {
    expect(panels.filter((p) => p.type === "custom_chart")).toEqual([]);
  });
});
