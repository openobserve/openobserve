// Chart | Data switch (openobserve#16059): the panel menu, View panel and panel editor lay the
// query rows over the chart, per viewer, never saved, without re-querying.

const { test, expect, navigateToBase } = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
import { ingestion } from "./utils/dashIngestion.js";
import PageManager from "../../pages/page-manager.js";
import {
  setupTestDashboard,
  cleanupTestDashboard,
  addSimplePanel,
  addLoadedPanel,
} from "./utils/dashCreation.js";

const PANEL = "Panel1";
// The query builder aliases the line chart's histogram(_timestamp) x-axis as x_axis_1.
const X_COLUMN = "x_axis_1";

test.describe("Dashboard panel Chart | Data switch testcases", () => {
  test.describe.configure({ mode: "parallel" });
  let pm;
  let dv;
  let dashboardName;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    dashboardName = null;
    await navigateToBase(page);
    await ingestion(page);
    pm = new PageManager(page);
    dv = pm.dashboardPanelDataView;
    testLogger.info("Test setup completed");
  });

  test.afterEach(async ({ page }) => {
    if (!dashboardName) return;
    // A failed test can leave a dialog or menu open; cleanup.spec.js sweeps whatever this misses.
    try {
      await cleanupTestDashboard(page, pm, dashboardName);
    } catch (e) {
      testLogger.warn(`Cleanup of ${dashboardName} failed: ${e.message}`);
    }
  });

  test(
    "panel menu Show raw data lays the query rows over the chart and Show chart restores it without a new query",
    { tag: ["@dashboard-panel-data-view", "@all", "@dashboards", "@P0"] },
    async ({ page }) => {
      dashboardName = `Dashboard_DataView_Menu_${Date.now()}`;
      await setupTestDashboard(page, pm, dashboardName);
      await addLoadedPanel(page, pm, PANEL);
      const container = dv.panelContainer(PANEL);

      const item = await dv.getMenuToggleItem(PANEL);
      await expect(item, "a line panel offers Show raw data").toBeVisible();
      await expect(item).toContainText(/raw data/i);
      await dv.closePanelMenu();

      const toDataRequests = await dv.countSearchRequestsDuring(() => dv.clickMenuToggle(PANEL));
      expect(toDataRequests, "switching to Data must reuse the loaded result").toBe(0);

      await expect(dv.dataView("dashboard-panel", container)).toBeVisible();
      await expect(dv.dataViewHeader("dashboard-panel", X_COLUMN, container)).toBeVisible();
      await expect(dv.dataViewRows("dashboard-panel", container).first()).toBeVisible();
      await expect(dv.panelChart(PANEL), "the chart stays mounted under the Data view").toBeAttached();

      await expect(await dv.getMenuToggleItem(PANEL)).toContainText(/chart/i);
      await dv.closePanelMenu();

      const toChartRequests = await dv.countSearchRequestsDuring(() => dv.clickMenuToggle(PANEL));
      expect(toChartRequests, "switching back to Chart must not re-query").toBe(0);
      await expect(dv.dataView("dashboard-panel", container)).toHaveCount(0);
      await expect(dv.panelChart(PANEL)).toBeVisible();

      // Positive control: the zero counts above mean nothing unless the counter sees this panel's queries.
      const refreshRequests = await dv.countSearchRequestsDuring(() => dv.refreshPanel(PANEL));
      expect(refreshRequests, "a panel refresh must be counted").toBeGreaterThan(0);

      testLogger.info("Test completed");
    }
  );

  test(
    "Data view hides the legends and annotations buttons that act on the hidden chart",
    { tag: ["@dashboard-panel-data-view", "@all", "@dashboards", "@P1"] },
    async ({ page }) => {
      dashboardName = `Dashboard_DataView_Controls_${Date.now()}`;
      await setupTestDashboard(page, pm, dashboardName);
      await addLoadedPanel(page, pm, PANEL);
      const container = dv.panelContainer(PANEL);

      await dv.hoverPanel(PANEL);
      await expect(dv.panelLegendsBtn(PANEL), "chart view shows the legends button").toBeVisible();
      await expect(dv.panelAnnotationBtn(PANEL), "chart view shows annotations").toBeVisible();

      await dv.clickMenuToggle(PANEL);
      await expect(dv.dataView("dashboard-panel", container)).toBeVisible();
      await dv.hoverPanel(PANEL);
      await expect(dv.panelLegendsBtn(PANEL)).toHaveCount(0);
      await expect(dv.panelAnnotationBtn(PANEL)).toHaveCount(0);

      await dv.clickMenuToggle(PANEL);
      await dv.hoverPanel(PANEL);
      await expect(dv.panelLegendsBtn(PANEL)).toBeVisible();
      await expect(dv.panelAnnotationBtn(PANEL)).toBeVisible();

      testLogger.info("Test completed");
    }
  );

  test(
    "Data view is per viewer: a reload shows the chart again",
    { tag: ["@dashboard-panel-data-view", "@all", "@dashboards", "@P1"] },
    async ({ page }) => {
      dashboardName = `Dashboard_DataView_Reload_${Date.now()}`;
      await setupTestDashboard(page, pm, dashboardName);
      await addLoadedPanel(page, pm, PANEL);
      const container = dv.panelContainer(PANEL);

      await dv.clickMenuToggle(PANEL);
      await expect(dv.dataView("dashboard-panel", container)).toBeVisible();

      await dv.reloadPage();
      await pm.dashboardVariablesScoped.waitForDashboardReady();
      await pm.dashboardVariablesScoped.waitForPanelIdle(PANEL);

      await expect(dv.dataView("dashboard-panel", container)).toHaveCount(0);
      await expect(dv.panelChart(PANEL)).toBeVisible();
      await expect(await dv.getMenuToggleItem(PANEL)).toContainText(/raw data/i);
      await dv.closePanelMenu();

      testLogger.info("Test completed");
    }
  );

  test(
    "table panels do not offer Show raw data",
    { tag: ["@dashboard-panel-data-view", "@all", "@dashboards", "@P1"] },
    async ({ page }) => {
      dashboardName = `Dashboard_DataView_Table_${Date.now()}`;
      await setupTestDashboard(page, pm, dashboardName);
      await addLoadedPanel(page, pm, PANEL, { chartType: "table" });

      await dv.openPanelMenu(PANEL);
      await expect(dv.menuEditPanelItem, "the panel menu is open").toBeVisible();
      await expect(dv.menuToggleItem).toHaveCount(0);
      await dv.closePanelMenu();

      testLogger.info("Test completed");
    }
  );

  test(
    "View panel Chart | Data switch shows the rows and resets when reopened",
    { tag: ["@dashboard-panel-data-view", "@all", "@dashboards", "@P1"] },
    async ({ page }) => {
      const prefix = "dashboard-viewpanel";
      dashboardName = `Dashboard_DataView_ViewPanel_${Date.now()}`;
      await setupTestDashboard(page, pm, dashboardName);
      await addLoadedPanel(page, pm, PANEL);

      await dv.openViewPanel(PANEL);
      await expect(dv.viewToggle(prefix)).toBeVisible();
      await expect(dv.dataView(prefix, dv.viewPanel)).toHaveCount(0);

      await dv.switchToDataView(prefix);
      await expect(dv.dataView(prefix, dv.viewPanel)).toBeVisible();
      await expect(dv.dataViewHeader(prefix, X_COLUMN, dv.viewPanel)).toBeVisible();
      await expect(dv.dataViewRows(prefix, dv.viewPanel).first()).toBeVisible();

      await dv.switchToChartView(prefix);
      await expect(dv.dataView(prefix, dv.viewPanel)).toHaveCount(0);

      await dv.switchToDataView(prefix);
      await expect(dv.dataView(prefix, dv.viewPanel)).toBeVisible();
      await dv.closeViewPanel();

      await expect(
        dv.dataView("dashboard-panel", dv.panelContainer(PANEL)),
        "View panel's switch must not leak onto the dashboard panel"
      ).toHaveCount(0);
      await dv.openViewPanel(PANEL);
      await expect(dv.dataView(prefix, dv.viewPanel), "View panel reopens on the chart").toHaveCount(0);
      await dv.closeViewPanel();

      testLogger.info("Test completed");
    }
  );

  test(
    "panel editor Chart | Data switch shows the rows without changing or saving the panel",
    { tag: ["@dashboard-panel-data-view", "@all", "@dashboards", "@P1"] },
    async ({ page }) => {
      const prefix = "panel-editor";
      dashboardName = `Dashboard_DataView_Editor_${Date.now()}`;
      await setupTestDashboard(page, pm, dashboardName);

      await addSimplePanel(pm, PANEL, { save: false });
      // Positive control for the zero count below: the counter must see Apply's query.
      const applyRequests = await dv.countSearchRequestsDuring(() =>
        pm.dashboardPanelActions.applyAndWaitForSqlQuery()
      );
      expect(applyRequests, "Apply must be counted").toBeGreaterThan(0);

      await expect(dv.viewToggle(prefix)).toBeVisible();
      await expect(dv.editorLegendsBtn).toBeVisible();

      const requests = await dv.countSearchRequestsDuring(() => dv.switchToDataView(prefix));
      expect(requests, "switching to Data must reuse the applied result").toBe(0);
      await expect(dv.dataView(prefix)).toBeVisible();
      await expect(dv.dataViewHeader(prefix, X_COLUMN)).toBeVisible();
      await expect(dv.dataViewRows(prefix).first()).toBeVisible();
      await expect(dv.editorLegendsBtn).toHaveCount(0);

      await pm.chartTypeSelector.selectChartType("table");
      await expect(dv.viewToggle(prefix)).toHaveCount(0);
      await expect(dv.dataView(prefix)).toHaveCount(0);

      await pm.chartTypeSelector.selectChartType("line");
      await pm.dashboardPanelActions.applyAndWaitForSqlQuery();
      await expect(dv.viewToggle(prefix)).toBeVisible();
      await pm.dashboardPanelActions.savePanel();

      await pm.dashboardVariablesScoped.waitForPanelIdle(PANEL);
      await expect(dv.dataView("dashboard-panel", dv.panelContainer(PANEL))).toHaveCount(0);
      await expect(dv.panelChart(PANEL)).toBeVisible();

      testLogger.info("Test completed");
    }
  );
});
