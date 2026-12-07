// The assistant gate needs an enterprise build, so this spec runs only from the ENT overlay.
const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { ingestTraces } = require("../../utils/trace-ingestion.js");

test.describe(
  "Traces RED panels show one ⋮ menu (#17623)",
  { tag: "@enterprise" },
  () => {
    let pm;

    // The Errors panel only draws once the window holds an error span.
    test.beforeAll(async ({ browser }) => {
      test.setTimeout(120000);
      const context = await browser.newContext({
        storageState: "playwright-tests/utils/auth/user.json",
      });
      const page = await context.newPage();
      try {
        await ingestTraces(page, 6, { forceScenario: "error" });
        await ingestTraces(page, 10, { forceScenario: "success" });
      } catch (e) {
        testLogger.warn("RED panel trace seeding failed (continuing)", {
          error: e.message,
        });
      } finally {
        await context.close();
      }
    });

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      pm = new PageManager(page);
      await pm.tracesPage.pinAssistantAvailable();
      await navigateToBase(page);
      await page.waitForLoadState("networkidle");
      await pm.tracesPage.navigateToTraces();
      await pm.tracesPage.isStreamSelectVisible();
      await pm.tracesPage.selectTraceStream("default");
    });

    test.afterEach(async ({}, testInfo) => {
      testLogger.testEnd(testInfo.title, testInfo.status);
    });

    test(
      "Rate and Errors each hold one ⋮ menu with the assistant and explore actions",
      { tag: ["@bug-17623", "@P2", "@regression", "@tracesRegression"] },
      async () => {
        await pm.tracesPage.setupTraceSearch();
        await pm.tracesPage.waitForTraceSearchResults();
        expect(
          await pm.tracesPage.hasTraceResults(),
          "Trace results must be available",
        ).toBeTruthy();
        expect(
          await pm.tracesPage.ensureMetricsDashboardVisible(),
          "RED charts must show",
        ).toBeTruthy();
        const rendered = await pm.tracesPage.waitForMetricsPanels();
        expect(rendered, `Panels rendered: ${rendered.join(", ")}`).toEqual(
          expect.arrayContaining(["Rate", "Errors"]),
        );

        for (const title of ["Rate", "Errors"]) {
          await pm.tracesPage.expectSinglePanelMenuTrigger(title);
          await pm.tracesPage.expectPanelMenuItems(title);
        }
      },
    );
  },
);
