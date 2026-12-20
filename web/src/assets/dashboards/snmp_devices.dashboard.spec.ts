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

// The dashboard the SNMP setup card auto-imports when snmp_uptime arrives.

import { describe, it, expect } from "vitest";
import { gt } from "@/types/i18n";
import { getUnitOptions } from "@/composables/dashboard/useColumnFormatting";
import dashboard from "./snmp_devices.dashboard.json";
import { SNMP_DEVICES_DASHBOARD } from "@/composables/useSetupDashboardImport";

// Lower-cased on ingest by OpenObserve.
const METRICS = [
  "snmp_uptime",
  "interface_ifhcinoctets",
  "interface_ifhcoutoctets",
  "interface_ifhighspeed",
  "interface_ifoperstatus",
  "interface_ifadminstatus",
  "interface_ifinerrors",
  "interface_ifouterrors",
];

const doc: any = dashboard;
const panels: any[] = (doc.tabs ?? []).flatMap((t: any) => t.panels ?? []);
const promql = panels.filter((p) => p.queryType === "promql");

describe("snmp_devices.dashboard.json", () => {
  it("carries the title the import dedupes on and no baked-in id", () => {
    expect(doc.version).toBe(8);
    expect(doc.title).toBe(SNMP_DEVICES_DASHBOARD.title);
    expect(doc.dashboardId).toBe("");
  });

  it("reads only the SNMP metric names, filtered by the Device variable", () => {
    expect(promql.length).toBeGreaterThan(0);
    for (const p of promql) {
      for (const q of p.queries) {
        const names = q.query.match(/[a-z_]+(?=\{)/g) ?? [];
        expect(names.length, p.id).toBeGreaterThan(0);
        for (const n of names) expect(METRICS, `${p.id}: ${n}`).toContain(n);
        expect(q.query, p.id).toContain('sysname=~"$sysname"');
        expect(q.query, p.id).not.toMatch(/[A-Z][A-Za-z]*\{/);
      }
    }
    expect(doc.variables.list.map((v: any) => [v.name, v.query_data.stream])).toEqual([
      ["sysname", "snmp_uptime"],
    ]);
  });

  it("loads every device name in one label_values call, so large fleets list and search in full", () => {
    const { query_data } = doc.variables.list[0];
    expect(query_data.query_type).toBe("promql");
    expect(query_data.max_record_size).toBeGreaterThanOrEqual(3000);
  });

  it("turns octet counters into bits per second and timeticks into seconds", () => {
    const query = (id: string) => panels.find((p) => p.id === id).queries[0].query;
    expect(query("snmp_traffic_in")).toContain("rate(interface_ifhcinoctets{");
    expect(query("snmp_traffic_in")).toContain("[5m]) * 8");
    expect(query("snmp_traffic_out")).toContain("rate(interface_ifhcoutoctets{");
    expect(query("snmp_device_uptime")).toMatch(/snmp_uptime\{.*\}\) \/ 100$/);
    // Admin-down ports are off on purpose; sysname is in the match because agent_host has no port.
    for (const id of ["snmp_interfaces_down", "snmp_interfaces_down_count"]) {
      expect(query(id)).toContain("interface_ifoperstatus{");
      expect(query(id)).toMatch(/\) == 2 and on \(sysname, agent_host, ifname\) /);
      expect(query(id)).toMatch(/interface_ifadminstatus\{[^}]*\}\) == 1/);
    }
    expect(query("snmp_interface_errors")).toContain("sum by (sysname, agent_host, ifname)(");
    expect(panels.find((p) => p.id === "snmp_device_uptime").config.unit).toBe("seconds");
  });

  it("links to the snmp_traps logs stream instead of querying it", () => {
    const link = panels.find((p) => p.id === "snmp_traps_link");
    expect(link.type).toBe("markdown");
    // Relative to <base href>, so it resolves under any base path and keeps the current org.
    expect(link.markdownContent).toContain(
      "[View SNMP traps in Logs](logs?stream_type=logs&stream=snmp_traps)",
    );
    for (const p of panels)
      for (const q of p.queries ?? []) {
        expect(q.query ?? "").not.toContain("snmp_traps");
        expect(q.fields?.stream ?? "").not.toBe("snmp_traps");
      }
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
