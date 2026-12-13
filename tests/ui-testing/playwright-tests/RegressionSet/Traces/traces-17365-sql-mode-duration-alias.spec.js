const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");

test.describe("Traces SQL Mode result columns (#17365)", () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    await pm.tracesPage.navigateToTraces();
    await pm.tracesPage.isStreamSelectVisible();
    await pm.tracesPage.selectTraceStream("default");
    await pm.tracesPage.switchToSpansMode();
    await pm.tracesPage.toggleSqlModeFromToolbar();
    await pm.tracesPage.expectSqlMode(true);
  });

  test(
    "a count aliased as duration shows as a plain number, not a time",
    { tag: ["@bug-17365", "@P3", "@regression", "@tracesRegression"] },
    async () => {
      await pm.tracesPage.setQueryEditorValue(
        'SELECT count(*) AS duration FROM "default"',
      );
      await pm.tracesPage.setTimeRange("15m");
      await pm.tracesPage.runSearch();

      const table = pm.tracesPage.getSqlResultTable();
      const cell = table
        .locator('[data-test^="o2-table-row-"]')
        .first()
        .locator("td")
        .first();
      await expect(cell).toHaveText(/^\s*[\d,]+\s*$/, { timeout: 20000 });
    },
  );
});
