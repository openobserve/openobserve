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
  serviceCountRows,
  chartTotal,
} = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_16987_viz_${Math.random().toString(36).slice(2, 8)}`;
const COUNTS = { api: 200, web: 150, db: 130, auth: 100 };
const MINUTE_US = 60e6;
// Visualize charts search as "dashboards"; an auto-run logs search with the same SQL must not stand in for one.
const isChartSearch = (r) => !r.histogram && r.searchType !== "ui";

// The toolbar's "Visualize" tab is the Build page; the timechart tab behind timechart_enabled is off by default.
test.describe("Visualize keeps the SQL clauses and the time it charts (#16987)", () => {
  test.describe.configure({ mode: "serial" });
  const rows = serviceCountRows(COUNTS);
  let pm;
  // Chrome may flag an answered chart stream as aborted and drop its body, so the rows the chart holds are read instead.
  const chartState = async (...keys) => {
    const state = await pm.logsPage.getVisualizeChartState();
    const held = state?.rows ?? [];
    const all = {
      loading: state?.loading ?? true,
      bars: held.length,
      total: chartTotal(held),
    };
    return Object.fromEntries(keys.map((k) => [k, all[k]]));
  };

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
        .poll(() => sent.filter(isChartSearch).length, {
          timeout: 30000,
          message: "the Build tab must send its chart query",
        })
        .toBeGreaterThan(0);
      await pm.logsPage.expectTrackedSearchesSettled(sent);

      const charts = sent.filter(isChartSearch);
      expect(
        charts
          .map((r) => r.sql)
          .filter((sql) => !/HAVING\b.*>\s*120/i.test(sql)),
        "no chart query may drop the HAVING clause",
      ).toEqual([]);
      await expect
        .poll(() => chartState("loading", "bars"), {
          timeout: 30000,
          message: "the chart holds one bar per kept service",
        })
        .toEqual({ loading: false, bars: 3 });
    },
  );

  test(
    "a GROUP BY ... ORDER BY ... LIMIT query charts only the LIMIT's groups",
    { tag: ["@bug-16987", "@P2", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithSqlQuery(
        STREAM,
        `SELECT service, count(*) AS c FROM "${STREAM}" GROUP BY service ORDER BY c DESC LIMIT 2`,
        "1h",
      );
      await pm.logsPage.runQueryAndWaitForResults();
      expect(
        await pm.logsPage.getResultHitsCount(),
        "Setup: the search itself keeps 2 of the 4 services",
      ).toBe(2);

      const sent = pm.logsPage.trackSearchRequests({ stream: STREAM });
      await pm.logsPage.clickBuildToggle();
      await expect
        .poll(() => sent.filter(isChartSearch).length, {
          timeout: 30000,
          message: "the Build tab must send its chart query",
        })
        .toBeGreaterThan(0);
      await pm.logsPage.expectTrackedSearchesSettled(sent);

      const charts = sent.filter(isChartSearch);
      expect(
        charts.map((r) => r.sql).filter((sql) => !/\bLIMIT\s+2\b/i.test(sql)),
        "no chart query may drop the LIMIT clause",
      ).toEqual([]);
      await expect
        .poll(() => chartState("loading", "bars", "total"), {
          timeout: 30000,
          message:
            "the chart holds 2 bars, the two largest services (api 200 + web 150)",
        })
        .toEqual({ loading: false, bars: 2, total: COUNTS.api + COUNTS.web });
    },
  );

  test(
    "a count(DISTINCT ...) query charts the distinct count, not the row count",
    { tag: ["@bug-16987", "@P2", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithSqlQuery(
        STREAM,
        `SELECT count(DISTINCT service) AS n FROM "${STREAM}"`,
        "1h",
      );
      await pm.logsPage.runQueryAndWaitForResults();

      const sent = pm.logsPage.trackSearchRequests({ stream: STREAM });
      await pm.logsPage.clickBuildToggle();
      await expect
        .poll(() => sent.filter(isChartSearch).length, {
          timeout: 30000,
          message: "the Build tab must send its chart query",
        })
        .toBeGreaterThan(0);
      await pm.logsPage.expectTrackedSearchesSettled(sent);

      const charts = sent.filter(isChartSearch);
      expect(
        charts
          .map((r) => r.sql)
          .filter((sql) => !/count\s*\(\s*distinct\b/i.test(sql)),
        "no chart query may drop DISTINCT from the count",
      ).toEqual([]);
      await expect
        .poll(() => chartState("loading", "total"), {
          timeout: 30000,
          message:
            "the chart value is the 4 distinct services, not the row count",
        })
        .toEqual({ loading: false, total: Object.keys(COUNTS).length });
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
        .poll(() => sent.filter(isChartSearch).length, {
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
      const reruns = () => sent.slice(beforeRun).filter(isChartSearch);
      await expect
        .poll(() => reruns().length, {
          timeout: 30000,
          message: "Run must re-chart",
        })
        .toBeGreaterThan(0);
      await pm.logsPage.expectTrackedSearchesSettled(sent);
      await pm.logsPage.expectVisualizeRunPending(false);

      const chart = reruns().at(-1);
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
      await expect
        .poll(() => chartState("loading", "total"), {
          timeout: 30000,
          message: "the chart totals are the new window's",
        })
        .toEqual({ loading: false, total: inWindow });
    },
  );
});
