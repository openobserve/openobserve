// A dashboard link's panelId opens that panel in View Panel, on the tab that holds it (#17724).

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const PageManager = require('../../../pages/page-manager.js');
const testLogger = require('../../utils/test-logger.js');
const { ORG, namespaceTablePanel, createDashboard, deleteCreatedDashboards } = require('../../utils/dashboard-auto-run-fixtures.js');

const SECOND_TAB = 'second';

async function createTwoTabDashboard() {
  return createDashboard(`panel_link_${Date.now()}_${Math.floor(Math.random() * 1e4)}`, {
    tabs: [
      { tabId: 'default', name: 'Default', panels: [namespaceTablePanel('p_first', 'first')] },
      { tabId: SECOND_TAB, name: 'Second', panels: [namespaceTablePanel('p_second', 'second')] },
    ],
  });
}

test.describe('Dashboard link with a panelId (#17724)', {
  tag: ['@bug-17724', '@P2', '@regression', '@dashboardRegression'],
}, () => {
  test.afterAll(async () => {
    await deleteCreatedDashboards();
  });

  test('opens the linked panel in View Panel on its own tab, and closing it drops panelId from the URL', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);
    const dashboardId = await createTwoTabDashboard();

    // The link names the first tab, as a link copied before a tab switch would.
    await pm.dashboardPanelLink.openLink(ORG(), dashboardId, { tab: 'default', panelId: 'p_second' });

    await pm.dashboardPanelLink.expectTabSelected(SECOND_TAB);
    await pm.dashboardPanelLink.expectViewPanelOn('p_second');
    await pm.dashboardPanelLink.expectUrlPanelId('p_second');

    await pm.dashboardPanelLink.closeViewPanel();
    await pm.dashboardPanelLink.expectUrlPanelId(null);
    await expect(pm.dashboardPanelLink.panel('p_second')).toBeVisible();
    await pm.dashboardPanelLink.expectTabSelected(SECOND_TAB);
  });

  test('opens the dashboard as usual, with a warning, when the linked panel is not on it', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);
    const dashboardId = await createTwoTabDashboard();

    await pm.dashboardPanelLink.openLink(ORG(), dashboardId, { tab: 'default', panelId: 'p_missing' });

    await pm.dashboardPanelLink.expectPanelNotFoundWarning();
    await expect(pm.dashboardPanelLink.panel('p_first')).toBeVisible({ timeout: 30000 });
    await pm.dashboardPanelLink.expectUrlPanelId(null);
    await expect(pm.dashboardPanelLink.viewPanel).toBeHidden();
  });
});
