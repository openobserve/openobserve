const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");

test.describe("Incident Map smoke", () => {
  test.describe.configure({ mode: "parallel" });
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "should open the Incident Map page from its URL and show the graph or its empty state",
    { tag: ["@incident-map", "@enterprise", "@P1", "@all"] },
    async () => {
      await pm.incidentMapPage.goto();
      await pm.incidentMapPage.expectHeader();
      await pm.incidentMapPage.expectGraphOrEmptyState();
    },
  );

  test(
    "should show the graph, the not-on-graph reason or the no-access state on an incident's Service map tab",
    { tag: ["@incident-map", "@enterprise", "@P2", "@all"] },
    async ({ page }) => {
      await pm.incidentsPage.goto("all");
      await page.locator(pm.incidentMapPage.incidentRow).first()
        .waitFor({ state: "visible", timeout: 15000 })
        .catch(() => {});
      const incidents = await page.locator(pm.incidentMapPage.incidentRow).count();
      test.skip(incidents === 0, "No incident exists in this org to open");

      await pm.incidentMapPage.openFirstIncident();
      await pm.incidentMapPage.openServiceMapTab();
      await pm.incidentMapPage.expectServiceMapOutcome();
    },
  );
});
