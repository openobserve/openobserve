const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  generateUninstrumentedDependencyTrace,
  ingestTraces,
} = require("../../utils/service-graph-ingestion.js");

// Inferred nodes appear only after the service graph daemon finalises the peer, minutes after ingest.
const TOPOLOGY_WAIT_MS = 480000;
const INFERRED_DATASTORE = "cart";
const CALLER = "checkout-service";

async function waitForNodes(pm, names) {
  await expect
    .poll(
      async () => {
        const result = await pm.serviceGraphPage.getTopologyViaAPI();
        const data = result.data?.nodes ? result.data : result.data?.data;
        const present = new Set(
          (data?.nodes || []).map((n) => n.id || n.label),
        );
        return names.every((n) => present.has(n));
      },
      {
        timeout: TOPOLOGY_WAIT_MS,
        intervals: [15000],
        message: `service graph nodes ${names.join(", ")}`,
      },
    )
    .toBe(true);
}

test.describe(
  "View Related on an inferred dependency offers Traces only (#17450)",
  { tag: "@enterprise" },
  () => {
    let pm;

    test.beforeAll(async ({ browser }) => {
      const context = await browser.newContext({
        storageState: "playwright-tests/utils/auth/user.json",
      });
      const page = await context.newPage();
      try {
        const traces = Array.from({ length: 4 }, (_, i) =>
          generateUninstrumentedDependencyTrace({ peerService: i % 2 === 0 }),
        );
        const result = await ingestTraces(page, traces, { delayMs: 50 });
        expect(result.successful, "all fixture traces must ingest").toBe(
          traces.length,
        );
      } finally {
        await context.close();
      }
    });

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      pm = new PageManager(page);
      await navigateToBase(page);
      await page.evaluate(() =>
        localStorage.setItem("serviceGraph_streamFilter", "default"),
      );
    });

    test(
      "an inferred datastore lists only Traces, an instrumented service still lists Logs",
      { tag: ["@bug-17450", "@P3", "@regression", "@tracesRegression"] },
      async ({ page }) => {
        test.setTimeout(TOPOLOGY_WAIT_MS + 180000);
        await waitForNodes(pm, [INFERRED_DATASTORE, CALLER]);
        await pm.serviceGraphPage.navigateToServiceGraphAndWaitForChart(
          "default",
        );

        const viewRelated = page.locator(
          '[data-test="service-graph-node-panel-view-related-btn"]',
        );
        const tracesItem = page.locator(
          '[data-test="service-graph-node-panel-view-related-traces-btn"]',
        );
        const logsItem = page.locator(
          '[data-test="service-graph-node-panel-view-related-logs-btn"]',
        );

        await pm.serviceGraphPage.clickNodeByName(CALLER);
        await viewRelated.click();
        await expect(tracesItem).toBeVisible();
        await expect(logsItem).toBeVisible();
        await page.keyboard.press("Escape");

        await pm.serviceGraphPage.clickNodeByName(INFERRED_DATASTORE);
        await pm.serviceGraphPage.expectSidePanelServiceName(
          INFERRED_DATASTORE,
        );
        await viewRelated.click();
        await expect(tracesItem).toBeVisible();
        await expect(logsItem).toHaveCount(0);
      },
    );
  },
);
