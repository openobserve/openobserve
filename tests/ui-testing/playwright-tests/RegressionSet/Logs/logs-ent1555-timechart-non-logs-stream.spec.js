const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  ingestOtlpTraces,
  waitForStreamRows,
  deleteStream,
} = require("../../utils/traces-api.js");
const {
  simpleTracesPayload,
} = require("../../../pages/tracesPages/tracesFixtures.js");

const RID = Math.random().toString(36).slice(2, 8);
const TRACES_STREAM = `e2e_1555_${RID}`;
const SPANS = 3;

test.describe("Timechart is off on a traces stream instead of failing with a 400 (ENT#1555, #17527)", () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    await ingestOtlpTraces(
      request,
      TRACES_STREAM,
      simpleTracesPayload(RID, `svc-1555-${RID}`, SPANS),
    );
    await waitForStreamRows(request, TRACES_STREAM, SPANS);
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, TRACES_STREAM, { type: "traces" });
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "a Timechart link on a traces stream opens Search with Timechart disabled and no 400",
    { tag: ["@bug-ent1555", "@P2", "@regression", "@logsRegression"] },
    async ({ page }) => {
      const failed = [];
      page.on("response", (response) => {
        if (response.url().includes("/api/") && response.status() === 400)
          failed.push(response.url());
      });

      await page.goto(
        pm.logsPage.logsLink(TRACES_STREAM, {
          streamType: "traces",
          period: "15m",
          refresh: "0",
          sql_mode: "false",
          logs_visualize_toggle: "visualize",
        }),
      );
      await expect(
        page.locator('[data-test="logs-logs-toggle"]'),
      ).toHaveAttribute("data-state", "on", {
        timeout: 30000,
      });
      await pm.logsPage.waitForSearchResultRows(60000);

      const timechart = page.locator('[data-test="logs-visualize-toggle"]');
      await expect(timechart).toBeDisabled();
      await expect
        .poll(() =>
          new URL(page.url()).searchParams.get("logs_visualize_toggle"),
        )
        .toBe("logs");
      expect(failed).toEqual([]);

      await timechart.hover({ force: true });
      await expect(
        page.getByText("Timechart is available for logs streams only"),
      ).toBeVisible();
    },
  );
});
