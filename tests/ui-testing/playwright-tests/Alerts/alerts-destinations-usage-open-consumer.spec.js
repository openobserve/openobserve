const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");
const { compositeAlert } = require("../utils/alerts-api-helpers.js");

// Each test seeds its own destination, so the parallel workers never share state.
const uniqueSeed = () =>
  `e2e_dest_open_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

test.describe("Alert Destination Usage: open a consumer from the dialog", () => {
  test.describe.configure({ mode: "parallel" });
  let pm;
  let folderId = null;
  let streamName = null;
  let templateName = null;
  let destinationName = null;
  let compositeId = null;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    folderId = null;
    streamName = null;
    templateName = null;
    destinationName = null;
    compositeId = null;
  });

  test.afterEach(async () => {
    // Consumers go first: a destination is refused while used, and children are refused while a composite uses them.
    if (compositeId) await pm.apiCleanup.deleteAlert(compositeId, folderId);
    if (folderId) {
      const alerts = await pm.apiCleanup.fetchAlertsInFolder(folderId);
      for (const alert of alerts) {
        await pm.apiCleanup.deleteAlert(alert.alert_id, folderId);
      }
    }
    if (destinationName) await pm.apiCleanup.deleteAlertDestination(destinationName);
    if (templateName) await pm.apiCleanup.deleteAlertTemplate(templateName);
    if (folderId) await pm.apiCleanup.deleteFolder(folderId);
    if (streamName) await pm.apiCleanup.deleteStream(streamName);
  });

  async function seedDestination(count) {
    const seed = uniqueSeed();
    const folder = await pm.apiCleanup.createAlertFolder(`${seed}_folder`);
    folderId = folder.folderId;
    // seedAlertsInFolder fills the sink before creating anything, so a part-way failure still cleans up.
    const sink = {};
    try {
      return { seed, ...(await pm.apiCleanup.seedAlertsInFolder(folderId, count, seed, { sink })) };
    } finally {
      ({ destinationName, templateName, streamName } = sink);
    }
  }

  async function openDialogFor(name) {
    await pm.alertDestinationsPage.navigateToDestinations();
    await pm.alertDestinationsPage.waitForDestinationListReady();
    await pm.alertDestinationsPage.searchDestinations(name);
    await pm.alertDestinationsPage.openImpactDialog(name);
  }

  // The row opens its target with window.open, so the original tab must stay on the dialog.
  async function clickRowForPopup(page, rowName) {
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      pm.alertDestinationsPage.getAlertRow(rowName).click(),
    ]);
    await popup.waitForLoadState("domcontentloaded");
    return popup;
  }

  test(
    "should open the composite alert detail in a new tab from a composite row",
    { tag: ["@alert-destination-usage", "@all"] },
    async ({ page }) => {
      const seeded = await seedDestination(2);
      const children = await pm.apiCleanup.fetchAlertsInFolder(folderId);
      const compositeName = `${seeded.seed}_comp`;
      compositeId = await pm.apiCleanup.createCompositeAlert(
        folderId,
        compositeAlert(compositeName, children.map((c) => c.alert_id), { destinations: [destinationName] }),
      );
      expect(compositeId).toBeTruthy();

      await openDialogFor(destinationName);
      await expect(pm.alertDestinationsPage.getAlertRow(compositeName)).toBeVisible({ timeout: 15000 });
      const popup = await clickRowForPopup(page, compositeName);

      const url = new URL(popup.url());
      expect(url.pathname).toContain(`/alerts/detail/${compositeId}`);
      expect(url.searchParams.get("folder")).toBe(folderId);
      await pm.alertDestinationsPage.expectPopupAlertTitle(popup, compositeName);
      await expect(pm.alertDestinationsPage.getImpactBody()).toBeVisible();
      await popup.close();
    },
  );
});
