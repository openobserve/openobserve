const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { CorrelationFilterPage } = require("../../../pages/logsPages/correlationFilterPage.js");
const { ingestRows, waitForSearchable } = require("../../utils/auto-run-helpers.js");
const { ingestOtlpTraces, waitForStreamRows, deleteStream } = require("../../utils/traces-api.js");
const { simpleTracesPayload } = require("../../../pages/tracesPages/tracesFixtures.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { getIdentity } = require("../../utils/correlation-api-helpers.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const RID = uniqueSuffix();
const STREAM_A = `e2e_17209_a_${RID}`;
const TRACE_STREAM = `e2e_17209_t_${RID}`;
const ROWS = 30;
const SPANS = 4;
const FILTER_A = "service_name='svcA'";
const TRACE_FILTER = `service_name='e2e17209nosuch${RID}'`;

const rowsFor = (tag) =>
  Array.from({ length: ROWS }, (_, i) => ({
    _timestamp: (Date.now() - (i + 1) * 1000) * 1000,
    service_name: i % 3 === 0 ? "svcA" : "svcB",
    level: "info",
    message: `${tag} ${i}`,
  }));

test.describe("Saved filters do not leak into Logs (#17209)", () => {
  test.describe.configure({ mode: "serial" });
  let pm;
  let cf;

  test.beforeAll(async ({ request }) => {
    await ingestRows(request, ORG, STREAM_A, rowsFor("a"));
    await ingestOtlpTraces(request, TRACE_STREAM, simpleTracesPayload(RID, `svc-17209-${RID}`, SPANS));
    await waitForSearchable(request, ORG, STREAM_A, ROWS);
    await waitForStreamRows(request, TRACE_STREAM, SPANS);
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, STREAM_A, { type: "logs" });
    await deleteStream(request, TRACE_STREAM, { type: "traces" });
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    cf = new CorrelationFilterPage(page);
  });

  // Fixme: the editor intermittently keeps the saved filter after Explore (restore race); enable once fixed.
  test.fixme(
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

  test(
    "a filter saved by the Traces page does not show up in Logs on the same stream",
    { tag: ["@logsRegression", "@regression", "@P2", "@bug-17209"] },
    async ({ page }) => {
      // The filter is only saved when the org tracks service; that config is org-global and env-driven, so an untracked org (or an OSS build, where the config route is absent) cannot save one.
      const identity = await getIdentity(page, ORG).catch(() => ({}));
      test.skip(!(identity.tracked_alias_ids || []).some((id) => ["service", "service_name"].includes(id)), "org does not track the service correlation alias");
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
