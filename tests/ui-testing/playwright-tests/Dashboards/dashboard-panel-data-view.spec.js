// Chart | Data switch (openobserve#16059): the panel menu, View panel and panel editor lay the
// query rows over the chart, per viewer, never saved, without re-querying.

const { test, expect, navigateToBase } = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
import { ingestion } from "./utils/dashIngestion.js";
import PageManager from "../../pages/page-manager.js";
import { waitForDashboardPage, deleteDashboard, addSimplePanel } from "./utils/dashCreation.js";
const { safeWaitForNetworkIdle } = require("../utils/wait-helpers.js");

const PANEL = "Panel1";
// The query builder aliases the line chart's histogram(_timestamp) x-axis as x_axis_1.
const X_COLUMN = "x_axis_1";

async function createDashboard(page, pm, suffix) {
  const dashboardName = `Dashboard_DataView_${suffix}_${Date.now()}`;
  await pm.dashboardList.menuItem("dashboards-item");
  await waitForDashboardPage(page);
  await pm.dashboardCreate.waitForDashboardUIStable();
  await pm.dashboardCreate.createDashboard(dashboardName);
  await pm.dashboardVariablesScoped.waitForAddPanelBtn();
  return dashboardName;
}

// The shared createLoadedDashboardWithPanel only builds line panels; these tests also need a table.
async function addLoadedPanel(page, pm, chartType = "line") {
  await addSimplePanel(pm, PANEL, { chartType });
  await pm.dashboardVariablesScoped.getAnyPanel(0).waitFor({ state: "visible", timeout: 15000 });
  await pm.dashboardVariablesScoped.waitForDashboardReady();
  await safeWaitForNetworkIdle(page, { timeout: 5000 });
  await pm.dashboardVariablesScoped.waitForPanelIdle(PANEL);
}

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
      await pm.dashboardCreate.backToDashboardList();
      await deleteDashboard(page, dashboardName);
    } catch (e) {
      testLogger.warn(`Cleanup of ${dashboardName} failed: ${e.message}`);
    }
  });

  test(
    "panel menu Show raw data lays the query rows over the chart and Show chart restores it without a new query",
    { tag: ["@dashboard-panel-data-view", "@all", "@dashboards", "@P0"] },
    async ({ page }) => {
      dashboardName = await createDashboard(page, pm, "Menu");
      await addLoadedPanel(page, pm);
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

      testLogger.info("Test completed");
    }
  );

  test(
    "Data view hides the legends and annotations buttons that act on the hidden chart",
    { tag: ["@dashboard-panel-data-view", "@all", "@dashboards", "@P1"] },
    async ({ page }) => {
      dashboardName = await createDashboard(page, pm, "Controls");
      await addLoadedPanel(page, pm);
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
      dashboardName = await createDashboard(page, pm, "Reload");
      await addLoadedPanel(page, pm);
      const container = dv.panelContainer(PANEL);

      await dv.clickMenuToggle(PANEL);
      await expect(dv.dataView("dashboard-panel", container)).toBeVisible();

      await page.reload();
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
      dashboardName = await createDashboard(page, pm, "Table");
      await addLoadedPanel(page, pm, "table");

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
      dashboardName = await createDashboard(page, pm, "ViewPanel");
      await addLoadedPanel(page, pm);

      await dv.openViewPanel(PANEL);
      await expect(dv.viewToggle(prefix)).toBeVisible();
      await expect(dv.dataView(prefix, dv.viewPanel)).toHaveCount(0);

      await dv.viewToggleData(prefix).click();
      await expect(dv.dataView(prefix, dv.viewPanel)).toBeVisible();
      await expect(dv.dataViewHeader(prefix, X_COLUMN, dv.viewPanel)).toBeVisible();
      await expect(dv.dataViewRows(prefix, dv.viewPanel).first()).toBeVisible();

      await dv.viewToggleChart(prefix).click();
      await expect(dv.dataView(prefix, dv.viewPanel)).toHaveCount(0);

      await dv.viewToggleData(prefix).click();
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
      dashboardName = await createDashboard(page, pm, "Editor");

      await addSimplePanel(pm, PANEL, { save: false });
      await pm.dashboardPanelActions.applyAndWaitForSqlQuery();

      await expect(dv.viewToggle(prefix)).toBeVisible();
      await expect(dv.editorLegendsBtn).toBeAttached();

      const requests = await dv.countSearchRequestsDuring(() => dv.viewToggleData(prefix).click());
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
