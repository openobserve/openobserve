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
} = require("../../utils/auto-run-helpers.js");
const { deleteStream } = require("../../utils/traces-api.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_17755_${Math.random().toString(36).slice(2, 8)}`;
const ROW_COUNT = 3;

test.describe("SQL Mode stays on for a bracket-wrapped statement (#17755)", () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    const rows = Array.from({ length: ROW_COUNT }, (_, i) => ({
      _timestamp: nowUs - (i + 1) * 1e6,
      message: `bracket row ${i}`,
    }));
    await ingestRows(request, ORG, STREAM, rows);
    await waitForSearchable(request, ORG, STREAM, ROW_COUNT);
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, STREAM, { type: "logs" });
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "typing a statement that opens with a bracket keeps SQL Mode on and runs it",
    { tag: ["@bug-17755", "@P2", "@regression", "@logsRegression"] },
    async ({ page }) => {
      await page.goto(
        pm.logsPage.logsLink(STREAM, {
          period: "15m",
          refresh: "0",
          sql_mode: "true",
          quick_mode: "false",
          show_histogram: "false",
          query: `SELECT * FROM "${STREAM}"`,
        }),
      );
      await pm.logsPage.expectSqlModeActive();
      await pm.logsPage.seedQueryEditorForTyping("");
      await pm.logsPage.typeInQueryEditor(`( SELECT * FROM "${STREAM}"`);
      await pm.logsPage.waitForQueryEditorValue(`( SELECT * FROM "${STREAM}"`);

      expect(await pm.logsPage._isSqlModeEnabledViaVue()).toBe(true);

      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsPage.waitForSearchResultRows(30000);
      expect(await pm.logsPage._isSqlModeEnabledViaVue()).toBe(true);
    },
  );
});
