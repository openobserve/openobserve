// #18425: while the explorer checks listed metrics for data it shows a scanning cue, not "No metrics with data found yet".
const { test, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

test.describe('Metrics Explorer scanning state', () => {
  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test('scanning cue shows while metrics are checked for data, not the no-match-yet state @bug-18425 @P2 @regression @metrics', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);

    await pm.metricsExplorerPage.stubMetricListWithoutData(60);
    await pm.metricsExplorerPage.delayDataChecks(3000);
    await pm.metricsExplorerPage.gotoExplorer();

    await pm.metricsExplorerPage.expectScanningNotNoMatchYet();
    await pm.metricsExplorerPage.expectScanSettled();
  });
});
