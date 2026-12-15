// ENT#3479: an Overview alert count box opens the alert list on the filter it counts, and "View all alerts" stays unfiltered.
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { uniqueName } = require('../../utils/oncall-seed.js');
const {
  quietAlert, ingestLogs, deleteLogStream, createAlertInDefaultFolder, deleteAlertInDefaultFolder,
} = require('../../utils/regression-alert-fixtures.js');

// Counts are org-wide and move under other specs, so only the pressed tile and the route are asserted.
const BOXES = [
  { box: 'critical', tile: 'firing', level: 'critical' },
  { box: 'failing', tile: 'error' },
];

test.describe('Overview alert boxes open the matching list filter (ENT#3479)', { tag: ['@alerts', '@regression', '@P2'] }, () => {
  let pm;
  const created = { stream: null, id: null };

  // An org with no alert rules renders the empty Overview card and no boxes, so seed one.
  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage();
    try {
      created.stream = uniqueName('ovn_a_3479_s');
      const ing = await ingestLogs(page, created.stream, [{ level: 'info', msg: 'seed' }]);
      expect(ing.ok(), await ing.text()).toBe(true);
      const res = await createAlertInDefaultFolder(page, quietAlert(uniqueName('ovn_a_3479'), created.stream));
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

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    await pm.homePage.openOverviewWithAlertBoxes();
  });

  for (const { box, tile, level } of BOXES) {
    test(`the ${box} box opens the list with the ${tile} tile pressed`, async ({ page }) => {
      await pm.homePage.expectNoNeedsAttentionLine();
      await pm.homePage.clickOverviewAlertsBox(box);

      await expect(page).toHaveURL(/\/web\/alerts\?/);
      if (level) await expect(page, 'the box carries its level into the list').toHaveURL(new RegExp(`[?&]level=${level}(&|$)`));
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
