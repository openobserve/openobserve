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
const ROW_COUNT = 40;
const NEWEST_US = Math.floor(Date.now() / 1000) * 1e6 - 2 * 60e6;
const ROWS = Array.from({ length: ROW_COUNT }, (_, i) => ({
  _timestamp: NEWEST_US - i * 5e6,
  service: ["api", "web", "db"][i % 3],
  level: i % 4 === 0 ? "warn" : "info",
  message: `request ${i}`,
}));

test.describe("Logs Drill down after SQL mode is toggled (#17734)", () => {
  // beforeAll runs once per worker, so each worker seeds its own stream.
  let STREAM;
  let pm;

  test.beforeAll(async ({ request }, workerInfo) => {
    STREAM = `e2e_17734_dd_w${workerInfo.workerIndex}_${uniqueSuffix()}`;
    await ingestRows(request, ORG, STREAM, ROWS);
    await waitForSearchable(request, ORG, STREAM, ROW_COUNT);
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
    "#17734 P2: turning SQL mode on then off with auto-run off replaces the filtered panels with the Run a query prompt",
    { tag: ["@bug-17734", "@P2", "@regression", "@logsRegression", "@drilldown"] },
    async () => {
      await pm.logsPage.setAutoRunBeforeLoad(false);
      await pm.logsPage.openLogsInQueryEditor(STREAM, "1h");
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsDrillDownPage.openDrillDown();
      await pm.logsDrillDownPage.waitForDrillDownDashboard();

      await pm.logsPage.setQueryEditorValue("match_all('request 12')");
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsDrillDownPage.waitForDrillDownDashboard();
      await expect(pm.logsDrillDownPage.runQueryPrompt()).toBeHidden();

      await pm.logsPage.turnOnSqlModeFromMenu();
      await expect(pm.logsPage.drillDownSqlModeMessage()).toBeVisible();
      // The helper flips the same utilities-menu switch in either direction.
      await pm.logsPage.turnOnSqlModeFromMenu();
      await expect
        .poll(() => pm.logsPage._isSqlModeEnabledViaVue())
        .toBe(false);

      await expect(
        pm.logsDrillDownPage.runQueryPrompt(),
        "the cleared query waits for Run, it does not keep the old result",
      ).toBeVisible();
      await expect(pm.logsDrillDownPage.panelCards()).toHaveCount(0);
    },
  );
});
