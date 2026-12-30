// #18425: the section tabs keep an accessible name at narrow width.
const { test, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

test.describe('Alert section tabs at narrow width', () => {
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

  test('section tabs keep an accessible name when their label is hidden on a narrow screen @bug-18425 @P2 @regression @alerts', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await pm.alertDestinationsPage.navigateToDestinations();
    await pm.alertsPage.expectSectionTabAccessibleName('alertList', 'All Alerts');
    await pm.alertsPage.expectSectionTabAccessibleName('alertTemplates', 'Destination Templates');
  });
});
