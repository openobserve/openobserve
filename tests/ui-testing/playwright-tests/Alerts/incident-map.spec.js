const {
  test,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");

test.describe("Incident Map smoke", () => {
  test.describe.configure({ mode: "parallel" });
  let pm;
  let seeded;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    pm = new PageManager(page);
    await navigateToBase(page);
    seeded = await pm.incidentMapPage.seedIncident();
    testLogger.info(`Seeded incident ${seeded.incidentId} on service ${seeded.service}`);
  });

  test.afterEach(async () => {
    await pm.incidentMapPage.cleanupSeededIncident();
  });

  test(
    "should open the Incident Map page from its URL and list an incident whose service is not on the graph",
    { tag: ["@incident-map", "@enterprise", "@P1", "@all"] },
    async () => {
      await pm.incidentMapPage.goto();
      await pm.incidentMapPage.expectHeader();
      await pm.incidentMapPage.expectTopologyAnswered();
      await pm.incidentMapPage.expectListedNotInGraph(seeded.incidentId, seeded.service);
    },
  );

  test(
    "should show why an incident is not on the graph on its Service map tab",
    { tag: ["@incident-map", "@enterprise", "@P2", "@all"] },
    async () => {
      await pm.incidentsPage.gotoDetail(seeded.incidentId);
      await pm.incidentMapPage.expectDetailPage();
      await pm.incidentMapPage.openServiceMapTab();
      await pm.incidentMapPage.expectTopologyAnswered();
      await pm.incidentMapPage.expectServiceNotInGraph(seeded.service);
    },
  );
});
