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
  deleteSavedViewOrFail,
} = require("../../utils/auto-run-helpers.js");
const { TracesRegressionPage } = require("../../../pages/tracesPages/tracesRegressionPage.js");
const { orgId, ensureOrg } = require("../../utils/regression-seed-api.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

// Self-hosted has no org delete, so the second org the live-mode org-switch spec uses is reused.
const OTHER_ORG_NAME = "e2e_live_mode_org_switch";

test.describe("Logs org switch while a search is in flight", () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const STREAM = `lpf2u_orgsw_${RUN}`;
  const MARKER = `orgsw-row-${RUN}`;
  let pm;
  let otherOrg;
  const createdViews = [];

  test.beforeAll(async ({ request }) => {
    otherOrg = await ensureOrg(OTHER_ORG_NAME);
    const nowUs = Date.now() * 1000;
    const rows = Array.from({ length: 5 }, (_, i) => ({ _timestamp: nowUs - 60e6 - i * 1e6, message: `${MARKER} ${i}` }));
    await ingestRows(request, orgId(), STREAM, rows);
    await waitForSearchable(request, orgId(), STREAM, rows.length);
  });

  test.afterAll(async ({ request }) => {
    for (const viewId of createdViews) await deleteSavedViewOrFail(request, orgId(), viewId);
    await deleteStreamOrFail(request, orgId(), STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "an in-flight search is aborted on org switch and its rows never show in the new org",
    { tag: ["@logsRegression", "@regression", "@P2", "@orgSwitch"] },
    async () => {
      await pm.logsPage.openLogsWithParams(STREAM, { period: "15m", sql_mode: "false", quick_mode: "false" });
      await pm.logsPage.runQueryAndWaitForResults();
      await expect(pm.logsPage.getTextOnPage(MARKER).first(), "Precondition: the stream's rows show before the switch").toBeVisible();

      const { outcome, release: releaseHeld } = await pm.logsPage.runQueryWithHeldSearchStream(orgId());

      await pm.logsAutoRefreshPage.switchOrg(otherOrg);
      releaseHeld();
      expect(await outcome, "the old org's in-flight search is cancelled by the switch").toMatch(/^failed/);

      const picker = pm.logsPage.getStreamPickerTrigger();
      await expect(picker, "the new org's Logs page has rendered").toBeVisible({ timeout: 30000 });
      await expect(picker, "the old org's stream is no longer selected").not.toContainText(STREAM);
      await expect(pm.logsPage.getTextOnPage(MARKER), "the old org's rows never land in the new org").toHaveCount(0);
    },
  );

  test(
    "a saved view whose details arrive after an org switch is not applied in the new org",
    { tag: ["@logsRegression", "@regression", "@P2", "@orgSwitch", "@savedViews"] },
    async ({ page }) => {
      const searches = new TracesRegressionPage(page);
      const viewName = `lpf3_orgsw_view_${RUN}`;
      const viewId = await pm.logsPage.createSavedViewViaApi(viewName, {
        data: {
          stream: { selectedStream: [STREAM], streamType: "logs", selectedFields: [] },
          resultGrid: { columns: [] },
          query: `SELECT * FROM "${STREAM}" WHERE message LIKE '%${MARKER}%'`,
        },
        meta: { sqlMode: true },
      });
      createdViews.push(viewId);
      await pm.logsActionsPage.openLogsWithoutStream();

      const detailUrl = new RegExp(`/api/${orgId()}/savedviews/${viewId}(\\?|$)`);
      const hold = await pm.logsActionsPage.holdRequests(detailUrl);
      // With no stream there is no results table, so opening Saved Views first waits out its 30 s table wait.
      await pm.logsPage.applySavedViewByName(viewName);
      await hold.request;

      await pm.logsAutoRefreshPage.switchOrg(otherOrg);
      const searchedStream = searches.waitForSearchMentioning(STREAM, 10000);
      hold.release();
      expect(await hold.outcome, "Precondition: the stale view details reached the app").toBe("finished");

      expect(await searchedStream, "no search runs the old org's view in the new org").toBe(false);
      const params = new URL(page.url()).searchParams;
      expect(params.get("org_identifier")).toBe(otherOrg);
      expect(params.get("stream")).not.toBe(STREAM);
      await pm.logsActionsPage.expectStreamNotSelected(STREAM);
      await pm.logsActionsPage.expectTextAbsent(MARKER);

      await hold.stop();
      await pm.logsAutoRefreshPage.switchOrg(orgId());
      await pm.logsPage.applySavedViewByName(viewName);
      await expect(pm.logsActionsPage.viewAppliedToast(viewName), "control: the view applies in its own org").toHaveCount(1, { timeout: 30000 });
      await pm.logsActionsPage.expectTextVisible(MARKER);
    },
  );
});
