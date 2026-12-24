// #18425: a failed alert-sources list shows a load error with Retry, and the section tabs keep an accessible name at narrow width.
const { test, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

test.describe('Alert states load error and narrow tabs', () => {
  test.describe.configure({ mode: 'parallel' });
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test('alert sources list failure shows the load error with Retry, and Retry recovers @bug-18425 @P2 @regression @alerts', async () => {
    await pm.alertSourcesPage.failList();
    await pm.alertSourcesPage.goto();
    await pm.alertSourcesPage.expectLoadError();

    await pm.alertSourcesPage.restoreList();
    await pm.alertSourcesPage.clickRetry();
    await pm.alertSourcesPage.expectLoadErrorGone();
  });

  test('section tabs keep an accessible name when their label is hidden on a narrow screen @bug-18425 @P2 @regression @alerts', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await pm.alertDestinationsPage.navigateToDestinations();
    await pm.alertsPage.expectSectionTabAccessibleName('alertList', 'All Alerts');
    await pm.alertsPage.expectSectionTabAccessibleName('alertTemplates', 'Destination Templates');
  });
});
