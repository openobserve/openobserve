// ENT#3479: the Overview "Open incidents" box opens the incident list filtered to Open.
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { uniqueName } = require('../../utils/oncall-seed.js');
const {
  quietAlert, ingestLogs, deleteLogStream, createAlertInDefaultFolder, deleteAlertInDefaultFolder,
} = require('../../utils/regression-alert-fixtures.js');

test.describe('Overview open-incidents box (ENT#3479)', { tag: ['@incidents', '@regression', '@P2', '@incidentsRegression'] }, () => {
  const created = { stream: null, id: null };

  // An org with no alert rules renders the empty Overview card and no boxes, so seed one.
  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage();
    try {
      created.stream = uniqueName('ovn_i_3479_s');
      const ing = await ingestLogs(page, created.stream, [{ level: 'info', msg: 'seed' }]);
      expect(ing.ok(), await ing.text()).toBe(true);
      const res = await createAlertInDefaultFolder(page, quietAlert(uniqueName('ovn_i_3479'), created.stream));
      expect(res.ok(), await res.text()).toBe(true);
      created.id = (await res.json()).id;
    } finally {
      await page.close();
    }
  });

  test.afterAll(async ({ browser }) => {
    const page = await browser.newPage();
    try {
      if (created.id) await deleteAlertInDefaultFolder(page, created.id);
      if (created.stream) await deleteLogStream(page, created.stream);
    } finally {
      await page.close();
    }
  });

  test('the Open incidents box opens the incident list on the Open filter only', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);
    await pm.homePage.openHomeTab('overview');
    await expect(page.locator('[data-test="overview-alerts-boxes"]')).toBeVisible({ timeout: 40000 });
    await pm.homePage.clickOverviewAlertsBox('incidents');

    await expect(page).toHaveURL(/\/web\/incidents\?/);
    await expect(page.locator('[data-test="incident-status-filter-group"]')).toBeVisible({ timeout: 30000 });
    await pm.incidentsPage.expectOnlyStatusSelected('open', ['active', 'open', 'resolved', 'all']);
  });
});
