// #18425 (enterprise): a failed alert-sources list shows a load error with Retry; /alert-sources is enterprise-only.
const { test, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

test.describe('Alert sources load error (enterprise)', () => {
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
});
