const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  TracesRegressionPage,
  slantedLabelLegendOverlaps,
} = require("../../../pages/tracesPages/tracesRegressionPage.js");
const {
  uniqueTraceStream,
  ingestLogsAndWait,
  deleteTraceStream,
  drillDownLogRows,
} = require("../../../pages/tracesPages/tracesFixtures.js");
const { searchStream } = require("../../utils/traces-api.js");
const { deleteStreamOrFail } = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { decodedSqlOf } = require("../../../pages/tracesPages/tracesPage.js");

// Drill down is the Logs page's view of plugins/traces/metrics/TracesAnalysisDashboard.vue.
const ROWS = 40;
const FIELDS = ["level", "svc_name", "reason", "msg", "code"];
test.describe("Drill down dimensions and empty states (#16952)", () => {
  test.describe.configure({ mode: "serial" });
  const stream = uniqueTraceStream("16952");
  let tr;
  let pm;

  test.beforeAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    await ingestLogsAndWait(request, stream, drillDownLogRows(ROWS));
    await request.dispose();
  });

  test.afterAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    await deleteTraceStream(request, stream, "logs");
    await request.dispose();
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    tr = new TracesRegressionPage(page);
    pm = new PageManager(page);
  });

  test(
    "clicking a dimension's name selects it and charts it, and clicking again removes it",
    {
      tag: ["@bug-16952", "@P2", "@regression", "@logsRegression"],
    },
    async ({ page }) => {
      await tr.openLogs(stream);
      await tr.runLogsSearch();
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();

      const selected = await tr.selectedDimensionNames();
      const field = FIELDS.find((f) => !selected.includes(f));
      expect(
        field,
        `Precondition: one seeded field must start unselected (selected: ${selected})`,
      ).toBeTruthy();

      const charted = tr.waitForSearchMentioning(field);
      await tr.clickDimensionName(field);
      await expect
        .poll(() => tr.isDimensionSelected(field), {
          message: `clicking the name "${field}" must select it`,
        })
        .toBe(true);
      expect(
        await charted,
        `selecting "${field}" by its name must query that dimension for its chart`,
      ).toBe(true);

      await tr.clickDimensionName(field);
      await expect
        .poll(() => tr.isDimensionSelected(field), {
          message: `clicking the name "${field}" again must unselect it`,
        })
        .toBe(false);
    },
  );

  test(
    "unselecting every dimension shows the illustrated empty state with its hint",
    {
      tag: ["@bug-16952", "@P2", "@regression", "@logsRegression"],
    },
    async ({ page }) => {
      await tr.openLogs(stream);
      await tr.runLogsSearch();
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();

      for (const field of await tr.selectedDimensionNames())
        await tr.dimensionCheckbox(field).click();
      await expect.poll(() => tr.selectedDimensionNames()).toEqual([]);

      const empty = pm.logsPage.drillDownNoDimensionsState();
      await expect(empty).toBeVisible();
      await expect(
        empty,
        "the empty state must say what to do next",
      ).toContainText("Tick a dimension on the left to compare its values");
    },
  );

  test(
    "Drill down with no results keeps the stream picker inside the Insights header",
    {
      tag: ["@bug-16952", "@P2", "@regression", "@logsRegression"],
    },
    async ({ page }) => {
      await tr.openLogs(stream, "level = 'no_such_level'");
      await tr.runLogsSearch();
      await tr.openDrillDown();

      const row = pm.logsPage.drillDownStreamRow();
      await expect(
        row,
        "with no results the stream picker row is shown",
      ).toBeVisible({ timeout: 15000 });
      await expect(
        row,
        "the stream picker must sit in a titled Insights header, not alone in its own bar",
      ).toContainText("Insights");
    },
  );

  test(
    "slanted category labels on the comparison charts stay clear of the Baseline/Selected legend",
    {
      tag: ["@bug-16952", "@P2", "@regression", "@logsRegression"],
    },
    async ({ page }) => {
      // At 1600x900 each comparison panel is short enough for slanted labels to reach the legend.
      await page.setViewportSize({ width: 1600, height: 900 });
      await tr.recordCanvasText();
      await tr.openLogs(stream);
      await tr.runLogsSearch();
      await tr.untilSearchesSettle(() => tr.brushLogsHistogram(0.4, 0.7));
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();
      await expect(
        pm.logsPage.drillDownSelectedRangeChip(),
        "Precondition: the brush opens Drill down as a Baseline/Selected comparison",
      ).toBeVisible();
      if (!(await tr.isDimensionSelected("reason")))
        await tr.untilSearchesSettle(() =>
          tr.dimensionCheckbox("reason").click(),
        );

      let charts = [];
      await expect
        .poll(
          async () => {
            charts = (await tr.canvasTextBoxes()).filter(
              (texts) =>
                texts.some((t) => t.text === "Baseline") &&
                texts.some((t) => t.rotated),
            );
            return charts.length;
          },
          {
            timeout: 30000,
            message:
              "Precondition: a comparison chart with slanted labels and its legend is drawn",
          },
        )
        .toBeGreaterThan(0);

      const overlaps = slantedLabelLegendOverlaps(charts);
      expect(
        overlaps,
        "no slanted category label may be drawn over the legend",
      ).toEqual([]);
    },
  );

  test(
    "picked dimensions survive a Run, a reload and a time change, and ride in the URL",
    {
      tag: ["@bug-16987", "@P2", "@regression", "@logsRegression"],
    },
    async ({ page }) => {
      await tr.openLogs(stream);
      await tr.runLogsSearch();
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();

      const initial = await tr.selectedDimensionNames();
      const extra = FIELDS.filter((f) => !initial.includes(f)).slice(0, 2);
      expect(
        extra.length,
        `Precondition: two seeded fields start unselected (selected: ${initial})`,
      ).toBe(2);
      for (const field of extra)
        await tr.untilSearchesSettle(() => tr.dimensionCheckbox(field).click());
      const picked = [...initial, ...extra].sort();
      await expect
        .poll(async () => (await tr.selectedDimensionNames()).sort())
        .toEqual(picked);
      await expect
        .poll(() =>
          (new URL(page.url()).searchParams.get("drilldown_dims") || "")
            .split(",")
            .sort(),
        )
        .toEqual(picked);

      await tr.runLogsSearch();
      await tr.waitForDrillDownDashboard();
      await expect
        .poll(async () => (await tr.selectedDimensionNames()).sort(), {
          message: "Run must keep the picked dimensions",
        })
        .toEqual(picked);

      await page.reload();
      await tr.waitForDrillDownDashboard();
      await expect
        .poll(async () => (await tr.selectedDimensionNames()).sort(), {
          message: "a reload must restore the picked dimensions from the URL",
        })
        .toEqual(picked);

      expect(
        new URL(page.url()).searchParams.get("period"),
        "Setup: the page opens on the last 6 hours",
      ).toBe("6h");
      await pm.logsPage.clickDateTimeButton();
      const pickedRange = await pm.logsPage.clickRelative1HourOrFallback();
      await tr.runLogsSearch();
      await expect
        .poll(() => new URL(page.url()).searchParams.get("period"), {
          message: `picking ${pickedRange} must change the time range`,
        })
        .toBe(pickedRange === "Last 1 hour" ? "1h" : "15m");
      await tr.waitForDrillDownDashboard();
      await expect
        .poll(async () => (await tr.selectedDimensionNames()).sort(), {
          message: "a time change must keep the picked dimensions",
        })
        .toEqual(picked);
    },
  );
});

