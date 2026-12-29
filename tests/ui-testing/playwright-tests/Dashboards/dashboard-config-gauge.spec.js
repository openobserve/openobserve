// Gauge range mode, end labels, value mappings and PromQL readings (PR #15819, issue #15799).
const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
import PageManager from "../../pages/page-manager";
import {
  generateDashboardName,
  setupGaugeDialsPanelWithConfig,
  setupPromQLChartWithConfig,
  reopenPanelConfig,
} from "./utils/configPanelHelpers.js";
const testLogger = require("../utils/test-logger.js");
const { ensureMetricsIngested } = require("../utils/shared-metrics-setup.js");
const { deleteDashboardsTitled } = require("../utils/dashboard-seed-api.js");

const RANGE_ERROR = "Gauge min value must be lower than max value";
const LOAD_DIALS = [
  { name: "api", value: 40 },
  { name: "db", value: 90 },
  { name: "web", value: 150 },
];
const withRange = (min, max) => LOAD_DIALS.map((dial) => ({ ...dial, min, max }));

// Constant expressions, so each reading is exact and does not depend on ingested samples.
const constantSeries = (host, value) => `label_replace(${value}, "host", "${host}", "", "")`;
const ONE_SERIES = constantSeries("web", "vector(75)");
// A PromQL panel takes its unit from the selected stream, and the auto-picked one can add "%" or "ms" to the text.
const UNITLESS_STREAM = "up";
const SERIES_WITH_NAN = `${ONE_SERIES} or ${constantSeries("cache", "vector(0) / 0")}`;

test.describe.configure({ mode: "parallel" });

