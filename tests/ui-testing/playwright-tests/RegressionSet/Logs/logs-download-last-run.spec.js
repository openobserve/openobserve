const fs = require("fs");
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
const WARN_ROWS = 7;
const INFO_ROWS = 13;

test.describe("Logs download after editing the query without running it", () => {
  test.describe.configure({ mode: "serial" });
  const STREAM = `lpf2u_dl_${uniqueSuffix()}`;
  let pm;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    const rows = Array.from({ length: WARN_ROWS + INFO_ROWS }, (_, i) => ({
      _timestamp: nowUs - 60e6 - i * 1e6,
      level: i < WARN_ROWS ? "warn" : "info",
      seq: i,
    }));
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
    await pm.logsPage.openLogsInQueryEditor(STREAM, "15m");
    await pm.logsPage.openLogsWithFilter(STREAM, "level = 'warn'");
    await pm.logsPage.runQueryAndWaitForResults();
    expect(await pm.logsPage.getResultHitsCount(), "Setup: the run shows the warn rows").toBe(WARN_ROWS);
    await pm.logsPage.fillQueryEditor("level = 'info'");
    await expect.poll(() => pm.logsPage.getQueryEditorTextCollapsed()).toContain("level = 'info'");
  });

  test(
    "a Custom Range download runs the last run's query, not the edited one",
    { tag: ["@logsRegression", "@regression", "@P2", "@download"] },
    async () => {
      await pm.logsPage.clickMoreOptionsButton();
      await pm.logsPage.clickDownloadResultsForCustom();
      await pm.logsPage.expectCustomDownloadDialogVisible();
      await pm.logsPage.clickCustomDownloadRangeSelect();
      await pm.logsPage.selectCustomDownloadRange("100");
      const downloadPromise = pm.logsPage.waitForDownload();
      await pm.logsPage.clickConfirmDialogOkButton();
      const download = await downloadPromise;
      const csv = fs.readFileSync(await download.path(), "utf8");
      expect(LogsActionsPage.columnOfCsv(csv, "level")).toEqual(Array(WARN_ROWS).fill("warn"));
    },
  );
});
