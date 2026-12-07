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

// The dashboard the gNMI setup card auto-imports when gnmi_interface_oper_status arrives.

import { describe, it, expect } from "vitest";
import { gt } from "@/types/i18n";
import { getUnitOptions } from "@/composables/dashboard/useColumnFormatting";
import dashboard from "./gnmi_devices.dashboard.json";
import { GNMI_DEVICES_DASHBOARD } from "@/composables/useSetupDashboardImport";

// Lower-cased on ingest by OpenObserve.
const METRICS = [
  "gnmi_interface_in_octets",
  "gnmi_interface_out_octets",
  "gnmi_interface_in_errors",
  "gnmi_interface_out_errors",
  "gnmi_interface_in_discards",
  "gnmi_interface_out_discards",
  "gnmi_interface_oper_status",
  "gnmi_interface_admin_status",
];

const doc: any = dashboard;
const panels: any[] = (doc.tabs ?? []).flatMap((t: any) => t.panels ?? []);
const promql = panels.filter((p) => p.queryType === "promql");
const query = (id: string) => panels.find((p) => p.id === id).queries[0].query;

describe("gnmi_devices.dashboard.json", () => {
  it("carries the title the import dedupes on and no baked-in id", () => {
    expect(doc.version).toBe(8);
    expect(doc.title).toBe(GNMI_DEVICES_DASHBOARD.title);
    expect(doc.dashboardId).toBe("");
  });

  it("reads only the gNMI metric names, filtered by the Device variable", () => {
    expect(promql.length).toBe(panels.length);
    for (const p of promql) {
      for (const q of p.queries) {
        const names = q.query.match(/[a-z_]+(?=\{)/g) ?? [];
        expect(names.length, p.id).toBeGreaterThan(0);
        for (const n of names) expect(METRICS, `${p.id}: ${n}`).toContain(n);
        expect(q.query, p.id).toContain('source=~"$source"');
        expect(q.query, p.id).not.toMatch(/[A-Z][A-Za-z]*\{/);
      }
    }
    expect(doc.variables.list.map((v: any) => [v.name, v.query_data.stream])).toEqual([
      ["source", "gnmi_interface_oper_status"],
    ]);
  });

  it("loads every device in one label_values call, so large fleets list and search in full", () => {
    const { query_data } = doc.variables.list[0];
    expect(query_data.query_type).toBe("promql");
    expect(query_data.field).toBe("source");
    expect(query_data.max_record_size).toBeGreaterThanOrEqual(3000);
  });

  it("turns octet counters into bits per second", () => {
    expect(query("gnmi_traffic_in")).toContain("rate(gnmi_interface_in_octets{");
    expect(query("gnmi_traffic_in")).toContain("[5m]) * 8");
    expect(query("gnmi_traffic_out")).toContain("rate(gnmi_interface_out_octets{");
    expect(panels.find((p) => p.id === "gnmi_traffic_in").config.unit).toBe("bits-per-sec");
  });

  it("counts only ports that are enabled but down, grouped by device and interface name", () => {
    const down = query("gnmi_interfaces_down_count");
    expect(down).toContain("gnmi_interface_oper_status{");
    expect(down).toMatch(/\) == 2 and on \(source, name\) /);
    expect(down).toMatch(/gnmi_interface_admin_status\{[^}]*\}\) == 1/);
    expect(query("gnmi_interfaces_down_count")).toMatch(/ or vector\(0\)$/);
    expect(query("gnmi_devices_reporting")).toContain("count by (source)(");
  });

  it("sums errors and discards over both directions per interface", () => {
    expect(query("gnmi_interface_errors")).toContain("sum by (source, name)(");
    expect(query("gnmi_interface_errors")).toContain("rate(gnmi_interface_in_errors{");
    expect(query("gnmi_interface_errors")).toContain("rate(gnmi_interface_out_errors{");
    expect(query("gnmi_interface_discards")).toContain("rate(gnmi_interface_in_discards{");
    expect(query("gnmi_interface_discards")).toContain("rate(gnmi_interface_out_discards{");
  });

  it("lists the oper status of every interface in a table", () => {
    const table = panels.find((p) => p.id === "gnmi_oper_status");
    expect(table.type).toBe("table");
    expect(table.queries[0].query).toMatch(/^max by \(source, name\)\(gnmi_interface_oper_status\{/);
    expect(table.description).toContain("1 = up, 2 = down");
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
