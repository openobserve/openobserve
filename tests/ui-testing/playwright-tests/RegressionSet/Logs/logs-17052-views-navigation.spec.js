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
const { pinAutoQuery } = require("../../utils/dashboard-auto-run-fixtures.js");
const {
  getOrgIdentifier,
  getAuthHeaders,
} = require("../../utils/cloud-auth.js");
const {
  TracesRegressionPage,
} = require("../../../pages/tracesPages/tracesRegressionPage.js");

const ORG = getOrgIdentifier() || "default";
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const STREAM = `e2e_17052_vn_${RUN}`;
const MISSING_STREAM = `e2e_17052_gone_${RUN}`;
const MINUTE_US = 60 * 1e6;
const STEP_US = 47 * 1e6;
const ROW_COUNT = 60;
const NON_ASCII = "café naïve 日本";
const LATENCIES = [120, 250, 480, 900, 1500, 3000];
// Asia/Kolkata has no DST, so a fixed offset converts its wall-clock labels.
const KOLKATA_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const NEWEST_US = Math.floor(Date.now() / 1000) * 1e6 - 5 * MINUTE_US;
const ROWS = Array.from({ length: ROW_COUNT }, (_, i) => ({
  _timestamp: NEWEST_US - i * STEP_US,
  service: ["api", "web", "db"][i % 3],
  level: i % 6 === 0 ? "warn" : "info",
  latency_ms: LATENCIES[i % LATENCIES.length],
  n: i % 12 === 0 ? "abc" : String(i),
  message: `${NON_ASCII} row ${i}`,
}));
const OLDEST_US = ROWS[ROWS.length - 1]._timestamp;
const count = (pred) => ROWS.filter(pred).length;

