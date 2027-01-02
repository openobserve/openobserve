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

// Bundled copy of the openobserve/dashboards "NVIDIA GPU Monitoring" dashboard that the
// GPU setup card auto-imports.

import { describe, it, expect } from "vitest";
import dashboard from "./nvidia_gpu.dashboard.json";
import { NVIDIA_GPU_DASHBOARD } from "@/composables/useSetupDashboardImport";

const doc: any = dashboard;
const panels: any[] = (doc.tabs ?? []).flatMap((t: any) => t.panels ?? []);

describe("nvidia_gpu.dashboard.json", () => {
  it("carries the title the import dedupes on and no baked-in id", () => {
    expect(doc.title).toBe(NVIDIA_GPU_DASHBOARD.title);
    expect(doc.dashboardId).toBe("");
  });

  it("reads only the lower-cased dcgm_fi_* streams the card detects", () => {
    expect(panels.length).toBeGreaterThan(0);
    for (const p of panels) {
      for (const q of p.queries ?? []) expect(q.fields?.stream).toMatch(/^dcgm_fi_[a-z_]+$/);
    }
  });

  it("keeps GPUs of different nodes apart and filters every panel by the node picker", () => {
    expect(doc.variables.list.map((v: any) => v.name)).toEqual(["hostname"]);
    const queries = panels.flatMap((p) => p.queries.map((q: any) => ({ type: p.type, ...q })));
    for (const q of queries) expect(q.query).toContain("$hostname");
    const trends = queries.filter((q) => q.type === "line");
    expect(trends).toHaveLength(8);
    for (const q of trends) expect(q.query).toContain("by (hostname, gpu)");
  });

  it("carries joins on every query, which the Kubernetes operator requires", () => {
    for (const q of panels.flatMap((p) => p.queries)) expect(q.joins).toEqual([]);
  });

  it("ships no custom-code panels (auto-imported without review)", () => {
    expect(panels.filter((p) => p.type === "custom_chart")).toEqual([]);
  });
});
