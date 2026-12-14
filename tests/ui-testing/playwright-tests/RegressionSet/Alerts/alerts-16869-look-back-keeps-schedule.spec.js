// Copyright 2026 OpenObserve Inc.

// #17775 (P1-A and P1-B of #16869): Look back leaves a saved schedule alone; a failed preview shows no verdict.

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const {
  STREAM,
  uniq,
  simpleAlert,
  createAlert,
  findAlertId,
  getAlert,
  deleteAlertInFolder,
  seedAlertFixturesOnce,
} = require('../../utils/alerts-api-helpers.js');

test.describe(
  'Alerts — look back keeps a saved schedule (#16869)',
  {
    tag: ['@alerts', '@alertsLookBackSchedule', '@regression'],
  },
  () => {
    let pm;
    let created = [];

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      pm = new PageManager(page);
      created = [];
      await seedAlertFixturesOnce(page);
      await navigateToBase(page);
    });

    test.afterEach(async ({ page }) => {
      for (const id of created) await deleteAlertInFolder(page, id, 'default');
    });

    test('Look back 20 on an alert checked every 5 with a 30 cooldown keeps both', async ({ page }) => {
      const payload = simpleAlert(uniq('auto_16869_lookback'));
      Object.assign(payload.trigger_condition, { period: 10, frequency: 5, silence: 30 });
      const response = await createAlert(page, payload);
      expect(response.status(), await response.text()).toBe(200);
      const id = await findAlertId(page, payload.name);
      expect(id, `seeded alert ${payload.name} must be listable`).toBeTruthy();
      created.push(id);

      await pm.alertFormRegressionPage.openEditor(id);
      await pm.alertFormRegressionPage.setLookBack(20);
      const put = await pm.alertFormRegressionPage.saveAndWaitForUpdate();
      expect(put.status(), await put.text()).toBe(200);

      const { trigger_condition: stored } = await getAlert(page, id);
      expect(stored.period).toBe(20);
      expect(stored.frequency).toBe(5);
      expect(stored.silence).toBe(30);
    });

    test('a preview whose query fails drops the earlier verdict and says Query failed', async () => {
      await pm.alertSaveQueryModePage.openNewAlert();
      await pm.alertSaveQueryModePage.selectStream(STREAM);
      await pm.alertSaveQueryModePage.selectQueryMode('sql');
      await pm.alertSaveQueryModePage.setSql(
        `SELECT histogram(_timestamp) AS ts, count(*) AS cnt FROM "${STREAM}" GROUP BY ts`,
      );
      await pm.alertFormRegressionPage.expectPreviewVerdict();

      const failedRun = pm.alertFormRegressionPage.waitForPreviewRun('no_such_fn');
      await pm.alertSaveQueryModePage.setSql(
        `SELECT histogram(_timestamp) AS ts, no_such_fn(level) AS cnt FROM "${STREAM}" GROUP BY ts`,
      );
      await failedRun;
      await pm.alertFormRegressionPage.expectNoPreviewVerdict();
      await pm.alertFormRegressionPage.expectPreviewQueryFailed();
    });
  },
);
