const { test, expect } = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");
const { ingestRows, waitForSearchable, deleteStreamOrFail } = require("../utils/auto-run-helpers.js");
const { uniqueSuffix } = require("../utils/unique-suffix.js");
const { loginAs, MEMBER_PASSWORD, createMember, uniqueEmail, makeTracker, rbacEnabled, org } = require("./iam-fixtures.js");

const ROWS = 5;

test.describe("IAM: a viewer and Refresh Cache & Run Query", () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const STREAM = `lpf3_rc_${RUN}`;
  const MARKER = `lpf3rc-${RUN}`;
  const tracker = makeTracker();
  let viewer;

  test.beforeAll(async ({ browser, request }) => {
    const page = await browser.newPage();
    try {
      expect(await rbacEnabled(page), "this spec needs OpenFGA; run it on the IAM shard").toBe(true);
      viewer = tracker.user(await createMember(page, uniqueEmail("lpf3_viewer"), "viewer"));
    } finally {
      await page.close();
    }
    const nowUs = Date.now() * 1000;
    const rows = Array.from({ length: ROWS }, (_, i) => ({ _timestamp: nowUs - 60e6 - i * 1e6, message: `${MARKER} ${i}` }));
    await ingestRows(request, org(), STREAM, rows);
    await waitForSearchable(request, org(), STREAM, ROWS);
  });

  test.afterAll(async ({ browser, request }) => {
    const page = await browser.newPage();
    try {
      await tracker.cleanup(page);
    } finally {
      await page.close();
    }
    await deleteStreamOrFail(request, org(), STREAM);
  });

  test(
    "A viewer's Refresh Cache & Run is refused with the server's reason, and a normal run still works",
    { tag: ["@iam", "@logs", "@refreshCache", "@P2"] },
    async ({ browser }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      const { context, page } = await loginAs(browser, viewer, MEMBER_PASSWORD);
      try {
        const pm = new PageManager(page);
        await pm.logsPage.openLogsWithParams(STREAM, { period: "15m", sql_mode: "false", quick_mode: "false" });
        await pm.logsPage.runQueryAndWaitForResults();
        await expect
          .poll(() => pm.logsPage.getVisibleResultTitleText(), { timeout: 30000, message: "Precondition: the viewer can search" })
          .toContain(`out of ${ROWS} events`);

        const refused = pm.logsActionsPage.waitForHitsSearchResponse({ clearCache: true });
        await pm.logsPage.clickRefreshCacheAndRunQuery();
        expect((await refused).status(), "the cache refresh is refused for a viewer").toBe(403);
        await pm.logsActionsPage.expectSearchErrorContains("Unauthorized");
        expect(new URL(page.url()).pathname, "the viewer stays on Logs, not bounced to login").toBe("/web/logs");

        const plain = pm.logsActionsPage.waitForHitsSearchResponse({ clearCache: false });
        await pm.logsPage.runQueryAndWaitForResults();
        expect((await plain).status(), "a plain run is still allowed").toBe(200);
        await pm.logsActionsPage.expectNoSearchError();
        await expect.poll(() => pm.logsPage.getVisibleResultTitleText(), { timeout: 30000 }).toContain(`out of ${ROWS} events`);
      } finally {
        await context.close();
      }
    },
  );
});
