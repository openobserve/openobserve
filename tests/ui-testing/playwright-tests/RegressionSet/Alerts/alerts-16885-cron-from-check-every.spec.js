// Copyright 2026 OpenObserve Inc.

// #16885: switching Check every to Cron keeps the interval, or leaves the cron empty when no cron step can.

const { test, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { STREAM, seedAlertFixturesOnce } = require('../../utils/alerts-api-helpers.js');

test.describe(
  'Alerts — Check every converted to cron (#16885)',
  {
    tag: ['@alerts', '@alertsCronConversion', '@regression'],
  },
  () => {
    let pm;

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      pm = new PageManager(page);
      await seedAlertFixturesOnce(page);
      await navigateToBase(page);
      await pm.alertFormRegressionPage.openNewAlert({ stream: STREAM });
    });

    test('every 2 hours becomes an hourly-step cron, not a 120-minute step', async () => {
      await pm.alertFormRegressionPage.setCheckEvery(2, 'Hours');
      await pm.alertFormRegressionPage.switchCheckEveryToCron();
      await pm.alertFormRegressionPage.expectCron('0 0 */2 * * *');
    });

    test('every 90 minutes has no even cron step, so the cron stays empty', async () => {
      await pm.alertFormRegressionPage.setCheckEvery(90, 'Minutes');
      await pm.alertFormRegressionPage.switchCheckEveryToCron();
      await pm.alertFormRegressionPage.expectCron('');
    });
  },
);
