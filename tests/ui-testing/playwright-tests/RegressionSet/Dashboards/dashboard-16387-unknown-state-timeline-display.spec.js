// OSS#16387: a state-timeline panel stored with a Display value this build does not offer must still open, save and let the user reset it.
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { DashboardPanelScopePage } = require('../../../pages/dashboardPages/dashboard-panel-scope.js');
const {
  ingestLogRows,
  createDashboard,
  storedStateTimelineDisplay,
  deleteDashboard,
  deleteLogStream,
  unknownStateTimelineDisplayDashboard,
} = require('../../utils/dashboard-seed-api.js');

const PANEL_ID = 'Panel_16387';
const UNKNOWN = 'grid';

test.describe('State timeline keeps an unknown Display value editable (OSS#16387)', { tag: ['@dashboards', '@regression', '@P2'] }, () => {
  test.describe.configure({ mode: 'serial' });
  const stamp = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
  const stream = `e2e_16387_${stamp}`;
  let dashboardId;
  let pm;
  let scope;

  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: 'playwright-tests/utils/auth/user.json' });
    const page = await context.newPage();
    try {
      await navigateToBase(page);
      await ingestLogRows(page, stream, Array.from({ length: 5 }, (_, i) => ({ _timestamp: (Date.now() - (i + 1) * 1000) * 1000, host: 'h1' })));
      dashboardId = await createDashboard(page, unknownStateTimelineDisplayDashboard(`e2e_16387_${stamp}`, stream, PANEL_ID));
    } finally {
      await page.close();
      await context.close();
    }
  });

  test.afterAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: 'playwright-tests/utils/auth/user.json' });
    const page = await context.newPage();
    try {
      await navigateToBase(page);
      if (dashboardId) await deleteDashboard(page, dashboardId);
      await deleteLogStream(page, stream);
    } finally {
      await page.close();
      await context.close();
    }
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    scope = new DashboardPanelScopePage(page);
  });

  test('the picker shows the stored value and Save keeps it', async ({ page }) => {
    await scope.openPanelConfig(dashboardId, PANEL_ID);
    await pm.dashboardPanelConfigs.expectConfigSelectValue(pm.dashboardPanelConfigs.stateTimelineDisplayTrigger, UNKNOWN);

    await pm.dashboardPanelActions.savePanel();
    expect(await storedStateTimelineDisplay(page, dashboardId), 'Save neither rejects nor rewrites the unknown value').toBe(UNKNOWN);
  });

  test('picking Default and saving removes the stored value', async ({ page }) => {
    await scope.openPanelConfig(dashboardId, PANEL_ID);
    await pm.dashboardPanelConfigs.selectStateTimelineDisplay('Default (Bands)');
    await pm.dashboardPanelActions.savePanel();

    expect(await storedStateTimelineDisplay(page, dashboardId), 'the key is gone, not set to the sentinel').toBeUndefined();
  });
});
