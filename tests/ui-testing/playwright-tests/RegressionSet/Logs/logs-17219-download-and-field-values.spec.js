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
const {
  LogsFieldValuesPage,
} = require("../../../pages/logsPages/logsFieldValuesPage.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_17219_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const COUNTS = { api: 40, web: 50, db: 30 };
const STATUS = { api: 500, web: 200, db: 500 };
const DOWNLOAD_RANGE = 100;
const PARTIAL_REASON =
  "Query duration is modified due to query range restriction of 1 hours";
// The phrase holds the field names "api" and "status", which must stay inside the literal.
const LITERAL_FILTER = "message LIKE '%from api status 500%'";

function seedRows() {
  const nowUs = Date.now() * 1000;
  const rows = [];
  for (const [service, count] of Object.entries(COUNTS)) {
    for (let i = 0; i < count; i++) {
      rows.push({
        _timestamp: nowUs - 60e6 - rows.length * 1000,
        service,
        status: STATUS[service],
        message: `request from ${service} status ${STATUS[service]}`,
      });
    }
  }
  return rows;
}

test.describe("Logs download and field values (#17219)", () => {
  // Both tests read the one stream that beforeAll seeds.
  test.describe.configure({ mode: "serial" });
  const rows = seedRows();
  let pm;
  let downloadDir;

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

  test.afterEach(async () => {
    await pm.logsPage.cleanupDownloadDirectory(downloadDir);
    downloadDir = undefined;
  });

  test(
    "a Custom Range download of a partial result warns with the server's reason and still saves the file",
    {
      tag: ["@bug-16987", "@P2", "@regression", "@logsRegression"],
    },
    async () => {
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "15m",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.runQueryAndWaitForResults();
      downloadDir = await pm.logsPage.setupDownloadDirectory();
      const partialAnswers = await pm.logsPage.answerCustomDownloadAsPartial(
        PARTIAL_REASON,
        DOWNLOAD_RANGE,
      );

      await pm.logsPage.clickMoreOptionsButton();
      await pm.logsPage.clickDownloadResultsForCustom();
      await pm.logsPage.expectCustomDownloadDialogVisible();
      await pm.logsPage.clickCustomDownloadRangeSelect();
      await pm.logsPage.selectCustomDownloadRange(String(DOWNLOAD_RANGE));
      const csvDownloadPromise = pm.logsPage.waitForDownload();
      await pm.logsPage.clickConfirmDialogOkButton();
      const csvDownload = await csvDownloadPromise;

      expect(
        partialAnswers(),
        "Precondition: the download search was answered as partial",
      ).toBe(1);
      await pm.logsPage.verifyDownload(
        csvDownload,
        `download_custom_${DOWNLOAD_RANGE}.csv`,
        downloadDir,
      );
      await pm.logsPage.expectToastMessage(
        "warning",
        `The downloaded file may be incomplete: ${PARTIAL_REASON}`,
      );
    },
  );

  test(
    "a field name inside a string literal is left unquoted, so the field values match the filter",
    {
      tag: ["@bug-16964", "@P2", "@regression", "@logsRegression"],
    },
    async ({ page }) => {
      const fieldValues = new LogsFieldValuesPage(page);
      await fieldValues.openLogs(ORG, STREAM, LITERAL_FILTER);
      await fieldValues.expandField("service");
      expect(
        await fieldValues.waitForValues("service"),
        "only the api rows hold the phrase",
      ).toEqual(["api"]);
      await fieldValues.expectValueCount("service", "api", COUNTS.api);
    },
  );
});
