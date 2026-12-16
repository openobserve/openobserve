// Copyright 2026 OpenObserve Inc.

// #17690: an empty alert folder in an org with alerts elsewhere offers to search all folders.

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const {
  uniq,
  simpleAlert,
  api,
  urls,
  findAlertIdInFolder,
  deleteAlertInFolder,
  createAlertFolder,
  deleteAlertFolder,
  seedAlertFixturesOnce,
} = require('../../utils/alerts-api-helpers.js');

test.describe(
  'Alerts — empty folder points to other folders (#17690)',
  {
    tag: ['@alerts', '@alertsEmptyFolder', '@regression'],
  },
  () => {
    let pm;
    let full;
    let empty;
    let alertId;

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      pm = new PageManager(page);
      alertId = null;
      await seedAlertFixturesOnce(page);
      await navigateToBase(page);
      full = await createAlertFolder(page, uniq('auto_17690_full'));
      empty = await createAlertFolder(page, uniq('auto_17690_empty'));
    });

    test.afterEach(async ({ page }) => {
      await deleteAlertInFolder(page, alertId, full);
      await deleteAlertFolder(page, full);
      await deleteAlertFolder(page, empty);
    });

    test('Search all folders from an empty folder finds the alert filed elsewhere', async ({ page }) => {
      const name = uniq('auto_17690_elsewhere');
      const response = await api(page, 'post', `${urls().v2}/alerts?folder=${full}`, {
        ...simpleAlert(name),
        enabled: false,
      });
      expect(response.status(), await response.text()).toBe(200);
      alertId = await findAlertIdInFolder(page, name, full);
      expect(alertId, `seeded alert ${name} must be listable`).toBeTruthy();

      await pm.alertListFiltersPage.openEmptyFolder(empty);
      await pm.alertListFiltersPage.searchAllFoldersFromEmptyFolder();
      await pm.alertListFiltersPage.showAllStates();
      await pm.alertListFiltersPage.expectRows([name], []);
    });
  },
);
