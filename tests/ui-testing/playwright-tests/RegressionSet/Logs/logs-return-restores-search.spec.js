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
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const ROWS = 12;
const WARN_ROWS = 4;
const FILTER = "level = 'warn'";

test.describe("Logs search state after leaving Logs and coming back", () => {
  test.describe.configure({ mode: "serial" });
  const STREAM = `lpf2v_return_${uniqueSuffix()}`;
  let pm;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    await ingestRows(
      request,
      ORG,
      STREAM,
      Array.from({ length: ROWS }, (_, i) => ({
        _timestamp: nowUs - 60e6 - i * 1e6,
        level: i < WARN_ROWS ? "warn" : "info",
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
  });

  test(
    "returning through the menu shows the same stream, query, range and results",
    { tag: ["@logsState", "@P2", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithQueryText(STREAM, FILTER, "30m");
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getResultHitsCount(), "setup: the filtered run").toBe(WARN_ROWS);

      await pm.logsPage.clickMenuLinkDashboardItem();
      await pm.logsPage.clickMenuLinkLogsItem();

      await pm.logsPage.expectStreamSelectorContainsText(STREAM);
      await expect.poll(() => pm.logsPage.getQueryEditorTextCollapsed()).toBe(FILTER);
      expect(await pm.logsPage.getDateTimeButtonText()).toContain("30 Minutes");
      expect(await pm.logsPage.getResultHitsCount()).toBe(WARN_ROWS);
      await expect
        .poll(async () => (await pm.logsPage.getResultRowTexts()).length)
        .toBe(WARN_ROWS);
    },
  );
});
