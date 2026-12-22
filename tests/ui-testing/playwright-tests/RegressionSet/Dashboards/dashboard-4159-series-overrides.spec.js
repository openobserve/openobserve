// Series Overrides: per-axis bounds and stacks, legend clicks on hidden series, and the Series Formatting dialog (ENT #4159, PR #18345).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");
const fixtures = require("../../utils/series-override-fixtures.js");

const PANEL_ID = "p_series_overrides";
const ALL_SERIES = Object.keys(fixtures.PEAKS);
const SHOWN_SERIES = ALL_SERIES.filter((name) => name !== "hid_c");
const STACKED_RULE_COUNT = 5;

const axisOf = (chart, position) =>
  chart.axes.find((axis) => axis.position === position);

test.describe(
  "Series Overrides axis, stack, legend and dialog fixes (ENT #4159)",
  {
    tag: ["@bug-4159", "@P2", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_so4159");
    const stream = `${run}_series`;
    const dashboards = {};

    test.beforeAll(async () => {
      test.setTimeout(180000);
      await seed.ingestSpreadLogRows(
        stream,
        fixtures.ROW_COUNT,
        fixtures.seriesRow,
      );
      const create = (name, panel) =>
        seed.createDashboard(`${run}_${name}`, [panel]);
      dashboards.softMax = await create(
        "soft_max",
        fixtures.boundedAxisPanel(PANEL_ID, stream, { y_axis_max: 10 }),
      );
      dashboards.hardMax = await create(
        "hard_max",
        fixtures.boundedAxisPanel(PANEL_ID, stream, { y_axis_hard_max: 10 }),
      );
      dashboards.stacked = await create(
        "stacked",
        fixtures.stackedHiddenPanel(PANEL_ID, stream),
      );
      dashboards.empty = await create(
        "empty",
        fixtures.emptyResultPanel(PANEL_ID, stream),
      );
    });

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
    });

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams(Object.values(dashboards), [
        [stream, "logs"],
      ]);
    });

    test("a soft max widens the left axis only to the series that stay on it", async ({
      page,
    }) => {
      const pm = new PageManager(page);
      await pm.dashboardSeriesOverrides.openDashboard(
        seed.dashboardUrl(dashboards.softMax),
        ALL_SERIES.length,
      );

      const chart = await pm.dashboardSeriesOverrides.waitForChart(
        (c) => axisOf(c, "right")?.max >= fixtures.RIGHT_PEAK * 0.99,
        "the right axis never fitted its own series",
      );
      testLogger.info("Soft max axes", { axes: chart.axes });
      const left = axisOf(chart, "left");
      expect(left.max).toBeGreaterThanOrEqual(fixtures.LEFT_PEAK * 0.99);
      expect(left.max).toBeLessThan(fixtures.LEFT_PEAK * 2);
    });

    test("a hard max bounds the left axis and leaves the right axis its own range", async ({
      page,
    }) => {
      const pm = new PageManager(page);
      await pm.dashboardSeriesOverrides.openDashboard(
        seed.dashboardUrl(dashboards.hardMax),
        ALL_SERIES.length,
      );

      const chart = await pm.dashboardSeriesOverrides.waitForChart(
        (c) => axisOf(c, "left")?.max === 10,
        "the left axis never took the hard max",
      );
      testLogger.info("Hard max axes", { axes: chart.axes });
      expect(axisOf(chart, "right").max).toBeGreaterThanOrEqual(
        fixtures.RIGHT_PEAK * 0.99,
      );
    });

    test("a stack group with series on both axes stacks each axis on its own", async ({
      page,
    }) => {
      const pm = new PageManager(page);
      const chart = await pm.dashboardSeriesOverrides.openDashboard(
        seed.dashboardUrl(dashboards.stacked),
        SHOWN_SERIES.length,
      );
      testLogger.info("Stacked chart", chart);

      const stacksOn = (axis) =>
        new Set(
          chart.series
            .filter((s) => s.axis === axis && /^(left|right)_/.test(s.name))
            .map((s) => s.stack),
        );
      const leftStacks = stacksOn("left");
      const rightStacks = stacksOn("right");
      expect(leftStacks.size).toBe(1);
      expect(rightStacks.size).toBe(1);
      expect([...leftStacks][0]).not.toBe([...rightStacks][0]);
      // left_a + left_b stack to 50; a stack shared with the right axis would reach past 700.
      expect(axisOf(chart, "left").max).toBeLessThan(fixtures.LEFT_PEAK * 4);
    });

    test("legend clicks isolate, show and re-hide a series hidden from the chart", async ({
      page,
    }) => {
      const pm = new PageManager(page);
      const overrides = pm.dashboardSeriesOverrides;
      await overrides.openDashboard(
        seed.dashboardUrl(dashboards.stacked),
        SHOWN_SERIES.length,
      );

      await overrides.clickLegend("left_a");
      await overrides.expectDrawnSeries(["left_a"]);

      await overrides.clickLegend("hid_c");
      await overrides.expectDrawnSeries(["hid_c"]);

      await overrides.clickLegend("hid_c");
      await overrides.expectDrawnSeries(SHOWN_SERIES);

      await overrides.clickLegend("right_big");
      await overrides.expectDrawnSeries(["right_big"]);
    });

    test("Save jumps to the invalid regex rule, and a new regex rule takes the keyboard", async ({
      page,
    }) => {
      const pm = new PageManager(page);
      const overrides = pm.dashboardSeriesOverrides;
      await overrides.openPanelEditor(dashboards.stacked, PANEL_ID);
      await pm.dashboardPanelConfigs.openConfigPanel();
      await overrides.openDialog();

      await overrides.addRegexRule();
      await expect(overrides.matchValueField).toBeFocused();
      await page.keyboard.type("dev([");
      await expect(overrides.matchValueField).toHaveValue("dev([");

      await overrides.ruleRow(0).click();
      await expect(overrides.matchValueField).toHaveValue("^right");
      await overrides.saveDialog();

      await expect(overrides.dialog).toBeVisible();
      await expect(overrides.matchValueField).toHaveValue("dev([");
      await expect(overrides.matchValueField).toBeFocused();
      await expect(overrides.matchValueField).toBeInViewport();
      await expect(
        overrides.ruleRowError(STACKED_RULE_COUNT),
      ).toBeVisible();
    });

    test("out-of-range width and fill opacity show a message and block Save", async ({
      page,
    }) => {
      const pm = new PageManager(page);
      const overrides = pm.dashboardSeriesOverrides;
      await overrides.openPanelEditor(dashboards.stacked, PANEL_ID);
      await pm.dashboardPanelConfigs.openConfigPanel();
      await overrides.openDialog();
      await overrides.ruleRow(0).click();

      await expect(overrides.fillOpacityField).toHaveAttribute(
        "placeholder",
        "Default",
      );
      expect(
        await overrides.placeholderFits(overrides.fillOpacityField),
      ).toBe(true);

      await overrides.lineWidthField.fill("-5");
      await overrides.fillOpacityField.fill("250");
      await expect(overrides.lineWidthError).toContainText("between 0 and 20");
      await expect(overrides.fillOpacityError).toContainText(
        "between 0 and 100",
      );
      await overrides.saveDialog();
      await expect(overrides.dialog).toBeVisible();
      await expect(overrides.ruleRowError(0)).toBeVisible();

      await overrides.lineWidthField.fill("20");
      await overrides.fillOpacityField.fill("100");
      await expect(overrides.lineWidthError).toBeHidden();
      await expect(overrides.fillOpacityError).toBeHidden();
      await overrides.saveDialog();
      await expect(overrides.dialog).toBeHidden();
    });

    test("a query that ran and returned nothing says so instead of asking to run it", async ({
      page,
    }) => {
      const pm = new PageManager(page);
      const overrides = pm.dashboardSeriesOverrides;
      await overrides.openPanelEditor(dashboards.empty, PANEL_ID);
      await pm.dashboardPanelActions.applyDashboardBtn();
      await pm.dashboardPanelActions.waitForChartToRender();
      await pm.dashboardPanelConfigs.openConfigPanel();
      await overrides.openDialog();

      await overrides.addTrigger.click();
      await expect(overrides.addMenuEmpty).toHaveText(
        "The query returned no series.",
      );
      await overrides.addRegexItem.click();
      await page.keyboard.type("abc");
      await expect(overrides.matchLine).toHaveText(
        "The query returned no series.",
      );
    });
  },
);
