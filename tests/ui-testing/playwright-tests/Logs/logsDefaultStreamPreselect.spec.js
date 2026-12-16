const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");
const { getOrgIdentifier } = require("../utils/cloud-auth.js");
const {
  ingestRows,
  waitForSearchable,
  deleteStreamOrFail,
  logsStreamExists,
  messageRows,
} = require("../utils/auto-run-helpers.js");
const { pinAutoQuery } = require("../utils/dashboard-auto-run-fixtures.js");

const ORG = getOrgIdentifier() || "default";
const NEWER_STREAM = `e2e_defstream_${Date.now()}`;
const MINUTE_US = 60 * 1000 * 1000;

const NOW_US = Date.now() * 1000;
const DOC_TIME_MAX = {
  default: NOW_US - 10 * MINUTE_US,
  [NEWER_STREAM]: NOW_US - MINUTE_US,
};

test.describe("Logs preselects the default stream on a first visit (#17369)", () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    // A shared org's existing default stream is used as is; it is created, and left behind, only when missing.
    if (!(await logsStreamExists(request, ORG, "default"))) {
      await ingestRows(
        request,
        ORG,
        "default",
        messageRows("default", DOC_TIME_MAX.default),
      );
      await waitForSearchable(request, ORG, "default", 3);
    }
    await ingestRows(
      request,
      ORG,
      NEWER_STREAM,
      messageRows(NEWER_STREAM, DOC_TIME_MAX[NEWER_STREAM]),
    );
    await waitForSearchable(request, ORG, NEWER_STREAM, 3);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, NEWER_STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    pm = new PageManager(page);
  });

  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test(
    "a visit with no stream in the URL and nothing remembered selects default, not the newest stream",
    { tag: ["@logs", "@all", "@P2", "@defaultStreamPreselect"] },
    async ({ page }) => {
      // The newest-stream preselect only runs under the auto-run cost guard, which CI's server leaves off.
      await pinAutoQuery(page, true, { auto_query_max_scan_mb: 100000 });
      // Only the two seeded streams are listed, so other specs' newer streams in the shared org cannot win the pick.
      await pm.logsPage.mockLogsStreamList(DOC_TIME_MAX);

      await navigateToBase(page);
      await page.goto(`/web/logs?org_identifier=${ORG}`);
      await pm.logsPage.expectSelectedStreamLabel("default");
    },
  );
});
