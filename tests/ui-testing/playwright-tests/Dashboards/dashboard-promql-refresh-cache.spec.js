const { test, expect, navigateToBase } = require("../utils/enhanced-baseFixtures.js");
import PageManager from "../../pages/page-manager.js";
import { isPromQLQueryRange } from "../../pages/dashboardPages/dashboard-variables-scoped.js";
import { generateDashboardName, buildPromQLPanel } from "./utils/configPanelHelpers.js";
const { deleteDashboardsTitled } = require("../utils/dashboard-seed-api.js");
const { ensureMetricsIngested } = require("../utils/shared-metrics-setup.js");

const PANEL = "PromQLPanel";

test.describe.configure({ mode: "parallel" });

let dashboardName;

test.afterEach(async ({ page }) => {
  if (dashboardName) await deleteDashboardsTitled(page, "default", dashboardName);
  dashboardName = undefined;
});

test.describe("Dashboard Refresh Cache & Reload on a PromQL panel", () => {
  test.beforeAll(async () => {
    await ensureMetricsIngested();
  });

  test.beforeEach(async ({ page }) => {
    await navigateToBase(page);
  });

  async function openSavedPromQLDashboard(page, pm) {
    dashboardName = generateDashboardName();
    await buildPromQLPanel(page, pm, dashboardName, {
      chartType: "line",
      panelName: PANEL,
      query: "cpu_usage",
    });
    await pm.dashboardPanelActions.savePanel();
    await pm.dashboardVariablesScoped.waitForDashboardReady();
    await pm.dashboardVariablesScoped.waitForPanelIdle(PANEL);
  }

  test(
    "dashboard-wide Refresh Cache & Reload sends the PromQL query with use_cache=false",
    { tag: ["@dashboardPromqlRefreshCache", "@dashboards", "@promql", "@P0", "@all"] },
    async ({ page }) => {
      const pm = new PageManager(page);
      await openSavedPromQLDashboard(page, pm);

      const url = await pm.dashboardVariablesScoped.clickRefreshWithoutCacheAndWaitForClearCache(
        isPromQLQueryRange
      );
      expect(url.searchParams.get("use_cache"), "PromQL must bypass the server cache").toBe("false");
    }
  );

  test(
    "panel-level Refresh Cache & Reload sends the PromQL query with use_cache=false",
    { tag: ["@dashboardPromqlRefreshCache", "@dashboards", "@promql", "@P0", "@all"] },
    async ({ page }) => {
      const pm = new PageManager(page);
      await openSavedPromQLDashboard(page, pm);

      const url = await pm.dashboardVariablesScoped.clickPanelRefreshWithoutCacheAndWaitForClearCache(
        PANEL,
        isPromQLQueryRange
      );
      expect(url.searchParams.get("use_cache"), "PromQL must bypass the server cache").toBe("false");
    }
  );

  test(
    "the next standard Refresh reads the cache again after a cache reload finished",
    { tag: ["@dashboardPromqlRefreshCache", "@dashboards", "@promql", "@P1", "@all"] },
    async ({ page }) => {
      const pm = new PageManager(page);
      await openSavedPromQLDashboard(page, pm);

      await pm.dashboardVariablesScoped.clickRefreshWithoutCacheAndWaitForClearCache(isPromQLQueryRange);
      await pm.dashboardVariablesScoped.waitForPanelIdle(PANEL);

      const url = await pm.dashboardVariablesScoped.clickDashboardRefreshAndWaitForSearch(
        isPromQLQueryRange
      );
      expect(url.searchParams.get("use_cache"), "a finished cache reload must not stick").toBe("true");
    }
  );
});
