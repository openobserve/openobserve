// Copyright 2026 OpenObserve Inc.
// openobserve#16981 (o2-enterprise#3579): the anomaly form checks interval rules inline and refreshes its default SQL on a stream change.
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { listAnomalyDetections, deleteAnomaly } = require('../../utils/api-helper.js');
const { ingest, deleteStream } = require('../../utils/alerts-api-helpers.js');

test.describe(
  'Anomaly form interval rules and default SQL (#16981)',
  {
    tag: ['@anomaly', '@enterprise', '@regression', '@alertsRegression'],
  },
  () => {
    let pm;
    const run = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const templateName = `e2e_3579_tmpl_${run}`;
    const anomalyName = `e2e_3579_${run}`;
    const otherStream = `e2e_3579_other_${run}`;

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      pm = new PageManager(page);
      await ingest(page, otherStream, [{ level: 'info', msg: 'second stream' }]);
      // The wizard's Add button needs at least one template in the org.
      await pm.alertTemplatesPage.ensureTemplateExists(templateName);
      expect(
        await pm.anomalyDetectionPage.isAnomalyDetectionAvailable(),
        'anomaly detection must be on; this spec runs only in the ENT overlay',
      ).toBe(true);
      await pm.anomalyDetectionPage.navigateToAnomalyTab();
      await pm.anomalyDetectionPage.openAddAnomalyWizard();
      await pm.anomalyDetectionPage.fillBasicSetup(anomalyName, 'logs', 'e2e_automate');
      await pm.anomalyDetectionPage.openConfigTab();
    });

    test.afterEach(async () => {
      await pm.alertTemplatesPage.deleteTemplateViaApi(templateName);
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
