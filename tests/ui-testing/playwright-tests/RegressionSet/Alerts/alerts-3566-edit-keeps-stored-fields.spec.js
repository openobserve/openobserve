// Copyright 2026 OpenObserve Inc.

// #17662 (o2-enterprise#3566): saving an alert unchanged keeps notify_on_warning and a 90 s hold.

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const {
  uniq,
  simpleAlert,
  findAlertIdInFolder,
  deleteAlertInFolder,
  seedAlertFixturesOnce,
  api,
  urls,
} = require('../../utils/alerts-api-helpers.js');

async function storedAlert(page, id, folder) {
  const r = await api(page, 'get', `${urls().v2}/alerts/${id}?folder=${folder}`);
  expect(r.status(), await r.text()).toBe(200);
  return r.json();
}

test.describe(
  'Alerts — an unchanged edit keeps stored fields (#17662)',
  {
    tag: ['@alerts', '@alertsEditKeepsFields', '@regression'],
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
      for (const [id, folder] of created) await deleteAlertInFolder(page, id, folder);
    });

    async function seed(page, payload, folder) {
      const response = await api(page, 'post', `${urls().v2}/alerts?folder=${folder}`, payload);
      expect(response.status(), await response.text()).toBe(200);
      const id = await findAlertIdInFolder(page, payload.name, folder);
      expect(id, `seeded alert ${payload.name} must be listable`).toBeTruthy();
      created.push([id, folder]);
      return id;
    }

    test('notify_on_warning off and a 90 s hold survive a Save with no changes', async ({ page }) => {
      const payload = simpleAlert(uniq('auto_3566_keep'));
      payload.trigger_condition.notify_on_warning = false;
      payload.pending_period_sec = 90;
      const id = await seed(page, payload, 'default');
      expect((await storedAlert(page, id, 'default')).trigger_condition.notify_on_warning).toBe(false);

      await pm.alertFormRegressionPage.openEditor(id);
      const put = await pm.alertFormRegressionPage.saveAndWaitForUpdate();
      expect(put.status(), await put.text()).toBe(200);

      const stored = await storedAlert(page, id, 'default');
      expect(stored.trigger_condition.notify_on_warning).toBe(false);
      expect(stored.pending_period_sec).toBe(90);
    });
  },
);
