const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
import PageManager from "../../pages/page-manager";
import { cleanupTestDashboard } from "./utils/dashCreation.js";
import { HOSTMAP_HOSTS, HOSTMAP_ZONE } from "./utils/dashIngestion.js";
import {
  generateDashboardName,
  setupHostmapPanelWithConfig,
  reopenPanelConfig,
} from "./utils/configPanelHelpers.js";
const testLogger = require("../utils/test-logger.js");
const { deleteDashboardsTitled } = require("../utils/dashboard-seed-api.js");

const CELL_COUNT = HOSTMAP_HOSTS.length;
// Natural order puts hm-host-2 before hm-host-10, where a plain string sort would not.
const BY_NAME = ["hm-host-1", "hm-host-2", "hm-host-10", "hm-host-3", "hm-host-4"];
// rack-b holds the hottest host (95), so it leads once groups sort by value.
const BY_VALUE = ["hm-host-3", "hm-host-4", "hm-host-10", "hm-host-1", "hm-host-2"];
const PEAK_CPU = Object.fromEntries(HOSTMAP_HOSTS.map(({ host, cpu }) => [host, cpu]));
const RACK_OF = Object.fromEntries(HOSTMAP_HOSTS.map(({ host, rack }) => [host, rack]));
const HOTTEST_HOST = "hm-host-3";
const COOLEST_HOST = "hm-host-4";
// HOSTMAP_DEFAULT_COLOR's "red" and "green" stops, as ECharts resolves them.
const SCALE_HOT_FILL = "rgb(255, 0, 0)";
const SCALE_COOL_FILL = "rgb(0, 128, 0)";

test.describe.configure({ mode: "parallel" });

// Inline cleanup runs only when the test body passes, so a failed test would leak its dashboard.
let dashboardName;

test.afterEach(async ({ page }) => {
  if (dashboardName) await deleteDashboardsTitled(page, "default", dashboardName);
  dashboardName = undefined;
});

