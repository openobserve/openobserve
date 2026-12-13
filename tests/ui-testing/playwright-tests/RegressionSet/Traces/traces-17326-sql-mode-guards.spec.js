const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const ORG = getOrgIdentifier() || "default";

test.describe("Traces Spans view SQL Mode guards (#17326)", () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "two statements are refused with a message and never sent",
    { tag: ["@bug-17326", "@P2", "@regression", "@tracesRegression"] },
    async ({ page }) => {
      await pm.tracesPage.navigateToTraces();
      await pm.tracesPage.isStreamSelectVisible();
      await pm.tracesPage.selectTraceStream("default");
      await pm.tracesPage.switchToSpansMode();
      await pm.tracesPage.toggleSqlModeFromToolbar();
      await pm.tracesPage.expectSqlMode(true);
      await pm.tracesPage.setQueryEditorValue(
        'SELECT * FROM "default"; SELECT 1',
      );

      const sent = [];
      page.on("request", (request) => {
        if (
          /\/_search(_stream)?\?/.test(request.url()) &&
          (request.postData() || "").includes("SELECT 1")
        ) {
          sent.push(request.url());
        }
      });
      await pm.tracesPage.runSearch();
      await expect(
        page.getByText("Only one statement can run.").first(),
      ).toBeVisible();
      expect(sent).toEqual([]);
    },
  );

  test(
    "a link whose query cannot be decoded warns and opens with an empty filter",
    { tag: ["@bug-17326", "@P2", "@regression", "@tracesRegression"] },
    async ({ page }) => {
      await page.goto(
        `/web/traces?org_identifier=${ORG}&stream=default&period=15m&query=%40%40%40%40`,
      );
      await expect(
        page.getByText("The query in this link could not be read").first(),
      ).toBeVisible();
      await pm.tracesPage.expectQueryEditorValue("");
    },
  );
});
