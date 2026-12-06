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

  test.beforeAll(async ({ request }) => {
    otherOrg = await ensureOrg(OTHER_ORG_NAME);
    const nowUs = Date.now() * 1000;
    const rows = Array.from({ length: 5 }, (_, i) => ({ _timestamp: nowUs - 60e6 - i * 1e6, message: `${MARKER} ${i}` }));
    await ingestRows(request, orgId(), STREAM, rows);
    await waitForSearchable(request, orgId(), STREAM, rows.length);
  });

  test.afterAll(async ({ request }) => {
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
    async ({ page }) => {
      await pm.logsPage.openLogsWithParams(STREAM, { period: "15m", sql_mode: "false", quick_mode: "false" });
      await pm.logsPage.runQueryAndWaitForResults();
      await expect(page.getByText(MARKER).first(), "Precondition: the stream's rows show before the switch").toBeVisible();

      let releaseHeld;
      const held = new Promise((resolve) => (releaseHeld = resolve));
      await page.route(new RegExp(`/api/${orgId()}/_search_stream`), async (route) => {
        await held;
        // The request may already be aborted by the switch; its outcome is asserted below.
        await route.continue().catch(() => {});
      });
      const heldRequest = page.waitForRequest(
        (r) => r.url().includes(`/api/${orgId()}/_search_stream`) && !r.url().includes("is_ui_histogram"),
        { timeout: 30000 },
      );
      await page.locator(pm.logsPage.runQueryButton).click();
      const request = await heldRequest;
      const outcome = new Promise((resolve) => {
        page.on("requestfinished", (r) => r === request && resolve("finished"));
        page.on("requestfailed", (r) => r === request && resolve(`failed: ${r.failure()?.errorText}`));
      });

      await pm.logsAutoRefreshPage.switchOrg(otherOrg);
      releaseHeld();
      expect(await outcome, "the old org's in-flight search is cancelled by the switch").toMatch(/^failed/);

      const picker = page.locator(pm.logsPage.indexDropDownTrigger);
      await expect(picker, "the new org's Logs page has rendered").toBeVisible({ timeout: 30000 });
      await expect(picker, "the old org's stream is no longer selected").not.toContainText(STREAM);
      await expect(page.getByText(MARKER), "the old org's rows never land in the new org").toHaveCount(0);
    },
  );
});
