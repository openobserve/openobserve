const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
import fs from "fs";
import path from "path";
import PageManager from "../../pages/page-manager";
import { ingestion } from "./utils/dashIngestion.js";
import { openStackedPanelWithoutBreakdown } from "./utils/panelErrorHelpers.js";
import { generateDashboardName } from "./utils/configPanelHelpers.js";
const { deleteDashboardsTitled } = require("../utils/dashboard-seed-api.js");

const STACKED_ERROR = "Add exactly one field on the X-Axis and breakdown for stacked and h-stacked charts";
const AREA_STACKED_ERROR = "Add exactly one field on the X-Axis and breakdown for area-stacked charts";
const STREAM = "e2e_automate";
const SAFE_CUSTOM_CHART = fs.readFileSync(path.join(__dirname, "../../../test-data/line.json"), "utf8");

test.describe.configure({ mode: "parallel" });

let dashboardName;

test.afterEach(async ({ page }) => {
  if (dashboardName) await deleteDashboardsTitled(page, "default", dashboardName);
  dashboardName = undefined;
});

const PANEL_NAME = "Error clear panel";

function openStackedPanel(page, pm) {
  return openStackedPanelWithoutBreakdown(page, pm, {
    dashboardName,
    stream: STREAM,
    panelName: PANEL_NAME,
    expectedError: STACKED_ERROR,
  });
}

test.describe("Panel editor errors follow the chart type", () => {
  test.beforeEach(async ({ page }) => {
    await navigateToBase(page);
    await ingestion(page);
    dashboardName = generateDashboardName();
  });

  test(
    "the stacked error is gone after switching to line",
    { tag: ["@dashboardPanelErrorBar", "@dashboards", "@P1", "@all"] },
    async ({ page }) => {
      const pm = new PageManager(page);
      await openStackedPanel(page, pm);

      await pm.chartTypeSelector.selectChartType("line");

      await expect(pm.dashboardPanelValidation.editorErrors).toHaveCount(0);
      await pm.dashboardPanelActions.applyDashboardBtn();
      await pm.dashboardPanelActions.waitForChartToRender();
      await expect(pm.dashboardPanelValidation.editorErrors).toHaveCount(0);
    },
  );

  test(
    "a custom chart saves after Apply failed on the previous chart type",
    { tag: ["@dashboardPanelErrorBar", "@dashboards", "@P1", "@all"] },
    async ({ page }) => {
      const pm = new PageManager(page);
      await openStackedPanel(page, pm);

      await pm.chartTypeSelector.selectChartType("custom_chart");
      await pm.dashboardPage.setCustomChartCode(SAFE_CUSTOM_CHART);
      await pm.dashboardPage.setDashboardPanelQuery(`select * from "${STREAM}"`);
      await expect(pm.dashboardPanelValidation.editorErrors).toHaveCount(0);

      await pm.dashboardPanelActions.savePanel();

      await expect(page).not.toHaveURL(/\/add_panel/);
      await expect(pm.dashboardPanelValidation.panelContainers).toHaveCount(1);
      await expect(pm.dashboardPanelValidation.panelByTitle(PANEL_NAME)).toBeVisible();
    },
  );

  test(
    "an invalid setup on the new chart type still shows its own error",
    { tag: ["@dashboardPanelErrorBar", "@dashboards", "@P2", "@all"] },
    async ({ page }) => {
      const pm = new PageManager(page);
      await openStackedPanel(page, pm);

      await pm.chartTypeSelector.selectChartType("area-stacked");
      await expect(pm.dashboardPanelValidation.editorErrors).toHaveCount(0);
      await pm.dashboardPanelActions.applyDashboardBtn();

      await expect(pm.dashboardPanelValidation.editorErrors).toHaveText(AREA_STACKED_ERROR);
    },
  );
});
