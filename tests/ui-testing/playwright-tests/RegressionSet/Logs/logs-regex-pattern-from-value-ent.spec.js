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

// ENTERPRISE ONLY: regex patterns are an enterprise feature; OSS shows the menu item locked.
test.describe("Logs: create a regex pattern from a field value", () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const STREAM = `lpf2u_rx_${RUN}`;
  const VALUE = `card 4111-1111-1111-1111 ref ${RUN}`;
  let pm;

  test.beforeAll(async ({ request }) => {
    await ingestRows(request, ORG, STREAM, [{ _timestamp: Date.now() * 1000 - 60e6, payment_note: VALUE }]);
    await waitForSearchable(request, ORG, STREAM, 1);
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
    "the field menu opens the regex pattern editor with the field's value as the test string",
    { tag: ["@logsRegression", "@regression", "@P2", "@regexPatterns", "@enterprise"] },
    async ({ page }) => {
      await pm.logsPage.openLogsWithParams(STREAM, { period: "15m", sql_mode: "false", quick_mode: "false" });
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsPage.openRegexPatternFromExpandedField("payment_note");

      await expect(page).toHaveURL(/\/settings\/regex_patterns\?.*from=logs/, { timeout: 30000 });
      await expect(page.locator('[data-test="add-regex-test-string-input"] textarea, textarea[data-test="add-regex-test-string-input"]').first())
        .toHaveValue(VALUE, { timeout: 30000 });
    },
  );
});
