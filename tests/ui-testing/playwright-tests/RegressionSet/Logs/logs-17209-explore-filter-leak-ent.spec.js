const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { CorrelationFilterPage } = require("../../../pages/logsPages/correlationFilterPage.js");
const { seedTrackedAliasIds, restoreIdentity } = require("../../utils/correlation-api-helpers.js");
const { ingestRows, waitForSearchable } = require("../../utils/auto-run-helpers.js");
const { deleteStream } = require("../../utils/traces-api.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { withSetupPage } = require("../../utils/correlation-ui-helpers.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const RID = uniqueSuffix();
const STREAM_A = `e2e_17209_a_${RID}`;
const ROWS = 30;
const FILTER_A = "service_name='svcA'";

test.describe("Saved filters do not leak into Logs (#17209)", () => {
  test.describe.configure({ mode: "serial" });
  let pm;
  let cf;
  let originalIdentity;

  test.beforeAll(async ({ browser, request }) => {
    // Filters are only saved for tracked aliases, which is org-global config the CI org does not set.
    originalIdentity = await withSetupPage(browser, (page) => seedTrackedAliasIds(page, ORG, ["service_name"]));
    await ingestRows(request, ORG, STREAM_A, CorrelationFilterPage.rows("a", ROWS));
    await waitForSearchable(request, ORG, STREAM_A, ROWS);
  });

  test.afterAll(async ({ browser, request }) => {
    if (originalIdentity) await withSetupPage(browser, (page) => restoreIdentity(page, ORG, originalIdentity));
    await deleteStream(request, STREAM_A, { type: "logs" });
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    cf = new CorrelationFilterPage(page);
  });

  test(
    "Explore from Streams opens the stream unfiltered, while a plain Logs URL still restores the saved filter",
    { tag: ["@logsRegression", "@regression", "@P2", "@bug-17209"] },
    async ({ page }) => {
      await cf.openLogs(STREAM_A, { where: FILTER_A });
      await cf.expectSavedFilterKeys(STREAM_A, (keys) => keys.length > 0, "the filter is saved for stream A");
      await expect.poll(() => pm.logsPage.getVisibleResultTitleText(), { timeout: 60000 }).toMatch(/out of 10 events/);

      // Control: with no query in the URL the saved filter is restored, so only Explore is meant to skip it.
      await cf.openLogs(STREAM_A);
      await expect.poll(() => cf.urlQuery(), { timeout: 40000 }).toContain("svcA");

      await cf.exploreFromStreamsPage(STREAM_A);
      await expect.poll(() => pm.logsPage.getVisibleResultTitleText(), { timeout: 60000 }).toMatch(new RegExp(`out of ${ROWS} events`));
      await expect.poll(() => cf.urlQuery(), { message: "Explore carries no query", timeout: 20000 }).toBe("");
      await expect.poll(async () => (await pm.logsPage.getQueryEditorText()) || "", { message: "editor is empty", timeout: 20000 }).not.toContain("svcA");
      await cf.expectSavedFilterKeys(STREAM_A, (keys) => keys.length === 0, "Explore clears the saved filter");
    },
  );
});
