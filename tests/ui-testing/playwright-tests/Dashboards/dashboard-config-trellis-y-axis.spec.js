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

const CELL_COUNT = TRELLIS_Y_AXIS_SERVICES.length;
// One row of cells, so in a shared scale only the first column carries Y labels.
const COLUMNS = CELL_COUNT;
const AUTO = "__auto__";

const cellFor = (cells, service) => cells.find((cell) => cell.name.includes(service));
const sharesOneRange = (cells) => cells.every((cell) => cell.max === cells[0].max && cell.min === cells[0].min);
const labelledCellCount = (cells) => cells.filter((cell) => cell.labelsShown).length;
// "cache" has 1/100th of "api"'s rows; an independent cell fits its own peak instead of api's.
const fitsOwnData = (cells) => {
  const api = cellFor(cells, "api");
  const cache = cellFor(cells, "cache");
  return Boolean(api && cache) && cache.max * 10 < api.max;
};
const isSharedScale = (cells) => sharesOneRange(cells) && labelledCellCount(cells) === 1;
const isIndependentScale = (cells) => fitsOwnData(cells) && labelledCellCount(cells) === CELL_COUNT;

test.describe.configure({ mode: "parallel" });

test.describe("ConfigPanel — Trellis Y-axis scale", () => {
  test.beforeEach(async ({ page }) => {
    await navigateToBase(page);
  });

  test("appears only with a trellis layout, defaults to Auto and shares one Y range", { tag: ["@dashboards", "@trellisYAxis", "@P0", "@smoke"] }, async ({ page }) => {
    const pm = new PageManager(page);
    const configs = pm.dashboardPanelConfigs;
    const actions = pm.dashboardPanelActions;
    const dashboardName = generateDashboardName();

    await setupTrellisYAxisPanelWithConfig(page, pm, dashboardName);
    await expect(configs.trellisYAxisMode).toHaveCount(0);

    await configs.selectCustomTrellisLayout(COLUMNS);
    await configs.expectTrellisYAxisMode(AUTO);
    expect(await configs.getTrellisYAxisModeLabels()).toEqual(["Auto", "Shared", "Independent"]);

    await actions.applyDashboardBtn();
    await actions.waitForChartToRender();
    const cells = await actions.waitForTrellisValueAxes(
      CELL_COUNT,
      isSharedScale,
      "Auto trellis cells never shared one Y range with labels on the first column only",
    );
    testLogger.info("Auto trellis value axes", { cells });
    expect(fitsOwnData(cells)).toBe(false);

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
    const dashboardName = generateDashboardName();

    await setupTrellisYAxisPanelWithConfig(page, pm, dashboardName);
    await configs.selectCustomTrellisLayout(COLUMNS);
    await configs.selectTrellisYAxisMode("Independent", "independent");
    await actions.applyDashboardBtn();
    await actions.waitForChartToRender();
    const cells = await actions.waitForTrellisValueAxes(
      CELL_COUNT,
      isIndependentScale,
      "Independent trellis cells never fitted their own data with labels on every cell",
    );
    testLogger.info("Independent trellis value axes", { cells });
    expect(sharesOneRange(cells)).toBe(false);
    await actions.savePanel();

    testLogger.info("Verifying Independent Y-axis scale persists after save");
    await reopenPanelConfig(page, pm);
    await configs.expectTrellisYAxisMode("independent");
    await actions.waitForChartToRender();
    await actions.waitForTrellisValueAxes(
      CELL_COUNT,
      isIndependentScale,
      "reopened panel lost its independent Y ranges",
    );

    await actions.savePanel();
    await cleanupTestDashboard(page, pm, dashboardName);
  });

  test("Shared persists after save and renders like Auto; switching back to Auto is saved too", { tag: ["@dashboards", "@trellisYAxis", "@P1"] }, async ({ page }) => {
    const pm = new PageManager(page);
    const configs = pm.dashboardPanelConfigs;
    const actions = pm.dashboardPanelActions;
    const dashboardName = generateDashboardName();

    await setupTrellisYAxisPanelWithConfig(page, pm, dashboardName);
    await configs.selectCustomTrellisLayout(COLUMNS);
    await configs.selectTrellisYAxisMode("Shared", "shared");
    await actions.applyDashboardBtn();
    await actions.waitForChartToRender();
    await actions.waitForTrellisValueAxes(
      CELL_COUNT,
      isSharedScale,
      "Shared trellis cells never shared one Y range",
    );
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
    await actions.waitForTrellisValueAxes(
      CELL_COUNT,
      isSharedScale,
      "reopened Auto panel never shared one Y range",
    );

    await actions.savePanel();
    await cleanupTestDashboard(page, pm, dashboardName);
  });
});
