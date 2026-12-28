const { test, expect, navigateToBase } = require("../utils/enhanced-baseFixtures.js");
import {
  ingestionForMaps,
  ingestionForMapRegions,
  ingestionForMapMetric,
  MAP_UNKNOWN_REGIONS,
} from "./utils/dashIngestion.js";

import { waitForDashboardPage, deleteDashboard, setupTestDashboard } from "./utils/dashCreation.js";
import {
  buildPromQLPanel,
  discardAndCleanupTestDashboard,
  reopenPanelConfig,
  waitForPanelRenderSettled,
} from "./utils/configPanelHelpers.js";

import PageManager from "../../pages/page-manager";
const testLogger = require('../utils/test-logger.js');

// Each test runs in parallel (mode: "parallel" below), so the name must be
// generated fresh per test — a single shared name causes cross-test races
// where one test's create/delete collides with another's mid-flight.
const generateDashboardName = () =>
  "Dashboard_" + Math.random().toString(36).substr(2, 9);

test.describe.configure({ mode: "parallel" });

const UNMATCHED = "unmatched-regions";
const PANEL = "Regions map";

test.describe("dashboard maps testcases", () => {
  let pm;
  let dashboardName;
  let stream;

  test.beforeEach(async ({ page }) => {
    testLogger.debug("Test setup - beforeEach hook executing");
    await navigateToBase(page);
    await page.waitForTimeout(1000);
    await ingestionForMaps(page);
    await page.waitForTimeout(2000);

    // navigateToBase() alone can land on the wrong org's page on cloud (the
    // stored session's "last active org" wins over the org_identifier query
    // param on a bare root load) — force the correct org context with an
    // explicit navigation to a real feature page, same as dashboard.spec.js's
    // beforeEach does via its post-ingestion page.goto(logsUrl).
    await page.goto(
      `${process.env["ZO_BASE_URL"]}/web/dashboards?org_identifier=${process.env["ORGNAME"]}&folder=default`
    );
    await page.waitForLoadState("domcontentloaded");
    pm = new PageManager(page);
    dashboardName = null;
    stream = null;
  });

  test.afterEach(async ({ page }) => {
    // The latitude/longitude test deletes its own dashboard and leaves these unset.
    if (!dashboardName) return;
    try {
      await discardAndCleanupTestDashboard(page, dashboardName);
    } finally {
      await pm.apiCleanup.deleteStream(stream.name, stream.type);
    }
  });

  const startMapTest = (streamType = "logs") => {
    dashboardName = generateDashboardName();
    stream = { name: `e2e_maps_${dashboardName.toLowerCase()}`, type: streamType };
    return stream.name;
  };

  test("Should display the correct location when entering latitude and longitude values", async ({
    page,
  }) => {
    // Instantiate PageManager with the current page
    const pm = new PageManager(page);
    const randomDashboardName = generateDashboardName();

    // select dashboard
    await pm.dashboardList.menuItem("dashboards-item");

    // Wait for dashboard page
    await waitForDashboardPage(page);

    // Add new dashboard
    await pm.dashboardCreate.createDashboard(randomDashboardName);
    await pm.dashboardCreate.addPanel();

    await pm.chartTypeSelector.selectChartType("maps");

    // Add new dashboard
    await pm.chartTypeSelector.selectStreamType("logs");
    await pm.chartTypeSelector.selectStream("geojson");

    await pm.chartTypeSelector.searchAndAddField("country", "x");
    await pm.chartTypeSelector.searchAndAddField("ip", "y");
    await pm.chartTypeSelector.searchAndAddField("country", "filter");

    // Apply Country Filter
    await pm.dashboardFilter.applyListConditionBySearch(0, "country", "India", "India");

    // Apply Dashboard Changes

    await pm.dashboardPanelActions.applyDashboardBtn();

    await pm.dashboardPanelActions.waitForChartToRender();

    // Click on Map at Specific Position
    await pm.chartTypeSelector.clickMapCanvas({ x: 19.0748, y: 72.8856 });

    // Save panel

    await pm.dashboardPanelActions.addPanelName(randomDashboardName);
    await pm.dashboardPanelActions.savePanel();

    // Delete Dashboard
    await pm.dashboardCreate.backToDashboardList();
    await deleteDashboard(page, randomDashboardName);
  });

  const buildRegionsMap = async (page) => {
    const streamName = startMapTest();
    await ingestionForMapRegions(page, streamName);
    await setupTestDashboard(page, pm, dashboardName);
    await pm.dashboardCreate.addPanel();
    await pm.chartTypeSelector.selectChartType("maps");
    await pm.chartTypeSelector.selectStreamType("logs");
    await pm.chartTypeSelector.selectStream(streamName);
    await pm.chartTypeSelector.searchAndAddField("country", "x");
    await pm.chartTypeSelector.searchAndAddField("hits", "y");
    await pm.dashboardPanelActions.addPanelName(PANEL);
    await pm.dashboardPanelActions.applyDashboardBtn();
    expect(await waitForPanelRenderSettled(page, pm), "panel never finished loading").toBe(true);
    await pm.chartTypeSelector.expectMapDrawn();
  };

  test("SQL map lists only the names that match no country, in the editor and on the saved dashboard, and drops the notice on another chart type", {
    tag: ["@dashboard", "@dashboardMaps", "@P1", "@all"],
  }, async ({ page }) => {
    await buildRegionsMap(page);

    await pm.dashboardNotices.expectNoticeText(UNMATCHED, "3 not on the map");
    await pm.dashboardNotices.expectNoticeNames(UNMATCHED, MAP_UNKNOWN_REGIONS);
    testLogger.info("Notice lists only the unknown names");

    await pm.dashboardPanelActions.savePanel();
    await pm.dashboardNotices.expectPanelNoticeText(PANEL, UNMATCHED, "3 not on the map");
    testLogger.info("Notice is shown on the saved dashboard");

    await reopenPanelConfig(page, pm);
    await pm.dashboardNotices.expectNoticeText(UNMATCHED, "3 not on the map");
    await pm.chartTypeSelector.selectChartType("bar");
    await pm.dashboardNotices.expectNoNotice(UNMATCHED);
  });

  test("PromQL map zooms on scroll only while pan and zoom is on, reports the unlabeled series, and keeps pan and zoom off after save", {
    tag: ["@dashboard", "@dashboardMaps", "@P1", "@all"],
  }, async ({ page }) => {
    const streamName = startMapTest("metrics");
    const configs = pm.dashboardPanelConfigs;
    await ingestionForMapMetric(page, streamName);
    await buildPromQLPanel(page, pm, dashboardName, {
      chartType: "maps",
      panelName: PANEL,
      query: streamName,
      stream: streamName,
    });
    await configs.openConfigPanel();
    await configs.expectMapRoam(true);

    await configs.setMapsNameLabel("country");
    await pm.dashboardPanelActions.applyDashboardBtn();
    expect(await waitForPanelRenderSettled(page, pm), "panel never finished loading").toBe(true);
    await pm.chartTypeSelector.expectMapDrawn();
    await pm.chartTypeSelector.expectMapZoomsOnScroll();

    await configs.toggleMapRoam();
    await pm.dashboardPanelActions.applyDashboardBtn();
    expect(await waitForPanelRenderSettled(page, pm), "panel never finished loading").toBe(true);
    await pm.chartTypeSelector.expectMapDrawn();
    await pm.chartTypeSelector.expectMapIgnoresScroll();
    testLogger.info("Scrolling zooms the map only while pan and zoom is on");

    await pm.dashboardNotices.expectNoticeText(UNMATCHED, "1 not on the map");
    await pm.dashboardNotices.expectNoticeDetails(UNMATCHED, ["Atlantis", "1 series has no country label"]);
    testLogger.info("Notice reports the unknown name and the unlabeled series");

    await pm.dashboardPanelActions.savePanel();
    await reopenPanelConfig(page, pm);
    await configs.expectMapRoam(false);
  });

  test("map is redrawn when the theme changes", {
    tag: ["@dashboard", "@dashboardMaps", "@P2", "@all"],
  }, async ({ page }) => {
    await buildRegionsMap(page);
    const before = await pm.chartTypeSelector.getMapImage();

    await pm.themePage.toggleThemeMode();
    await pm.chartTypeSelector.expectMapRepainted(before);
    await pm.chartTypeSelector.expectMapDrawn();
    await pm.dashboardNotices.expectNoticeText(UNMATCHED, "3 not on the map");
  });

  // Blocked by bug #18548 (map stays blank after a reload); change test.skip to test once it is fixed.
  test.skip("map is drawn after reloading a dashboard that has only maps", {
    tag: ["@dashboard", "@dashboardMaps", "@P1", "@all"],
  }, async ({ page }) => {
    await buildRegionsMap(page);
    await pm.dashboardPanelActions.savePanel();
    await pm.chartTypeSelector.expectMapDrawn();

    await page.reload();
    await pm.dashboardNotices.expectPanelNoticeText(PANEL, UNMATCHED, "3 not on the map");
    testLogger.info("Panel data is back after the reload");
    await pm.chartTypeSelector.expectMapDrawn();
  });
});
