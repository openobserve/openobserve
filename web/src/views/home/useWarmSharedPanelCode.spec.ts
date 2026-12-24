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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Every other module that the warm-up fetches; a missing one makes a menu click wait again.
const OTHERS = [
  "@/components/AutoRefreshInterval.vue",
  "@/components/DateTimePickerDashboard.vue",
  "@/components/dashboards/tabs/AddTab.vue",
  "@/components/alerts/CreateAlertAction.vue",
  "@/composables/dashboard/useDashboardSaveConflict",
  "@/composables/useLoading",
  "@/composables/dashboard/useCancelQuery",
  "@/lib/core/Button/OButtonGroup.vue",
  "@/utils/query/sqlIdentifiers",
  "@/services/short_url",
  "@/plugins/traces/ServiceGraphNodeSidePanel.vue",
];
const fetched = new Set<string>();
const loads = { psr: 0, odate: 0, echarts: 0, failOdate: false };

// A fresh module per test: the once-per-session flag lives at module level.
const freshWarm = async () => {
  vi.resetModules();
  fetched.clear();
  for (const path of OTHERS)
    vi.doMock(path, () => {
      fetched.add(path);
      return { default: {} };
    });
  vi.doMock("@/components/dashboards/PanelSchemaRenderer.vue", () => {
    loads.psr++;
    return { default: {} };
  });
  vi.doMock("@/lib/forms/Date/ODate.vue", () => {
    loads.odate++;
    if (loads.failOdate) throw new Error("chunk failed");
    return { default: {} };
  });
  vi.doMock("@/components/dashboards/panels/ChartRenderer.vue", () => {
    loads.echarts++;
    return { default: {} };
  });
  return (await import("./useWarmSharedPanelCode")).warmSharedPanelCode;
};

// Without it a warm-up waits only for the idle moment, which these tests control.
Reflect.deleteProperty(globalThis, "PerformanceObserver");

describe("warmSharedPanelCode", () => {
  let idle: ((...a: any[]) => void) | undefined;
  const ric = vi.fn((cb: any) => {
    idle = cb;
    return 1;
  });

  beforeEach(() => {
    loads.psr = 0;
    loads.odate = 0;
    loads.echarts = 0;
    loads.failOdate = false;
    idle = undefined;
    ric.mockClear();
    vi.stubGlobal("requestIdleCallback", ric);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("loads nothing until the browser is idle, then loads the panel code", async () => {
    const warm = await freshWarm();
    warm();
    await vi.dynamicImportSettled();
    expect(loads.psr).toBe(0);
    expect(loads.echarts).toBe(0);
    expect(ric).toHaveBeenCalledWith(expect.any(Function), { timeout: 3000 });
    idle!();
    await vi.dynamicImportSettled();
    expect(loads.psr).toBe(1);
    expect(loads.odate).toBe(1);
    expect([...fetched].sort()).toEqual([...OTHERS].sort());
    // Metrics cards need the echarts chart renderer at once after a click from Home.
    expect(loads.echarts).toBe(1);
  });

  it("waits for the page's own downloads, although the browser is idle", async () => {
    vi.stubGlobal(
      "PerformanceObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.useFakeTimers();
    (await freshWarm())();
    expect(ric).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(ric).toHaveBeenCalledTimes(1);
  });

  it("runs once per app session", async () => {
    const warm = await freshWarm();
    warm();
    warm();
    warm();
    expect(ric).toHaveBeenCalledTimes(1);
  });

  it("skips the download when the user asked to save data", async () => {
    vi.stubGlobal("navigator", { connection: { saveData: true } });
    const warm = await freshWarm();
    warm();
    expect(ric).not.toHaveBeenCalled();
    await vi.dynamicImportSettled();
    expect(loads.echarts).toBe(0);
  });

  it("falls back to a timer when requestIdleCallback is missing", async () => {
    vi.stubGlobal("requestIdleCallback", undefined);
    vi.useFakeTimers();
    const warm = await freshWarm();
    warm();
    expect(loads.psr).toBe(0);
    vi.advanceTimersByTime(1500);
    vi.useRealTimers();
    await vi.dynamicImportSettled();
    expect(loads.psr).toBe(1);
  });

  it("never throws when a chunk fails to load", async () => {
    loads.failOdate = true;
    const rejections: unknown[] = [];
    const onRejection = (e: unknown) => rejections.push(e);
    process.on("unhandledRejection", onRejection);
    const warm = await freshWarm();
    expect(() => warm()).not.toThrow();
    expect(() => idle!()).not.toThrow();
    await vi.dynamicImportSettled();
    await new Promise((r) => setTimeout(r, 0));
    process.off("unhandledRejection", onRejection);
    expect(loads.odate).toBe(1);
    expect(rejections).toEqual([]);
  });
});
