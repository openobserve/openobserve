// ENT#3479: the Overview "Open incidents" box opens the incident list filtered to Open.
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

test.describe('Overview open-incidents box (ENT#3479)', { tag: ['@incidents', '@regression', '@P2', '@incidentsRegression'] }, () => {
  test('the Open incidents box opens the incident list on the Open filter only', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);
    await pm.homePage.openHomeTab('overview');
    await pm.homePage.clickOverviewAlertsBox('incidents');

    await expect(page).toHaveURL(/\/web\/incidents\?/);
    await expect(page.locator('[data-test="incident-status-filter-group"]')).toBeVisible({ timeout: 30000 });
    await pm.incidentsPage.expectOnlyStatusSelected('open', ['active', 'open', 'resolved', 'all']);
  });
});