const SERVICES = ["api", "web", "db", "auth"];
// Baseline is scaled to the brushed window, so a dense burst outside the brush puts every Baseline row above its Selected row.
function brushComparisonRows() {
  const nowMs = Date.now();
  const rows = [];
  SERVICES.forEach((service, rank) => {
    for (let minute = 40; minute < 270; minute += 10 - rank)
      rows.push({
        _timestamp: (nowMs - minute * 60000) * 1000,
        service,
        status: 500,
      });
    for (let i = 0; i < 60 - rank * 10; i++)
      rows.push({
        _timestamp: (nowMs - (5 + (i % 20)) * 60000) * 1000,
        service,
        status: 500,
      });
  });
  for (let minute = 40; minute < 270; minute += 5)
    rows.push({
      _timestamp: (nowMs - minute * 60000) * 1000,
      service: "cache",
      status: 200,
    });
  return rows;
}

test.describe("Drill down after a histogram brush (#16987)", () => {
  test.describe.configure({ mode: "serial" });
  const stream = uniqueTraceStream("16987dd");
  let tr;
  let pm;

  test.beforeAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    await ingestLogsAndWait(request, stream, brushComparisonRows());
    await request.dispose();
  });

  test.afterAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    try {
      await deleteStreamOrFail(
        request,
        getOrgIdentifier() || "default",
        stream,
      );
    } finally {
      await request.dispose();
    }
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    tr = new TracesRegressionPage(page);
    pm = new PageManager(page);
  });

  test(
    "every value keeps its Selected bar next to its Baseline bar",
    {
      tag: ["@bug-16987", "@P2", "@regression", "@logsRegression"],
    },
    async ({ page }) => {
      await tr.openLogs(stream, "status = 500");
      await tr.runLogsSearch();
      await tr.untilSearchesSettle(() => tr.brushLogsHistogram(0.3, 0.6));
      const comparison = page.waitForResponse(
        (r) => {
          const sql = decodedSqlOf(r.request())?.sql || "";
          return (
            sql.includes("'Selected' AS series") &&
            /CAST\(service AS VARCHAR\)/.test(sql)
          );
        },
        { timeout: 60000 },
      );
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();
      if (!(await tr.isDimensionSelected("service")))
        await tr.dimensionCheckbox("service").click();

      const response = await comparison;
      const sql = decodedSqlOf(response.request()).sql;
      const ranges = [
        ...sql.matchAll(/_timestamp >= (\d+) AND _timestamp <= (\d+)/g),
      ].map((m) => [Number(m[1]), Number(m[2])]);
      const [selStart, selEnd] = ranges.sort(
        (a, b) => a[1] - a[0] - (b[1] - b[0]),
      )[0];
      const expected = await searchStream(
        page.request,
        `SELECT service, count(*) AS c FROM "${stream}" WHERE status = 500 AND _timestamp >= ${selStart} AND _timestamp <= ${selEnd} GROUP BY service`,
        { type: "logs", startUs: selStart, endUs: selEnd + 1 },
      );
      const expectedSelected = Object.fromEntries(
        expected.hits.map((h) => [h.service, h.c]),
      );
      expect(
        Object.keys(expectedSelected).sort(),
        "Precondition: the brushed window holds rows of every service",
      ).toEqual([...SERVICES].sort());

      const hits = pm.logsPage.parseStreamedHits(await response.text());
      const series = (name) =>
        Object.fromEntries(
          hits
            .filter((h) => h.series === name)
            .map((h) => [h.value, h.trace_count]),
        );
      expect(
        series("Selected"),
        "every service keeps its Selected count",
      ).toEqual(expectedSelected);
      expect(Object.keys(series("Baseline")).sort()).toEqual(
        [...SERVICES].sort(),
      );
    },
  );
});
