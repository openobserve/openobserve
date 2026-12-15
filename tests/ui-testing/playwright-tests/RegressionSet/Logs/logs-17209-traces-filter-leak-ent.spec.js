const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { CorrelationFilterPage } = require("../../../pages/logsPages/correlationFilterPage.js");
const { ingestOtlpTraces, waitForStreamRows, deleteStream } = require("../../utils/traces-api.js");
const { simpleTracesPayload } = require("../../../pages/tracesPages/tracesFixtures.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { seedTrackedAliasIds, restoreIdentity } = require("../../utils/correlation-api-helpers.js");
const { withSetupPage } = require("../../utils/correlation-ui-helpers.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const RID = uniqueSuffix();
const TRACE_STREAM = `e2e_17209_t_${RID}`;
const SPANS = 4;
const TRACE_FILTER = `service_name='e2e17209nosuch${RID}'`;

test.describe("Saved Traces filters do not leak into Logs (#17209, enterprise)", () => {
  let pm;
  let cf;
  let originalIdentity;

  test.beforeAll(async ({ browser, request }) => {
    // Filters are only saved for tracked aliases, which is org-global config the CI org does not set.
    originalIdentity = await withSetupPage(browser, (page) => seedTrackedAliasIds(page, ORG, ["service_name"]));
    await ingestOtlpTraces(request, TRACE_STREAM, simpleTracesPayload(RID, `svc-17209-${RID}`, SPANS));
    await waitForStreamRows(request, TRACE_STREAM, SPANS);
  });

  test.afterAll(async ({ browser, request }) => {
    if (originalIdentity) await withSetupPage(browser, (page) => restoreIdentity(page, ORG, originalIdentity));
    await deleteStream(request, TRACE_STREAM, { type: "traces" });
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    cf = new CorrelationFilterPage(page);
  });

  test(
    "a filter saved by the Traces page does not show up in Logs on the same stream",
    { tag: ["@logsRegression", "@regression", "@P2", "@bug-17209", "@enterprise"] },
    async ({ page }) => {
      await cf.openTraces(TRACE_STREAM, { where: TRACE_FILTER });
      await cf.expectSavedFilterKeys(
        TRACE_STREAM,
        (keys) => keys.some((k) => k.includes("traces_page")),
        "the Traces page saves under its own scope",
      );

      await cf.openLogs(TRACE_STREAM, { streamType: "traces" });
      await expect.poll(() => pm.logsPage.getVisibleResultTitleText(), { timeout: 60000 }).toMatch(new RegExp(`out of ${SPANS} events`));
      await expect.poll(() => cf.urlQuery(), { message: "the Traces filter is not in the Logs URL", timeout: 20000 }).not.toContain("nosuch");
      expect((await pm.logsPage.getQueryEditorText()) || "").not.toContain("nosuch");

      // Control: the Traces page still restores its own filter.
      await cf.openTraces(TRACE_STREAM);
      await expect.poll(() => cf.urlQuery(), { timeout: 40000 }).toContain("nosuch");
    },
  );
});