test.describe("ConfigPanel — Gauge range, end labels and mappings", {
  tag: ["@dashboardConfigGauge", "@dashboards", "@all"],
}, () => {
  let pm, configs, actions, gauge, dashboardName;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    configs = pm.dashboardPanelConfigs;
    actions = pm.dashboardPanelActions;
    gauge = pm.dashboardGauge;
    dashboardName = generateDashboardName();
  });

  // Runs for failed tests too, so no dashboard leaks.
  test.afterEach(async ({ page }, testInfo) => {
    await deleteDashboardsTitled(page, "default", dashboardName);
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test("a new gauge is Fixed 0 to 100 with end labels off", { tag: ["@P1"] }, async ({ page }) => {
    await setupGaugeDialsPanelWithConfig(page, pm, dashboardName);

    await configs.expectConfigSelectValue(configs.gaugeRangeModeTrigger, "fixed");
    expect(await configs.getConfigSelectOptionLabels("dashboard-config-gauge-range-mode")).toEqual(["Fixed", "Auto"]);
    await expect(configs.gaugeMin).toBeVisible();
    await expect(configs.gaugeMax).toBeVisible();
    await configs.expectConfigToggle(configs.gaugeEndLabels, false);
    await expect(configs.valueMapping).toBeVisible();

    await gauge.expectDials(withRange(0, 100).map((dial) => ({ ...dial, endLabels: false })));
  });

  test("Auto range spans every dial, hides min and max, and survives a save", { tag: ["@P0", "@smoke"] }, async ({ page }) => {
    await setupGaugeDialsPanelWithConfig(page, pm, dashboardName);
    await gauge.expectDials(withRange(0, 100));

    await configs.selectGaugeRangeMode("Auto");
    await expect(configs.gaugeMin).toBeHidden();
    await expect(configs.gaugeMax).toBeHidden();
    await actions.applyDashboardBtn();
    await gauge.expectDials(withRange(0, 150));

    await actions.savePanel();
    testLogger.info("Verifying the auto range on the dashboard and after reopening the panel");
    await gauge.expectDials(withRange(0, 150));
    await reopenPanelConfig(page, pm);
    await configs.expectConfigSelectValue(configs.gaugeRangeModeTrigger, "auto");
    await expect(configs.gaugeMin).toBeHidden();

    await configs.selectGaugeRangeMode("Fixed");
    await expect(configs.gaugeMin).toBeVisible();
    await actions.applyDashboardBtn();
    await gauge.expectDials(withRange(0, 100));
  });

  test("Auto range starts at the smallest value when it is negative", { tag: ["@P1"] }, async ({ page }) => {
    await setupGaugeDialsPanelWithConfig(page, pm, dashboardName, { valueField: "delta" });

    await configs.selectGaugeRangeMode("Auto");
    await actions.applyDashboardBtn();
    await gauge.expectDials([
      { name: "api", value: -20, min: -20, max: 150 },
      { name: "db", value: 60, min: -20, max: 150 },
      { name: "web", value: 150, min: -20, max: 150 },
    ]);
  });

  test("Auto range gives a single dial a round top above its value", { tag: ["@P1"] }, async ({ page }) => {
    await setupGaugeDialsPanelWithConfig(page, pm, dashboardName, { groupBy: null });

    await configs.selectGaugeRangeMode("Auto");
    await actions.applyDashboardBtn();
    // A top of 150 would draw the only dial permanently full.
    await gauge.expectDials([{ value: 150, min: 0, max: 200 }]);
  });

  test("a Fixed max of 0 is kept after a save instead of turning into 100", { tag: ["@P1"] }, async ({ page }) => {
    await setupGaugeDialsPanelWithConfig(page, pm, dashboardName, { valueField: "delta" });

    await configs.selectGuageMin("-100");
    await configs.selectGuageMax("0");
    await actions.applyDashboardBtn();
    const expected = ["api", "db", "web"].map((name) => ({ name, min: -100, max: 0 }));
    await gauge.expectDials(expected);

    await actions.savePanel();
    await gauge.expectDials(expected);
    await reopenPanelConfig(page, pm);
    await expect(configs.gaugeMinField).toHaveValue("-100");
    await expect(configs.gaugeMaxField).toHaveValue("0");
  });

  test("a Fixed min that is not below max blocks the save until it is corrected", { tag: ["@P0"] }, async ({ page }) => {
    await setupGaugeDialsPanelWithConfig(page, pm, dashboardName);

    for (const [min, max] of [["20", "10"], ["50", "50"]]) {
      await configs.selectGuageMin(min);
      await configs.selectGuageMax(max);
      await actions.savePanelExpectingBlocked(RANGE_ERROR);
      testLogger.info("Save blocked", { min, max });
    }

    await configs.selectGuageMax("200");
    await actions.dismissErrorToasts();
    await actions.applyDashboardBtn();
    await expect(actions.dashboardErrorItems).toHaveCount(0);
    await gauge.expectDials(withRange(50, 200));
    await actions.savePanel();
    await expect(page).not.toHaveURL(/\/add_panel/);
    await gauge.expectDials(withRange(50, 200));
  });

  test("Auto range ignores an inverted min and max, so the panel still saves", { tag: ["@P1"] }, async ({ page }) => {
    await setupGaugeDialsPanelWithConfig(page, pm, dashboardName);
    await configs.selectGuageMin("20");
    await configs.selectGuageMax("10");

    await configs.selectGaugeRangeMode("Auto");
    await actions.applyDashboardBtn();
    await gauge.expectDials(withRange(0, 150));
    await actions.savePanel();
    await expect(page).not.toHaveURL(/\/add_panel/);
    await gauge.expectDials(withRange(0, 150));
  });

  // The Max field passes OInput an error-message without the `error` flag, so the message never renders.
  test.fixme("an inverted Fixed range is explained beside the Max field", { tag: ["@P2"] }, async ({ page }) => {
    await setupGaugeDialsPanelWithConfig(page, pm, dashboardName);
    await expect(configs.gaugeMaxError).toBeHidden();

    await configs.selectGuageMin("20");
    await configs.selectGuageMax("10");
    await expect(configs.gaugeMaxError).toHaveText(RANGE_ERROR);
    await configs.selectGuageMax("200");
    await expect(configs.gaugeMaxError).toBeHidden();
  });

  test("end labels print the min and max on every dial and survive a save", { tag: ["@P1"] }, async ({ page }) => {
    await setupGaugeDialsPanelWithConfig(page, pm, dashboardName);
    // Bounds no dial reads, so a painted 5 or 310 can only be an end label.
    await configs.selectGuageMin("5");
    await configs.selectGuageMax("310");
    await actions.applyDashboardBtn();
    await gauge.expectDials(withRange(5, 310));
    await gauge.expectPaintedTexts({ absent: ["5.00", "310.00"] });

    await configs.setConfigToggle(configs.gaugeEndLabels, true);
    await actions.applyDashboardBtn();
    await gauge.expectDials(withRange(5, 310).map((dial) => ({ ...dial, endLabels: true })));
    await gauge.expectPaintedTexts({ present: ["5.00", "310.00"] });

    await actions.savePanel();
    await gauge.expectPaintedTexts({ present: ["5.00", "310.00"] });
    await reopenPanelConfig(page, pm);
    await configs.expectConfigToggle(configs.gaugeEndLabels, true);
    await configs.setConfigToggle(configs.gaugeEndLabels, false);
    await actions.applyDashboardBtn();
    await gauge.expectPaintedTexts({ absent: ["5.00", "310.00"] });
  });

  test("end labels hide on dials too small for them and return when the panel grows", { tag: ["@P2"] }, async ({ page }) => {
    await setupGaugeDialsPanelWithConfig(page, pm, dashboardName);
    await configs.setConfigToggle(configs.gaugeEndLabels, true);
    await actions.applyDashboardBtn();
    await actions.savePanel();
    const dials = (endLabels) => LOAD_DIALS.map((dial) => ({ ...dial, endLabels }));
    const full = page.viewportSize();
    await gauge.expectDials(dials(true));

    await page.setViewportSize({ width: 600, height: full.height });
    await gauge.expectDials(dials(false));

    await page.setViewportSize(full);
    await gauge.expectDials(dials(true));
  });

  test("a value mapping sets the dial's text and colour ahead of a threshold", { tag: ["@P1"] }, async ({ page }) => {
    await setupGaugeDialsPanelWithConfig(page, pm, dashboardName);
    // The step at 80 colours both db and web; only web is mapped.
    await configs.addThresholdStep(80);
    await actions.applyDashboardBtn();
    await gauge.expectDials(LOAD_DIALS);
    await expect
      .poll(async () => {
        const [api, db, web] = await gauge.getDials();
        return db.color === web.color && api.color !== db.color;
      }, { message: "db and web take the threshold step colour" })
      .toBe(true);
    const stepColor = (await gauge.getDials())[1].color;

    await configs.configureValueMapping({ value: "150", text: "Overloaded" });
    await actions.applyDashboardBtn();
    const mapped = [
      { name: "api", text: "40.00" },
      { name: "db", text: "90.00", color: stepColor },
      { name: "web", text: "Overloaded" },
    ];
    const [, , web] = await gauge.expectDials(mapped);
    expect(web.color, "the mapping colour outranks the step colour").not.toBe(stepColor);

    await actions.savePanel();
    await gauge.expectDials([mapped[0], mapped[1], { ...mapped[2], color: web.color }]);
    await gauge.expectPaintedTexts({ present: ["Overloaded"], absent: ["150.00"] });
  });

  test.describe("PromQL", () => {
    test.beforeAll(async () => {
      await ensureMetricsIngested();
    });

    test("an instant query shows the real reading, and a NaN series shows no value", { tag: ["@P0"] }, async ({ page }) => {
      await setupPromQLChartWithConfig(page, pm, dashboardName, { chartType: "gauge", query: SERIES_WITH_NAN, stream: UNITLESS_STREAM });
      await configs.selectPromqlQueryType("Instant");
      await actions.applyDashboardBtn();

      // Before #15819 an instant gauge read 0 for every series.
      const expected = [{ value: null, text: "-" }, { value: 75, text: "75.00" }];
      const readings = async () => (await gauge.getDials()).map(({ value, text }) => ({ value, text }));
      await expect.poll(readings, { timeout: 30000 }).toEqual(expected);

      await actions.savePanel();
      await expect.poll(readings, { timeout: 30000 }).toEqual(expected);
    });

    test("the aggregation reduces a range query but not an instant one", { tag: ["@P1"] }, async ({ page }) => {
      await setupPromQLChartWithConfig(page, pm, dashboardName, { chartType: "gauge", query: ONE_SERIES, stream: UNITLESS_STREAM });
      await gauge.expectDials([{ value: 75 }]);

      // A constant series spans 0, so this reading proves the reducer ran.
      await configs.selectAggregation("Range (max - min)");
      await actions.applyDashboardBtn();
      await gauge.expectDials([{ value: 0 }]);

      await configs.selectPromqlQueryType("Instant");
      await actions.applyDashboardBtn();
      await gauge.expectDials([{ value: 75 }]);
    });

    test("Auto range follows the PromQL readings", { tag: ["@P1"] }, async ({ page }) => {
      const query = `${ONE_SERIES} or ${constantSeries("db", "vector(320)")}`;
      await setupPromQLChartWithConfig(page, pm, dashboardName, { chartType: "gauge", query, stream: UNITLESS_STREAM });
      await configs.selectGaugeRangeMode("Auto");
      await actions.applyDashboardBtn();
      await expect
        .poll(async () => (await gauge.getDials()).map(({ value, min, max }) => ({ value, min, max })), { timeout: 30000 })
        .toEqual(expect.arrayContaining([{ value: 75, min: 0, max: 320 }, { value: 320, min: 0, max: 320 }]));
    });
  });
});
