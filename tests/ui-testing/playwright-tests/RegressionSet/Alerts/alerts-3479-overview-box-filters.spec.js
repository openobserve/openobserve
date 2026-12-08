// ENT#3479: an Overview alert count box opens the alert list on the filter it counts, and "View all alerts" stays unfiltered.
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

// Counts are org-wide and move under other specs, so only the pressed tile and the route are asserted.
const BOXES = [
  { box: 'critical', tile: 'firing' },
  { box: 'failing', tile: 'error' },
];

test.describe('Overview alert boxes open the matching list filter (ENT#3479)', { tag: ['@alerts', '@regression', '@P2'] }, () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    await pm.homePage.openHomeTab('overview');
  });

  for (const { box, tile } of BOXES) {
    test(`the ${box} box opens the list with the ${tile} tile pressed`, async ({ page }) => {
      await pm.homePage.expectNoNeedsAttentionLine();
      await pm.homePage.clickOverviewAlertsBox(box);

      await expect(page).toHaveURL(/\/web\/alerts\?/);
      await pm.quickFilterCardsPage.expectCardSelected('alerts', tile, true);
      for (const other of ['total', 'active', 'paused']) await pm.quickFilterCardsPage.expectCardSelected('alerts', other, false);
    });
  }

  test('View all alerts opens the list on the Total tile', async ({ page }) => {
    await pm.homePage.clickOverviewAlertsViewAll();

    await expect(page).toHaveURL(/\/web\/alerts\?/);
    await pm.quickFilterCardsPage.expectCardSelected('alerts', 'total', true);
    await pm.quickFilterCardsPage.expectCardSelected('alerts', 'firing', false);
  });
});