test.describe("ConfigPanel — Host Map", () => {
  test.beforeEach(async ({ page }) => {
    await navigateToBase(page);
  });

  test("draws one cell per host, grouped by rack in natural name order, with default options", { tag: ["@dashboards", "@hostmapConfig", "@P0", "@smoke"] }, async ({ page }) => {
    const pm = new PageManager(page);
    const configs = pm.dashboardPanelConfigs;
    const actions = pm.dashboardPanelActions;
    dashboardName = generateDashboardName();

    await setupHostmapPanelWithConfig(page, pm, dashboardName);
    await actions.waitForChartToRender();
    const cells = await actions.waitForHostmapCells(CELL_COUNT);
    testLogger.info("Default host map cells", { cells });

    expect(cells.map((cell) => cell.name)).toEqual(BY_NAME);
    for (const cell of cells) {
      expect(cell.groups).toEqual([RACK_OF[cell.name]]);
      expect(cell.value).toBe(PEAK_CPU[cell.name]);
      expect(cell.shape).toBe("rect");
      expect(cell.label).toBeNull();
    }
    // The default scale runs green to red across the panel's values, so its ends land on the coolest and hottest hosts.
    const fills = Object.fromEntries(cells.map((cell) => [cell.name, cell.fill]));
    expect(fills[HOTTEST_HOST]).toBe(SCALE_HOT_FILL);
    expect(fills[COOLEST_HOST]).toBe(SCALE_COOL_FILL);

    await configs.expectHostmapOption("reduction", "last");
    await configs.expectHostmapOption("groupSort", "name");
    await configs.expectHostmapOption("cellSort", "name");
    await configs.expectHostmapOption("cellShape", "square");
    await configs.expectHostmapOption("cellLabel", "none");
    expect(await configs.getHostmapOptionLabels("reduction")).toEqual(["Last", "Avg", "Min", "Max"]);
    expect(await configs.getHostmapOptionLabels("groupSort")).toEqual(["Name", "Highest value"]);
    expect(await configs.getHostmapOptionLabels("cellShape")).toEqual(["Square", "Hexagon"]);
    expect(await configs.getHostmapOptionLabels("cellLabel")).toEqual(["None", "Name", "Value"]);
    await expect(configs.hostmapCellLabelHint).toBeVisible();

    // Entity and group-by labels name PromQL series; the SQL builder takes them from X and Breakdown.
    await expect(configs.hostmapEntityLabel).toHaveCount(0);
    await expect(configs.hostmapGroupByFirst).toHaveCount(0);
    await expect(configs.hostmapGroupBySecond).toHaveCount(0);

    await actions.savePanel();
    await cleanupTestDashboard(page, pm, dashboardName);
  });

  test("Highest value sorts groups and cells by their peak, and persists after save", { tag: ["@dashboards", "@hostmapConfig", "@P1"] }, async ({ page }) => {
    const pm = new PageManager(page);
    const configs = pm.dashboardPanelConfigs;
    const actions = pm.dashboardPanelActions;
    dashboardName = generateDashboardName();

    await setupHostmapPanelWithConfig(page, pm, dashboardName);
    await actions.waitForChartToRender();
    await actions.waitForHostmapCells(CELL_COUNT);

    await configs.selectHostmapOption("groupSort", "Highest value", "value");
    await configs.selectHostmapOption("cellSort", "Highest value", "value");
    await actions.applyAndGetHostmapCells(CELL_COUNT);
    await actions.expectHostmapCellNames(BY_VALUE);
    await actions.savePanel();

    testLogger.info("Verifying value sorting persists after save");
    await reopenPanelConfig(page, pm);
    await configs.expectHostmapOption("groupSort", "value");
    await configs.expectHostmapOption("cellSort", "value");
    await actions.waitForChartToRender();
    await actions.waitForHostmapCells(CELL_COUNT);
    await actions.expectHostmapCellNames(BY_VALUE);

    await actions.savePanel();
    await cleanupTestDashboard(page, pm, dashboardName);
  });

  test("hexagon cells carry name or value labels, and persist after save", { tag: ["@dashboards", "@hostmapConfig", "@P1"] }, async ({ page }) => {
    const pm = new PageManager(page);
    const configs = pm.dashboardPanelConfigs;
    const actions = pm.dashboardPanelActions;
    dashboardName = generateDashboardName();

    await setupHostmapPanelWithConfig(page, pm, dashboardName);
    await actions.waitForChartToRender();
    await actions.waitForHostmapCells(CELL_COUNT);

    await configs.selectHostmapOption("cellShape", "Hexagon", "hexagon");
    await configs.selectHostmapOption("cellLabel", "Name", "name");
    await actions.applyAndGetHostmapCells(CELL_COUNT);
    const named = await actions.waitForHostmapCellsMatching(
      (cells) => cells.every((cell) => cell.shape === "polygon" && Boolean(cell.label)),
      "hexagon cells never drew their name labels",
    );
    // Shared prefixes are trimmed to fit, but sibling labels must stay distinct.
    expect(new Set(named.map((cell) => cell.label)).size).toBe(CELL_COUNT);

    await configs.selectHostmapOption("cellLabel", "Value", "value");
    await actions.applyAndGetHostmapCells(CELL_COUNT);
    const valued = await actions.waitForHostmapCellsMatching(
      (cells) => cells.every((cell, index) => Boolean(cell.label) && cell.label !== named[index].label),
      "cells never swapped their name labels for value labels",
    );
    // Value labels use the panel's default of 2 decimals.
    expect(valued.map((cell) => [cell.name, cell.label])).toEqual(
      named.map((cell) => [cell.name, PEAK_CPU[cell.name].toFixed(2)]),
    );
    expect(valued.map((cell) => cell.shape)).toEqual(Array(CELL_COUNT).fill("polygon"));
    await actions.savePanel();

    testLogger.info("Verifying hexagon shape and value labels persist after save");
    await reopenPanelConfig(page, pm);
    await configs.expectHostmapOption("cellShape", "hexagon");
    await configs.expectHostmapOption("cellLabel", "value");
    await actions.waitForChartToRender();
    const reopened = await actions.waitForHostmapCellsMatching(
      (cells) => cells.length === CELL_COUNT && cells.every((cell) => cell.shape === "polygon"),
      "reopened host map never drew hexagon cells",
      30000,
    );
    expect(reopened).toHaveLength(CELL_COUNT);

    await actions.savePanel();
    await cleanupTestDashboard(page, pm, dashboardName);
  });

  test("Breakdown takes at most two group levels", { tag: ["@dashboards", "@hostmapConfig", "@P1"] }, async ({ page }) => {
    const pm = new PageManager(page);
    const actions = pm.dashboardPanelActions;
    dashboardName = generateDashboardName();

    await setupHostmapPanelWithConfig(page, pm, dashboardName);
    // The same field is checked on both sides, so only the second level filling Breakdown can disable it.
    await expect(await pm.chartTypeSelector.revealFieldAxisButton("host", "b")).not.toHaveAttribute("aria-disabled", "true");
    await pm.chartTypeSelector.clearFieldSearch();
    await pm.chartTypeSelector.searchAndAddField("zone", "b");

    await expect(await pm.chartTypeSelector.revealFieldAxisButton("host", "b")).toHaveAttribute("aria-disabled", "true");
    await pm.chartTypeSelector.clearFieldSearch();

    await actions.applyAndGetHostmapCells(CELL_COUNT);
    const nested = await actions.waitForHostmapCellsMatching(
      (cells) => cells.every((cell) => cell.groups.length === 2),
      "cells never nested under rack, then zone",
    );
    expect(nested.map((cell) => [cell.name, ...cell.groups])).toEqual(
      BY_NAME.map((host) => [host, RACK_OF[host], HOSTMAP_ZONE]),
    );

    await actions.savePanel();
    await cleanupTestDashboard(page, pm, dashboardName);
  });
});
