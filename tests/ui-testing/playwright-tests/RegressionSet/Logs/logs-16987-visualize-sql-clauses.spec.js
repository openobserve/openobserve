const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  ingestRows,
  waitForSearchable,
  deleteStreamOrFail,
} = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_16987_viz_${Math.random().toString(36).slice(2, 8)}`;
const COUNTS = { api: 200, web: 150, db: 130, auth: 100 };
const MINUTE_US = 60e6;

function seedRows() {
  const nowUs = Date.now() * 1000;
  return Object.entries(COUNTS).flatMap(([service, count]) =>
    Array.from({ length: count }, (_, i) => ({
      _timestamp: nowUs - (5 + (i % 40)) * MINUTE_US,
      service,
    })),
  );
}

const chartTotal = (hits) =>
  hits.reduce(
    (sum, hit) =>
      sum +
      Object.values(hit)
        .filter((v) => typeof v === "number")
        .reduce((a, b) => a + b, 0),
    0,
  );

// The toolbar's "Visualize" tab is the Build page; the timechart tab behind timechart_enabled is off by default.
test.describe("Visualize keeps the SQL clauses and the time it charts (#16987)", () => {
  test.describe.configure({ mode: "serial" });
  const rows = seedRows();
  let pm;

  test.beforeAll(async ({ request }) => {
    await ingestRows(request, ORG, STREAM, rows);
    await waitForSearchable(request, ORG, STREAM, rows.length);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "a GROUP BY ... HAVING query charts only the groups HAVING keeps",
    { tag: ["@bug-16987", "@P2", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithSqlQuery(
        STREAM,
        `SELECT service, count(*) AS c FROM "${STREAM}" GROUP BY service HAVING count(*) > 120`,
        "1h",
      );
      await pm.logsPage.runQueryAndWaitForResults();
      expect(
        await pm.logsPage.getResultHitsCount(),
        "Setup: the search itself keeps 3 of the 4 services",
      ).toBe(3);

      const sent = pm.logsPage.trackSearchRequests({ stream: STREAM });
      await pm.logsPage.clickBuildToggle();
      await expect
        .poll(() => sent.filter((r) => !r.histogram).length, {
          timeout: 30000,
          message: "the Build tab must send its chart query",
        })
        .toBeGreaterThan(0);
      await pm.logsPage.expectTrackedSearchesSettled(sent);

      const charts = sent.filter((r) => !r.histogram);
      expect(
        charts
          .map((r) => r.sql)
          .filter((sql) => !/HAVING\b.*>\s*120/i.test(sql)),
        "no chart query may drop the HAVING clause",
      ).toEqual([]);
      const response = await charts.at(-1).req.response();
      const bars = pm.logsPage.parseStreamedHits(await response.text());
      expect(bars.length, "the chart holds one bar per kept service").toBe(3);
    },
  );

  test(
    "a time change on Visualize marks Run pending, and Run charts the new window",
    { tag: ["@bug-16987", "@P2", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithSqlQuery(
        STREAM,
        `SELECT service, count(*) AS c FROM "${STREAM}" GROUP BY service`,
        "1h",
      );
      await pm.logsPage.runQueryAndWaitForResults();

      const sent = pm.logsPage.trackSearchRequests({ stream: STREAM });
      await pm.logsPage.clickBuildToggle();
      await expect
        .poll(() => sent.filter((r) => !r.histogram).length, {
          timeout: 30000,
          message: "Visualize must chart the query",
        })
        .toBeGreaterThan(0);
      await pm.logsPage.expectTrackedSearchesSettled(sent);
      await pm.logsPage.expectVisualizeRunPending(false);

      const before = sent.length;
      await pm.logsPage.clickDateTimeButton();
      await pm.logsPage.clickRelative15MinButton();
      await pm.logsPage.expectVisualizeRunPending(true);
      testLogger.info("Visualize after the time change", {
        reran: sent.length > before,
      });

      const beforeRun = sent.length;
      await pm.logsPage.clickVisualizeRefresh();
      await expect
        .poll(() => sent.slice(beforeRun).filter((r) => !r.histogram).length, {
          timeout: 30000,
          message: "Run must re-chart",
        })
        .toBeGreaterThan(0);
      await pm.logsPage.expectTrackedSearchesSettled(sent);
      await pm.logsPage.expectVisualizeRunPending(false);

      const chart = sent
        .slice(beforeRun)
        .filter((r) => !r.histogram)
        .at(-1);
      const windowUs = chart.endTime - chart.startTime;
      expect(
        Math.abs(windowUs - 15 * MINUTE_US),
        `the chart asks for the 15-minute window, not ${windowUs / MINUTE_US} min`,
      ).toBeLessThan(MINUTE_US);
      const inWindow = rows.filter(
        (r) => r._timestamp >= chart.startTime && r._timestamp < chart.endTime,
      ).length;
      expect(
        inWindow,
        "Precondition: the new window holds fewer rows than the old one",
      ).toBeLessThan(rows.length);
      const bars = pm.logsPage.parseStreamedHits(
        await (await chart.req.response()).text(),
      );
      expect(chartTotal(bars), "the chart totals are the new window's").toBe(
        inWindow,
      );
    },
  );
});
