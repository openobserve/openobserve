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
  deleteSavedViewOrFail,
} = require("../../utils/auto-run-helpers.js");
const { pinAutoQuery } = require("../../utils/dashboard-auto-run-fixtures.js");
const { getOrgIdentifier, getAuthHeaders } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");
const { recordCanvasText } = require("../../utils/canvas-text-recorder.js");

const ORG = getOrgIdentifier() || "default";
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

test.describe("Logs views, navigation and error messages (#17052)", () => {
  // Tests run fully parallel, and a worker runs beforeAll/afterAll once per test group it gets, not once in all.
  const createdViews = [];
  let RUN;
  let STREAM;
  let MISSING_STREAM;
  let pm;

  test.beforeAll(async ({ request }, workerInfo) => {
    RUN = `w${workerInfo.workerIndex}_${uniqueSuffix()}`;
    STREAM = `e2e_17052_vn_${RUN}`;
    MISSING_STREAM = `e2e_17052_gone_${RUN}`;
    await ingestRows(request, ORG, STREAM, ROWS);
    await waitForSearchable(request, ORG, STREAM, ROW_COUNT);
  });

  test.afterAll(async ({ request }) => {
    const errors = [];
    for (const id of createdViews.splice(0))
      await deleteSavedViewOrFail(request, ORG, id).catch((e) =>
        errors.push(e.message),
      );
    await deleteStreamOrFail(request, ORG, STREAM).catch((e) =>
      errors.push(e.message),
    );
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
      const warnRows = ROWS.filter((r) => r.level === "warn").length;
      await pm.logsPage.openLogsWithQueryText(STREAM, "level = 'warn'", "6h");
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
      const inWindow = ROWS.filter(
        (r) => r._timestamp >= from && r._timestamp <= to,
      ).length;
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
      // Rows stream in newest-first partitions; Share turns on only once the whole run is in.
      await pm.logsPage.expectShareLinkButtonEnabled();
      expect(await pm.logsPage.getResultHitsCount()).toBe(inWindow);

      await page.reload();
      await pm.logsPage.runQueryAndWaitForResults();
      expect(pm.logsPage.logsUrlTimeParams()).toEqual({
        period: null,
        from: String(from),
        to: String(to),
      });
      await pm.logsPage.expectShareLinkButtonEnabled();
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
      const apiRows = ROWS.filter((r) => r.service === "api").length;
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
    async () => {
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "6h",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsDrillDownPage.openDrillDown();
      await pm.logsDrillDownPage.waitForDrillDownDashboard();
      await pm.logsPage.turnOnSqlModeFromMenu();
      await expect(pm.logsPage.drillDownSqlModeMessage()).toBeVisible();

      await pm.logsPage.drillDownTurnOffSqlModeButton().click();

      await expect
        .poll(() => pm.logsPage._isSqlModeEnabledViaVue())
        .toBe(false);
      await expect(pm.logsPage.drillDownSqlModeMessage()).toBeHidden();
      // Turning SQL mode off clears the query, so Drill down waits for the next run.
      await expect(pm.logsDrillDownPage.runQueryPrompt()).toBeVisible();
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsDrillDownPage.waitForDrillDownDashboard();
    },
  );

  test(
    "#17052 P3: Drill down charts a numeric measure (latency_ms) as a range histogram, not a dimension",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "6h",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsDrillDownPage.openDrillDown();
      await pm.logsDrillDownPage.waitForDrillDownDashboard();

      // Drill down shows every field with values as a panel; a numeric measure is charted as a range histogram, never one bar per value.
      await expect
        .poll(() => pm.logsDrillDownPage.panelFields(), { timeout: 30000 })
        .toContain("service");
      await expect(
        pm.logsDrillDownPage.dimensionCheckbox("latency_ms"),
      ).toBeVisible();
      expect(await pm.logsDrillDownPage.panelKind("service")).toBe("categorical");
      await expect
        .poll(() => pm.logsDrillDownPage.panelKind("latency_ms"), { timeout: 30000 })
        .toBe("numeric");
    },
  );

  // The browser runs in UTC, not the user's zone, so a label formatted in the browser's zone is caught.
  test.describe("in a UTC browser", () => {
    test.use({ timezoneId: "UTC" });

    test(
      "#17052 P3: Visualize Pie legend shows time buckets in the user's timezone",
      { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
      async ({ page }) => {
        await pm.logsPage.setUserTimezoneBeforeLoad("Asia/Kolkata");
        await recordCanvasText(page);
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
          .poll(async () => (labels = await pm.logsPage.getBuildChartDateTimeTexts()), {
            timeout: 30000,
          })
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
  });

  test(
    "#17052 P3: Timechart Add To Dashboard is enabled once the chart loads, with no manual Run",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async ({ page }) => {
      // The Timechart tab needs ZO_TIMECHART_ENABLED, read from the org config because the bootstrap /config omits it.
      const configRes = await page.request.get(`/api/${ORG}/config`, { headers: getAuthHeaders() });
      expect(configRes.ok(), `GET /api/${ORG}/config returned ${configRes.status()}`).toBe(true);
      const config = await configRes.json();
      test.skip(!config.timechart_enabled, "timechart_enabled is false on this server");
      await pinAutoQuery(page, false);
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
      const vrl = ".x = to_int!(.n)\n.";
      await pm.logsPage.ensureVrlEditorOpen();
      await pm.logsPage.expectVrlEditorReady();
      await pm.logsPage.setVrlFunction(vrl);
      await pm.logsPage.waitForVrlFunctionCommitted(vrl);
      await pm.logsPage.runQueryAndWaitForResults();

      const text = await pm.logsPage.readFunctionErrorPanelText();
      expect(text).toMatch(
        new RegExp(
          `Query function failed on ${ROWS.filter((r) => r.n === "abc").length} of \\d+ rows`,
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
      await pm.logsPage.openLogsWithQueryText(STREAM, "level = 'warn'", "6h");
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
      await pm.logsPage.openLogsWithQueryText(
        STREAM,
        "latency_ms * 2 > 50 AND level = 'warn'",
        "6h",
      );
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
