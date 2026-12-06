const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { LogsActionsPage } = require("../../../pages/logsPages/logsActionsPage.js");
const {
  ingestRows,
  waitForSearchable,
  deleteStreamOrFail,
} = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const ROWS = 30;
const isWarn = (i) => i % 3 === 0;
const WARN_ROWS = Array.from({ length: ROWS }, (_, i) => i).filter(isWarn).length;

test.describe("Logs download while showing records around a line", () => {
  test.describe.configure({ mode: "serial" });
  const STREAM = `lpf2v_around_dl_${uniqueSuffix()}`;
  let pm;
  let logsActions;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    await ingestRows(
      request,
      ORG,
      STREAM,
      Array.from({ length: ROWS }, (_, i) => ({
        _timestamp: nowUs - 60e6 - i * 1e6,
        level: isWarn(i) ? "warn" : "info",
        seq: i,
      })),
    );
    await waitForSearchable(request, ORG, STREAM, ROWS);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    logsActions = new LogsActionsPage(page);
  });

  test(
    "the current page downloads the records around the line, and custom-range download is refused",
    { tag: ["@logsDownload", "@P2", "@regression", "@logsRegression", "@logsRegressionSearchAround"] },
    async ({ page }) => {
      await pm.logsPage.openLogsWithQueryText(STREAM, "level = 'warn'", "15m");
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getResultHitsCount(), "setup: the filtered run").toBe(WARN_ROWS);

      await pm.logsPage.runSearchAroundFromRow(2);
      await expect
        .poll(async () => (await pm.logsPage.getResultRowTexts()).some((t) => t.includes("info")), {
          timeout: 30000,
          message: "search around shows the unfiltered neighbours",
        })
        .toBe(true);
      const shownRows = (await pm.logsPage.getResultRowTexts()).length;

      expect(await pm.logsPage.openMoreOptionsAndReadDownloadLabel()).toBe("Download current page");
      const customRange = page.locator(logsActions.customRangeDownloadItem);
      await expect(customRange).toHaveAttribute("aria-disabled", "true");
      await expect(customRange).toContainText("Showing records around a line");

      const levels = LogsActionsPage.columnOfCsv(
        (await pm.logsPage.downloadCurrentPageCsvBytes()).toString("utf8"),
        "level",
      );
      expect(levels.length, "one CSV line per record shown around the line").toBe(shownRows);
      expect(new Set(levels)).toEqual(new Set(["warn", "info"]));
    },
  );
});
