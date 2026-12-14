// Copyright 2026 OpenObserve Inc.
// openobserve#16981 (o2-enterprise#3579): the anomaly form checks interval rules inline and refreshes its default SQL on a stream change.
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { listAnomalyDetections, deleteAnomaly } = require('../../utils/api-helper.js');
const { ingest, deleteStream, api, urls } = require('../../utils/alerts-api-helpers.js');

test.describe(
  'Anomaly form interval rules and default SQL (#16981)',
  {
    tag: ['@anomaly', '@enterprise', '@regression', '@alertsRegression'],
  },
  () => {
    let pm;
    let anomalyName;
    let otherStream;

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      anomalyName = `e2e_3579_${run}`;
      otherStream = `e2e_3579_other_${run}`;
      // Seed before the app loads so its stream list already holds the new stream.
      const seeded = await ingest(page, otherStream, [{ level: 'info', msg: 'second stream' }]);
      expect(seeded.status(), await seeded.text()).toBe(200);
      await expect
        .poll(
          async () => {
            const res = await api(page, 'get', `${urls().v1}/streams?type=logs&keyword=${otherStream}`);
            return ((await res.json()).list || []).some((s) => s.name === otherStream);
          },
          { timeout: 30000, message: `stream ${otherStream} must be listed` },
        )
        .toBe(true);
      await navigateToBase(page);
      pm = new PageManager(page);
      await pm.anomalyFormRegressionPage.expectAnomalyDetectionOn();
      await pm.anomalyDetectionPage.navigateToAnomalyTab();
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await pm.anomalyDetectionPage.fillBasicSetup(anomalyName, 'logs', 'e2e_automate');
      await pm.anomalyDetectionPage.openConfigTab();
    });

    test.afterEach(async ({ page }) => {
      const saved = (await listAnomalyDetections(page)).find((a) => a.name === anomalyName);
      if (saved) await deleteAnomaly(page, saved.anomaly_id || saved.id);
      await deleteStream(page, otherStream);
    });

    test('a 7m resolution is refused inline for leaving the time grid', async () => {
      await pm.anomalyDetectionPage.setHistogramInterval(7, 'm');
      await pm.anomalyDetectionPage.save();
      await pm.anomalyFormRegressionPage.expectResolutionError('Detection Resolution 7m does not fit the time grid');
    });

    test('a 25m check on a 10m resolution asks for a whole multiple', async () => {
      await pm.anomalyDetectionPage.setHistogramInterval(10, 'm');
      await pm.anomalyDetectionPage.setScheduleInterval(25, 'm');
      await pm.anomalyDetectionPage.save();
      await pm.anomalyFormRegressionPage.expectScheduleError('must be a whole multiple of the Detection Resolution');
    });

    test('the untouched default SQL follows a stream change', async () => {
      await pm.anomalyDetectionPage.selectQueryMode('custom_sql');
      await pm.anomalyFormRegressionPage.expectCustomSqlReads('e2e_automate');
      await pm.anomalyDetectionPage.selectStreamName(otherStream);
      await pm.anomalyFormRegressionPage.expectCustomSqlReads(otherStream);
    });
  },
);
