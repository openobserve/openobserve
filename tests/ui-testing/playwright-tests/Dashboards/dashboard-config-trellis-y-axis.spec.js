const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
import PageManager from "../../pages/page-manager";
import { cleanupTestDashboard } from "./utils/dashCreation.js";
import { TRELLIS_Y_AXIS_SERVICES } from "./utils/dashIngestion.js";
import {
  generateDashboardName,
  setupTrellisYAxisPanelWithConfig,
  reopenPanelConfig,
} from "./utils/configPanelHelpers.js";
const testLogger = require("../utils/test-logger.js");
const { deleteDashboardsTitled } = require("../utils/dashboard-seed-api.js");

const CELL_COUNT = TRELLIS_Y_AXIS_SERVICES.length;
// One row of cells, so in a shared scale only the first column carries Y labels.
const COLUMNS = CELL_COUNT;
const AUTO = "__auto__";
const SERVICE_NAMES = TRELLIS_Y_AXIS_SERVICES.map(({ service }) => service);

test.describe.configure({ mode: "parallel" });

// Inline cleanup runs only when the test body passes, so a failed test would leak its dashboard.
let dashboardName;

test.afterEach(async ({ page }) => {
  if (dashboardName) await deleteDashboardsTitled(page, "default", dashboardName);
  dashboardName = undefined;
});

test.describe("ConfigPanel — Trellis Y-axis scale", () => {
  test.beforeEach(async ({ page }) => {
    await navigateToBase(page);
  });

  test("appears only with a trellis layout, defaults to Auto and shares one Y range", { tag: ["@dashboards", "@trellisYAxis", "@P0", "@smoke"] }, async ({ page }) => {
    const pm = new PageManager(page);
    const configs = pm.dashboardPanelConfigs;
    const actions = pm.dashboardPanelActions;
    dashboardName = generateDashboardName();

    await setupTrellisYAxisPanelWithConfig(page, pm, dashboardName);
    await expect(configs.trellisYAxisMode).toHaveCount(0);

    await configs.selectCustomTrellisLayout(COLUMNS);
    await configs.expectTrellisYAxisMode(AUTO);
    expect(await configs.getTrellisYAxisModeLabels()).toEqual(["Auto", "Shared", "Independent"]);

    await actions.applyDashboardBtn();
    await actions.waitForChartToRender();
    const cells = await actions.waitForTrellisSharedScale(CELL_COUNT, COLUMNS, "Auto trellis cells never shared one Y range");
    testLogger.info("Auto trellis value axes", { cells });
    expect(cells.map((cell) => cell.name).sort()).toEqual([...SERVICE_NAMES].sort());

    // Time shifts turn trellis off, so its Y-axis scale goes with it.
    await configs.addTimeShift();
    await expect(configs.trellisYAxisMode).toHaveCount(0);

    await actions.savePanel();
    await cleanupTestDashboard(page, pm, dashboardName);
  });

  test("Independent fits each cell to its own data, labels every cell, and persists after save", { tag: ["@dashboards", "@trellisYAxis", "@P1"] }, async ({ page }) => {
    const pm = new PageManager(page);
    const configs = pm.dashboardPanelConfigs;
    const actions = pm.dashboardPanelActions;
    dashboardName = generateDashboardName();

    await setupTrellisYAxisPanelWithConfig(page, pm, dashboardName);
    await configs.selectCustomTrellisLayout(COLUMNS);
    await configs.selectTrellisYAxisMode("Independent", "independent");
    await actions.applyDashboardBtn();
    await actions.waitForChartToRender();
    const cells = await actions.waitForTrellisIndependentScale(CELL_COUNT);
    testLogger.info("Independent trellis value axes", { cells });
    const maxOf = Object.fromEntries(cells.map((cell) => [cell.name, cell.max]));
    // "cache" has 1/100th of "api"'s rows, so its own range sits far below api's.
    expect(maxOf.cache * 10).toBeLessThan(maxOf.api);
    await actions.savePanel();

    testLogger.info("Verifying Independent Y-axis scale persists after save");
    await reopenPanelConfig(page, pm);
    await configs.expectTrellisYAxisMode("independent");
    await actions.waitForChartToRender();
    await actions.waitForTrellisIndependentScale(CELL_COUNT, "reopened panel lost its independent Y ranges");

    await actions.savePanel();
    await cleanupTestDashboard(page, pm, dashboardName);
  });

  test("Shared persists after save and renders like Auto; switching back to Auto is saved too", { tag: ["@dashboards", "@trellisYAxis", "@P1"] }, async ({ page }) => {
    const pm = new PageManager(page);
    const configs = pm.dashboardPanelConfigs;
    const actions = pm.dashboardPanelActions;
    dashboardName = generateDashboardName();

    await setupTrellisYAxisPanelWithConfig(page, pm, dashboardName);
    await configs.selectCustomTrellisLayout(COLUMNS);
    await configs.selectTrellisYAxisMode("Shared", "shared");
    await actions.applyDashboardBtn();
    await actions.waitForChartToRender();
    await actions.waitForTrellisSharedScale(CELL_COUNT, COLUMNS, "Shared trellis cells never shared one Y range");
    await actions.savePanel();

    testLogger.info("Verifying Shared Y-axis scale persists after save");
    await reopenPanelConfig(page, pm);
    await configs.expectTrellisYAxisMode("shared");
    await configs.selectTrellisYAxisMode("Auto", AUTO);
    await actions.applyDashboardBtn();
    await actions.waitForChartToRender();
    await actions.savePanel();

    testLogger.info("Verifying Auto replaces the saved Shared scale");
    await reopenPanelConfig(page, pm);
    await configs.expectTrellisYAxisMode(AUTO);
    await actions.waitForChartToRender();
    await actions.waitForTrellisSharedScale(CELL_COUNT, COLUMNS, "reopened Auto panel never shared one Y range");

    await actions.savePanel();
    await cleanupTestDashboard(page, pm, dashboardName);
  });
});
