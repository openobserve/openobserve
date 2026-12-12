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

import { describe, it, expect } from "vitest";
import { gt } from "@/types/i18n";
import { getUnitOptions } from "@/composables/dashboard/useColumnFormatting";
import dashboard from "./vmware_vsphere.dashboard.json";
import { VMWARE_VSPHERE_DASHBOARD } from "@/composables/useSetupDashboardImport";

// Metric names as OpenObserve stores them: the receiver's names with dots turned into underscores.
const METRICS = [
  "vcenter_host_cpu_utilization",
  "vcenter_host_memory_utilization",
  "vcenter_vm_cpu_usage",
  "vcenter_vm_memory_usage",
  "vcenter_datastore_disk_usage",
  "vcenter_datastore_disk_utilization",
];

const doc: any = dashboard;
const panels: any[] = (doc.tabs ?? []).flatMap((t: any) => t.panels ?? []);
const promql = panels.filter((p) => p.queryType === "promql");
const query = (id: string) => panels.find((p) => p.id === id).queries[0].query;

describe("vmware_vsphere.dashboard.json", () => {
  it("carries the title the import dedupes on and no baked-in id", () => {
    expect(doc.version).toBe(8);
    expect(doc.title).toBe(VMWARE_VSPHERE_DASHBOARD.title);
    expect(doc.dashboardId).toBe("");
  });

  it("reads only the vcenter metric names, filtered by the Host variable where a host label exists", () => {
    expect(promql.length).toBe(panels.length - 1);
    for (const p of promql) {
      const names = p.queries[0].query.match(/vcenter_(?:host|vm|datastore)_(?:cpu|memory|disk)_[a-z]+/g) ?? [];
      expect(names.length, p.id).toBeGreaterThan(0);
      for (const n of names) expect(METRICS, `${p.id}: ${n}`).toContain(n);
    }
    for (const id of ["vmware_host_cpu", "vmware_host_memory", "vmware_vm_cpu", "vmware_vm_memory"])
      expect(query(id), id).toContain('vcenter_host_name=~"$host"');
    expect(doc.variables.list.map((v: any) => [v.name, v.query_data.stream, v.query_data.field])).toEqual([
      ["host", "vcenter_host_cpu_utilization", "vcenter_host_name"],
    ]);
  });

  it("counts hosts and datastores by name and VMs by id, so a repeated series is counted once", () => {
    expect(query("vmware_hosts")).toMatch(/^count\(count by \(vcenter_host_name\)\(/);
    expect(panels.find((p) => p.id === "vmware_vms").title).toBe("Powered-on VMs");
    expect(query("vmware_vms")).toMatch(/^count\(count by \(vcenter_vm_id\)\(/);
    expect(query("vmware_datastores")).toMatch(/^count\(count by \(vcenter_datastore_name\)\(/);
  });

  it("reads ESXi log volume from the vmware_syslog stream the collector writes", () => {
    const logs = panels.find((p) => p.queryType === "sql");
    expect(logs.queries[0].query).toContain('FROM "vmware_syslog"');
    expect(logs.queries[0].fields.stream).toBe("vmware_syslog");
    expect(logs.queries[0].fields.stream_type).toBe("logs");
  });

  it("uses known units and fits the 192-column grid", () => {
    const known = new Set(getUnitOptions(gt).map((o) => o.value));
    for (const p of promql) expect(known.has(p.config.unit), `${p.id} ${p.config.unit}`).toBe(true);
    for (const p of panels) expect(p.layout.x + p.layout.w, p.id).toBeLessThanOrEqual(192);
    expect(new Set(panels.map((p) => p.id)).size).toBe(panels.length);
  });

  it("ships no custom-code panels (auto-imported without review)", () => {
    expect(panels.filter((p) => p.type === "custom_chart")).toEqual([]);
    expect(JSON.stringify(doc)).not.toContain("customChartContent");
  });
});