test.describe("Logs views, navigation and error messages (#17052)", () => {
  // Every test reads the one stream that beforeAll seeds.
  test.describe.configure({ mode: "serial" });
  const createdViews = [];
  let pm;

  test.beforeAll(async ({ request }) => {
    await ingestRows(request, ORG, STREAM, ROWS);
    await waitForSearchable(request, ORG, STREAM, ROW_COUNT);
  });

  test.afterAll(async ({ request }) => {
    const errors = [];
    const base = (process.env.INGESTION_URL || process.env.ZO_BASE_URL).replace(
      /\/$/,
      "",
    );
    for (const id of createdViews) {
      try {
        const res = await request.delete(
          `${base}/api/${ORG}/savedviews/${id}`,
          { headers: getAuthHeaders() },
        );
        if (!res.ok())
          errors.push(`saved view ${id}: ${res.status()} ${await res.text()}`);
      } catch (e) {
        errors.push(`saved view ${id}: ${e.message}`);
      }
    }
    try {
      await deleteStreamOrFail(request, ORG, STREAM);
    } catch (e) {
      errors.push(e.message);
    }
    if (errors.length) throw new Error(`cleanup failed: ${errors.join("; ")}`);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "#17052 P2: the download item reads Download current page and the CSV starts with a UTF-8 BOM",
    { tag: ["@bug-17052", "@P2", "@regression", "@logsRegression"] },
    async () => {
      const warnRows = count((r) => r.level === "warn");
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "6h",
        sql_mode: "false",
        quick_mode: "false",
        query: Buffer.from("level = 'warn'").toString("base64"),
      });
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getResultHitsCount()).toBe(warnRows);

      expect(await pm.logsPage.openMoreOptionsAndReadDownloadLabel()).toBe(
        "Download current page",
      );
      const bytes = await pm.logsPage.downloadCurrentPageCsvBytes();

      expect(bytes.subarray(0, 3).toString("hex"), "UTF-8 BOM").toBe("efbbbf");
      const lines = bytes
        .subarray(3)
        .toString("utf8")
        .split(/\r?\n/)
        .filter(Boolean);
      expect(lines.length, "header plus one line per warn row").toBe(
        warnRows + 1,
      );
      expect(lines.slice(1).every((line) => line.includes(NON_ASCII))).toBe(
        true,
      );
    },
  );

  test(
    "#17052 P2: with auto-run off, Jump to latest data writes the jumped-to window into the URL",
    { tag: ["@bug-17052", "@P2", "@regression", "@logsRegression"] },
    async ({ page }) => {
      const from = NEWEST_US - 15 * MINUTE_US;
      const to = NEWEST_US + 1e6;
      const inWindow = count((r) => r._timestamp >= from && r._timestamp <= to);
      await pinAutoQuery(page, false);
      await pm.logsPage.routeStreamDocTimeRange(STREAM, OLDEST_US, NEWEST_US);
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "1m",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsPage.clickJumpToLatestData();
      await expect
        .poll(() => pm.logsPage.logsUrlTimeParams(), { timeout: 30000 })
        .toEqual({ period: null, from: String(from), to: String(to) });
      expect(await pm.logsPage.getResultHitsCount()).toBe(inWindow);

      await page.reload();
      await pm.logsPage.runQueryAndWaitForResults();
      expect(pm.logsPage.logsUrlTimeParams()).toEqual({
        period: null,
        from: String(from),
        to: String(to),
      });
      expect(await pm.logsPage.getResultHitsCount()).toBe(inWindow);
    },
  );

  test(
    "#17052 P3: a saved view of another stream type whose stream is missing leaves the page unchanged",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async ({ page }) => {
      const viewName = `sv_17052_traces_${RUN}`;
      createdViews.push(
        await pm.logsPage.createSavedViewViaApi(viewName, {
          data: {
            stream: {
              selectedStream: [MISSING_STREAM],
              streamType: "traces",
              selectedFields: [],
            },
            resultGrid: { columns: [] },
            query: `SELECT * FROM "${MISSING_STREAM}"`,
          },
          meta: { sqlMode: false },
        }),
      );
      const sql = `SELECT * FROM "${STREAM}" WHERE service = 'api'`;
      await pm.logsPage.openLogsWithSqlQuery(STREAM, sql, "6h");
      await pm.logsPage.runQueryAndWaitForResults();
      const apiRows = count((r) => r.service === "api");
      expect(await pm.logsPage.getResultHitsCount()).toBe(apiRows);

      await pm.logsPage.applySavedViewByName(viewName);
      await expect(pm.logsPage.toastByVariant("error")).toHaveAttribute(
        "data-test-message",
        new RegExp(MISSING_STREAM),
        { timeout: 15000 },
      );

      expect((await pm.logsPage.getQueryEditorText()).trim()).toBe(sql);
      const url = new URL(page.url()).searchParams;
      expect({
        streamType: url.get("stream_type"),
        stream: url.get("stream"),
      }).toEqual({ streamType: "logs", stream: STREAM });
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getResultHitsCount()).toBe(apiRows);
    },
  );

  test(
    "#17052 P3: an invalid short link lands on Home with an error message",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async ({ page }) => {
      for (const id of ["zz", "0000000000000000"]) {
        await pm.logsPage.openShortLink(id);
        await pm.logsPage.expectToastMessage(
          "error",
          "This link is invalid or has expired",
        );
        await expect(page).toHaveURL(/\/web\/(\?.*)?$/);
      }
    },
  );

  test(
    "#17052 P3: the Drill down SQL-mode message turns SQL mode off and shows the dimensions",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async ({ page }) => {
      const tr = new TracesRegressionPage(page);
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "6h",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.runQueryAndWaitForResults();
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();
      await pm.logsPage.turnOnSqlModeFromMenu();
      await expect(pm.logsPage.drillDownSqlModeMessage()).toBeVisible();

      await pm.logsPage.drillDownTurnOffSqlModeButton().click();

      await expect
        .poll(() => pm.logsPage._isSqlModeEnabledViaVue())
        .toBe(false);
      await expect(pm.logsPage.drillDownSqlModeMessage()).toBeHidden();
      await tr.waitForDrillDownDashboard();
    },
  );

  test(
    "#17052 P3: Drill down leaves a numeric measure (latency_ms) out of the default dimensions",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async ({ page }) => {
      const tr = new TracesRegressionPage(page);
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "6h",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.runQueryAndWaitForResults();
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();

      await expect
        .poll(() => tr.selectedDimensionNames(), { timeout: 30000 })
        .toContain("service");
      await expect(tr.dimensionCheckbox("latency_ms")).toBeVisible();
      expect(await tr.selectedDimensionNames()).not.toContain("latency_ms");
    },
  );

  test(
    "#17052 P3: Visualize Pie legend shows time buckets in the user's timezone",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async ({ page }) => {
      const tr = new TracesRegressionPage(page);
      await pm.logsPage.setUserTimezoneBeforeLoad("Asia/Kolkata");
      await tr.recordCanvasText();
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "6h",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsPage.clickBuildToggle();
      await pm.logsPage.expectShownVisualizeChartRendered();
      await pm.logsPage.selectBuildChartType("pie");

      let labels = [];
      await expect
        .poll(
          async () => (labels = await pm.logsPage.chartCanvasDateTimeTexts()),
          { timeout: 30000 },
        )
        .not.toEqual([]);
      testLogger.info("Pie legend time labels", { labels });
      // Read as Kolkata wall-clock, every bucket must start within the seeded rows' last hour.
      const bucketStartsUs = labels.map((label) => {
        const [, y, mo, d, h, mi] = label
          .match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/)
          .map(Number);
        return (Date.UTC(y, mo - 1, d, h, mi) - KOLKATA_OFFSET_MS) * 1000;
      });
      for (const startUs of bucketStartsUs) {
        expect(startUs, `legend ${labels.join(", ")}`).toBeGreaterThanOrEqual(
          OLDEST_US - 60 * MINUTE_US,
        );
        expect(startUs, `legend ${labels.join(", ")}`).toBeLessThanOrEqual(
          NEWEST_US,
        );
      }
    },
  );

  test(
    "#17052 P3: Timechart Add To Dashboard is enabled once the chart loads, with no manual Run",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      // The Timechart tab, where this button lives, renders only with timechart_enabled.
      await pm.logsPage.routeConfigOverrides({
        auto_query_enabled: false,
        timechart_enabled: true,
      });
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "6h",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsPage.clickVisualizeToggle();
      await pm.logsPage.expectShownVisualizeChartRendered();

      const addToDashboard = pm.logsPage.visibleAddToDashboardButton();
      await expect(addToDashboard).toBeVisible();
      await expect(addToDashboard).not.toHaveAttribute("aria-disabled", "true");
      await expect(addToDashboard).toBeEnabled();
    },
  );

  test(
    "#17052 P3: a duplicate saved-view name shows the server's reason",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      const viewName = `sv_17052_dup_${RUN}`;
      createdViews.push(
        await pm.logsPage.createSavedViewViaApi(viewName, {
          data: {
            stream: {
              selectedStream: [STREAM],
              streamType: "logs",
              selectedFields: [],
            },
            resultGrid: { columns: [] },
          },
          meta: {},
        }),
      );
      await pm.logsPage.openLogsWithParams(STREAM, { period: "6h" });

      await pm.logsPage.clickSaveViewButton();
      await pm.logsPage.fillSavedViewName(viewName);
      await pm.logsPage.clickSavedViewDialogSave();

      await expect(pm.logsPage.toastByVariant("error")).toHaveAttribute(
        "data-test-message",
        `Error while creating saved view. Error# Saved view with name '${viewName}' already exists in this organization`,
        { timeout: 15000 },
      );
    },
  );

  test(
    "#17052 P3: the favorite star's label flips to Unfavorite after favoriting",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      const viewName = `sv_17052_fav_${RUN}`;
      const viewId = await pm.logsPage.createSavedViewViaApi(viewName, {
        data: {
          stream: {
            selectedStream: [STREAM],
            streamType: "logs",
            selectedFields: [],
          },
          resultGrid: { columns: [] },
        },
        meta: {},
      });
      createdViews.push(viewId);
      await pm.logsPage.openLogsWithParams(STREAM, { period: "6h" });
      await pm.logsPage.openSavedViewsMenuFilteredTo(viewName);

      const star = pm.logsPage.savedViewFavoriteButton(viewId);
      await expect(star).toHaveAttribute("aria-label", `Favorite ${viewName}`);
      await star.click();
      await expect(star).toHaveAttribute(
        "aria-label",
        `Unfavorite ${viewName}`,
      );
      await star.click();
      await expect(star).toHaveAttribute("aria-label", `Favorite ${viewName}`);
    },
  );

  test(
    "#17052 P3: a query-function runtime error reads as plain text, not escaped JSON",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "6h",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.setQueryFunctionAndWaitCommitted(".x = to_int!(.n)\n.");
      await pm.logsPage.runQueryAndWaitForResults();

      const text = await pm.logsPage.readFunctionErrorPanelText();
      expect(text).toMatch(
        new RegExp(
          `Query function failed on ${count((r) => r.n === "abc")} of \\d+ rows`,
        ),
      );
      expect(text).toContain('Invalid integer "abc"');
      expect(text).not.toMatch(/\\n|\\"/);
    },
  );

  test(
    "#17052 P3: Add Alert from a simple Logs filter does not say it was converted to SQL",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      const b64 = (s) => Buffer.from(s).toString("base64");
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "6h",
        sql_mode: "false",
        query: b64("level = 'warn'"),
      });
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsPage.openCreateAlertFromLogs();
      await pm.logsPage.expectToastMessage(
        "success",
        "Query imported from your logs search",
      );
      await expect(
        pm.logsPage.alertPrefillWarning("convertedToSql"),
      ).toHaveCount(0);

      // Control: a filter the condition builder cannot draw still gets the note.
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "6h",
        sql_mode: "false",
        query: b64("latency_ms * 2 > 50 AND level = 'warn'"),
      });
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsPage.openCreateAlertFromLogs();
      await expect(
        pm.logsPage.alertPrefillWarning("convertedToSql"),
      ).toBeVisible();
    },
  );

  test(
    "#17052 P3: Logs then Dashboards then one Back returns to Logs",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async ({ page }) => {
      await pm.logsPage.openLogsWithParams(STREAM, { period: "6h" });
      await pm.logsPage.clickMenuLinkDashboardItem();
      await expect(page).toHaveURL(/\/web\/dashboards/);

      await page.goBack();

      await expect(page).toHaveURL(/\/web\/logs\?/);
      expect(new URL(page.url()).searchParams.get("stream")).toBe(STREAM);
    },
  );
});
