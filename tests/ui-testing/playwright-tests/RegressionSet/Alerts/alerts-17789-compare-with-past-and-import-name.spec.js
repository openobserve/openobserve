// Copyright 2026 OpenObserve Inc.

// #17789: a custom Compare with Past value is saved (#6750), and importing a name the folder already holds is stopped (#16020).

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
  listAlertsInFolder,
  deleteAlertInFolder,
  seedAlertFixturesOnce,
} = require('../../utils/alerts-api-helpers.js');

function sqlAlert(name) {
  const alert = simpleAlert(name);
  alert.query_condition.type = 'sql';
  alert.query_condition.sql = `SELECT histogram(_timestamp) as ts, count(*) as cnt FROM "${STREAM}" GROUP BY ts`;
  return alert;
}

test.describe(
  'Alerts — Compare with Past custom value and import name check (#17789)',
  {
    tag: ['@alerts', '@alertsCompareWithPast', '@regression'],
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

    async function seed(page, payload) {
      const response = await createAlert(page, payload);
      expect(response.status(), await response.text()).toBe(200);
      const id = await findAlertId(page, payload.name);
      expect(id, `seeded alert ${payload.name} must be listable`).toBeTruthy();
      created.push(id);
      return id;
    }

    test('a 45 minute custom offset is saved and shown on reopen', async ({ page }) => {
      const id = await seed(page, sqlAlert(uniq('auto_17789_cwp')));

      await pm.alertFormRegressionPage.openEditor(id);
      await pm.alertFormRegressionPage.addCompareWindowWithCustomMinutes(45);
      const put = await pm.alertFormRegressionPage.saveAndWaitForUpdate();
      expect(put.status(), await put.text()).toBe(200);
      expect((await getAlert(page, id)).query_condition.multi_time_range).toEqual([{ offSet: '45m' }]);

      await pm.alertFormRegressionPage.openEditor(id);
      await pm.alertFormRegressionPage.expectCompareWindow('Past 45 Minutes');
    });

    test('importing a name the folder already holds asks for a new name and creates nothing', async ({ page }) => {
      const name = uniq('auto_17789_dup');
      await seed(page, simpleAlert(name));

      await pm.alertNoDestinationPage.openImport();
      await pm.alertNoDestinationPage.importAlerts([simpleAlert(name)]);
      await pm.alertNoDestinationPage.expectImportRejected(`"${name}" already exists in this folder`);
      await pm.alertFormRegressionPage.expectImportRenameBox();

      const sameName = (await listAlertsInFolder(page, 'default')).filter((a) => a.name === name);
      created.push(...sameName.map((a) => a.alert_id).filter((id) => !created.includes(id)));
      expect(sameName).toHaveLength(1);
    });
  },
);
