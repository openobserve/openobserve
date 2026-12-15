// OSS#17055 item 11: duplicating or moving a panel must carry its panel- and tab-scoped variables along, and leave global ones alone.
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const { DashboardPanelScopePage } = require('../../../pages/dashboardPages/dashboard-panel-scope.js');
const {
  ingestLogRows,
  getDashboard,
  dashboardVariable,
  seedScopedVariablesDashboard,
  deleteDashboard,
  deleteLogStream,
} = require('../../utils/dashboard-seed-api.js');

test.describe('Scoped dashboard variables follow a duplicated or moved panel (OSS#17055)', { tag: ['@dashboards', '@regression', '@P2'] }, () => {
  test.describe.configure({ mode: 'serial' });
  const stamp = `${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`;
  const stream = `e2e_17055_${stamp}`;
  const dashboardIds = [];
  let dashboardId;
  let scope;

  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: 'playwright-tests/utils/auth/user.json' });
    const page = await context.newPage();
    try {
      await navigateToBase(page);
      await ingestLogRows(page, stream, Array.from({ length: 5 }, (_, i) => ({ _timestamp: (Date.now() - (i + 1) * 1000) * 1000, level: 'info' })));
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
      for (const id of dashboardIds) await deleteDashboard(page, id);
      await deleteLogStream(page, stream);
    } finally {
      await page.close();
      await context.close();
    }
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    scope = new DashboardPanelScopePage(page);
  });

  test('a duplicated panel is added to the panel-scoped variable, and the global one is untouched', async ({ page }) => {
    const { dashboardId: id, panelId, panelTitle } = await seedScopedVariablesDashboard(page, { tag: 'dup', stamp, stream });
    dashboardId = id;
    dashboardIds.push(id);
    await scope.openDashboardTab(dashboardId, 'default');
    await scope.duplicatePanel(panelTitle, dashboardId);

    const saved = await getDashboard(page, dashboardId);
    const copyIds = saved.tabs[0].panels.map((p) => p.id).filter((id) => id !== panelId);
    expect(copyIds, 'exactly one copy was added').toHaveLength(1);
    expect((await dashboardVariable(page, dashboardId, 'pv')).panels, 'the copy sees the panel-scoped variable').toContain(copyIds[0]);
    expect((await dashboardVariable(page, dashboardId, 'gv')).tabs, 'the global variable is not scoped to anything').toEqual([]);
  });

  test('a moved panel brings its tab- and panel-scoped variables to the new tab', async ({ page }) => {
    const { dashboardId: id, panelId, panelTitle } = await seedScopedVariablesDashboard(page, { tag: 'mv', stamp, stream });
    dashboardId = id;
    dashboardIds.push(id);
    await scope.openDashboardTab(dashboardId, 'default');
    await scope.movePanelToTab(panelTitle, 'Second', dashboardId);

    const saved = await getDashboard(page, dashboardId);
    const tab = (id) => saved.tabs.find((t) => t.tabId === id);
    expect(tab('t2').panels.map((p) => p.id), 'the panel is in tab t2').toEqual([panelId]);
    expect(tab('default').panels, 'and gone from the default tab').toHaveLength(0);
    expect((await dashboardVariable(page, dashboardId, 'tv')).tabs, 'tab-scoped variable gains the new tab').toContain('t2');
    expect((await dashboardVariable(page, dashboardId, 'pv')).tabs, 'panel-scoped variable gains the new tab').toContain('t2');
    expect((await dashboardVariable(page, dashboardId, 'gv')).tabs).toEqual([]);

    await scope.openDashboardTab(dashboardId, 't2');
    for (const name of ['gv', 'tv', 'pv']) await expect(scope.variableChip(name), `${name} chip on the new tab`).toBeVisible({ timeout: 30000 });
    await expect(scope.panelMenu(panelTitle), 'the moved panel renders on t2').toBeVisible({ timeout: 30000 });
    await scope.expectPanelDrewChartWithData();
  });
});
