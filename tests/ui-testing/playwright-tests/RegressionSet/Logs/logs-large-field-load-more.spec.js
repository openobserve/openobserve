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
// The drawer renders 50 KB at a time, so 120 KB needs two Load more clicks.
const BODY_CHARS = 120 * 1024;
const HEAD = "lpf2vhead";
const TAIL = "lpf2vtail";
const BIG = `${HEAD}${"abcdefghij".repeat(BODY_CHARS / 10)}${TAIL}`;

test.describe("Logs detail drawer for a very large field value", () => {
  test.describe.configure({ mode: "serial" });
  const STREAM = `lpf2v_bigfield_${uniqueSuffix()}`;
  let pm;

  test.beforeAll(async ({ request }) => {
    await ingestRows(request, ORG, STREAM, [
      { _timestamp: Date.now() * 1000 - 60e6, kind: "big", big: BIG },
    ]);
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
    "Load more reveals the rest of the value until the whole value from the server is shown",
    { tag: ["@logsDetail", "@P2", "@regression", "@logsRegression"] },
    async ({ page }) => {
      await pm.logsPage.openLogsWithQueryText(STREAM, "", "15m");
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getResultHitsCount()).toBe(1);
      await pm.logsPage.openLogDetailForRowContaining("big");

      const drawer = page.locator('[data-test="logs-search-result-detail-dialog"]');
      const chunked = drawer.locator('[data-test="logs-chunked-content-container"]:visible').filter({ hasText: HEAD });
      await expect(chunked).toHaveCount(1, { timeout: 15000 });
      await expect(chunked).not.toContainText(TAIL);
      const loadMore = chunked.locator('[data-test^="load-more-btn-"]');
      for (let clicks = 0; clicks < 2; clicks++) {
        await expect(loadMore).toBeVisible();
        await loadMore.click();
      }
      await expect(loadMore).toHaveCount(0);
      await expect(chunked).toContainText(TAIL);
      expect((await chunked.innerText()).replace(/\s+/g, "")).toContain(BIG);
    },
  );
});
