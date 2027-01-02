// Gauge display and error bugs found while testing PR #15819 (o2-enterprise#4381, fixed by PR #18637).
const { test, expect, navigateToBase } = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");
const { ensureMetricsIngested } = require("../../utils/shared-metrics-setup.js");
const { deleteDashboardsTitled } = require("../../utils/dashboard-seed-api.js");
import { buildPromQLPanel } from "../../Dashboards/utils/configPanelHelpers.js";

const NO_VALUE = "Not available";
const LONG_NUMBER = 123456789.12;
const STEP_COLOR = "#ff0000";
// The track draws a step's colour translucent, and its opacity depends on the theme.
const STEP_BAND_COLOR = /^rgba\(255, 0, 0, /;
const constantSeries = (host, value) => `label_replace(${value}, "host", "${host}", "", "")`;
const promqlQuery = (query) => ({
  ...seed.customQuery("cpu_usage", "metrics", query, {}),
  config: { promql_legend: "{host}", query_type: "range" },
});
const TWO_HOSTS = `${constantSeries("web", "vector(75)")} or ${constantSeries("db", "vector(25)")}`;
const promqlGauge = (title, queries, options = {}) =>
  seed.panel(`p_${title}`, title, "gauge", queries.map(promqlQuery), { queryType: "promql", ...options });

test.describe("Gauge display and errors (o2-enterprise#4381)", {
  tag: ["@bug-4381", "@P2", "@regression", "@dashboards", "@dashboardRegression"],
}, () => {
  test.describe.configure({ mode: "parallel" });

  let pm, gauge, run, stream, dashboardId;

  test.beforeAll(async () => {
    await ensureMetricsIngested();
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    run = seed.newRunId("e2e_gauge4381");
    stream = null;
    dashboardId = null;
    await navigateToBase(page);
    pm = new PageManager(page);
    gauge = pm.dashboardGauge;
  });

  test.afterEach(async ({ page }, testInfo) => {
    await seed.cleanupDashboardAndStreams([dashboardId], stream ? [[stream, "logs"]] : []);
    await deleteDashboardsTitled(page, "default", run);
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  async function openPanels(panels) {
    dashboardId = await seed.createDashboard(run, panels);
    // The seeded rows reach back 22 minutes, past the default 15-minute range.
    await pm.dashboardPointExplorer.openDashboard(seed.dashboardUrl(dashboardId));
  }

  async function seedRows(count, row) {
    stream = `${run}_rows`;
    await seed.ingestSpreadLogRows(stream, count, row);
  }

  const sqlGauge = (title, valueSql, options) =>
    seed.panel(`p_${title}`, title, "gauge", [
      seed.customQuery(stream, "logs", `SELECT name, ${valueSql} as value FROM "${stream}" GROUP BY name ORDER BY name`, {
        x: ["name"],
        y: ["value"],
      }),
    ], options);

  test("BUG-6: an invalid first PromQL query keeps the valid query's dials and names the real error", async () => {
    await openPanels([promqlGauge("partial", ["sum(vector(1)) +", TWO_HOSTS])]);

    await gauge.expectDials([{ name: "db", value: 25 }, { name: "web", value: 75 }], "partial");
    await expect(pm.dashboardNotices.panelNoticeChip("partial", "query-failed")).toBeVisible();
    await expect(pm.dashboardNotices.panelErrorIcon("partial")).toHaveCount(0);
    await pm.dashboardNotices.openNoticeTooltip("query-failed");
    await expect(pm.dashboardNotices.noticeDetail("query-failed")).toContainText("invalid promql query");
  });

  test("BUG-7: switching a new gauge from SQL to PromQL draws the dial without an error", async ({ page }) => {
    await buildPromQLPanel(page, pm, run, { chartType: "gauge", query: constantSeries("web", "vector(75)") });

    await gauge.expectDials([{ value: 75 }]);
    await expect(pm.dashboardPanelActions.dashboardErrorItems).toHaveCount(0);
  });

  test("BUG-3: a SQL row with a NULL value keeps its dial and shows the no-value text", async () => {
    const names = ["a", "b", "c"];
    await seedRows(3, (i) => ({ name: names[i] }));
    await openPanels([
      sqlGauge("nulls", "max(CASE WHEN name = 'a' THEN 80 WHEN name = 'b' THEN 40 ELSE NULL END)", {
        config: { no_value_replacement: NO_VALUE },
      }),
    ]);

    await gauge.expectDials([
      { name: "a", text: "80.00" },
      { name: "b", text: "40.00" },
      { name: "c", text: NO_VALUE },
    ], "nulls");
  });

  test("BUG-1 and BUG-2: the Circle shape hides end labels that would overlap and puts names below the ring", async () => {
    const config = { show_gauge_end_labels: true };
    await openPanels([
      promqlGauge("default", [TWO_HOSTS], { config }),
      promqlGauge("circle", [TWO_HOSTS], { config: { ...config, gauge_style: "circle" } }),
    ]);

    // The default arc is the control: the same labels fit there, so their absence on the circle is the shape's doing.
    await gauge.expectPaintedTexts({ present: ["0.00", "100.00"] }, "default");
    await gauge.expectPaintedTexts({ present: ["web", "db"], absent: ["0.00", "100.00"] }, "circle");
    await gauge.expectNamesBelowRing("circle");
  });

  test("BUG-8: a Neutral value keeps the threshold colour on the track", async () => {
    const query = promqlQuery(constantSeries("web", "vector(20)"));
    Object.assign(query.config, { min: -100, max: 100 });
    const thresholds = { mode: "absolute", showAs: "color_line", baseColor: null, steps: [{ value: 50, color: STEP_COLOR }] };
    const gaugeWith = (title, config) =>
      seed.panel(`p_${title}`, title, "gauge", [query], { queryType: "promql", config: { thresholds, ...config } });
    await openPanels([gaugeWith("plain", {}), gaugeWith("neutral", { gauge_neutral: 0 })]);

    const [plain] = await gauge.expectDials([{ name: "web", value: 20 }], "plain");
    const band = plain.trackBands.at(-1);
    expect(band, "the step's band runs from 50 to the end of the track").toEqual({
      from: 50,
      to: 100,
      color: expect.stringMatching(STEP_BAND_COLOR),
    });
    const [neutral] = await gauge.expectDials([{ name: "web", value: 20 }], "neutral");
    expect(neutral.trackBands.length, "the neutral fill splits the track").toBeGreaterThan(plain.trackBands.length);
    expect(neutral.trackBands.at(-1), "the band above 50 keeps its start and colour").toEqual(band);
  });

  test("BUG-4: long no-value text stays inside the ring", async () => {
    const query = `${TWO_HOSTS} or ${constantSeries("cache", "vector(0) / 0")}`;
    await openPanels([promqlGauge("novalue", [query], { config: { no_value_replacement: NO_VALUE }, w: 64, h: 9 })]);

    await gauge.expectDials([
      { name: "cache", text: NO_VALUE },
      { name: "db", text: "25.00" },
      { name: "web", text: "75.00" },
    ], "novalue");
    await gauge.expectValuesInsideRing("novalue");
  });

  test("BUG-5: long numbers on small dials are painted whole inside the ring", async () => {
    await seedRows(24, (i) => ({ name: `n${String(i).padStart(2, "0")}`, reading: LONG_NUMBER }));
    await openPanels([sqlGauge("small", "max(reading)", { w: 192, h: 18 })]);

    await gauge.expectDials(
      Array.from({ length: 24 }, (_, i) => ({ name: `n${String(i).padStart(2, "0")}`, text: String(LONG_NUMBER) })),
      "small",
    );
    await gauge.expectValuesInsideRing("small");
  });
});
