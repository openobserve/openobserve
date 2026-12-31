// #18472: an annotation source form checks a Custom SQL query against real rows and queries over _search_stream.
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const api = require('../../utils/dashboard-seed-api.js');

const UI = process.env.ZO_BASE_URL.replace(/\/$/, '');

test.describe.configure({ mode: 'serial' });

// The stream schema has `service`, so only the query's own columns can show it missing.
test.describe('Dashboard annotation source form checks (#18472)', { tag: ['@dashboards', '@regression', '@P2'] }, () => {
  const stamp = `${Date.now()}`;
  const stream = `ovn_c_18472_${stamp}`;
  const title = `ovn_c_18472_${stamp}`;
  const panelId = `Panel_${stamp}`;
  const created = { dashboardId: null };

  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: 'playwright-tests/utils/auth/user.json' });
    const page = await context.newPage();
    try {
      await navigateToBase(page);
      const now = Date.now() * 1000;
      await api.ingestLogRows(page, stream, [1, 2, 3].map((i) => ({ _timestamp: now - i * 60e6, message: `deploy ${i}`, service: 'checkout', latency: 100 + i })));
      created.dashboardId = await api.createDashboard(page, api.lineChartDashboard(title, stream, panelId));
    } finally {
      await context.close();
    }
  });

  test.afterAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: 'playwright-tests/utils/auth/user.json' });
    const page = await context.newPage();
    try {
      await navigateToBase(page);
      if (created.dashboardId) await api.deleteDashboard(page, created.dashboardId);
      await api.deleteLogStream(page, stream);
    } finally {
      await context.close();
    }
  });

  test('Run names a {field} the query leaves out and Save waits', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);
    const src = pm.dashboardAnnotationSources;
    await src.openNewSourceFormOnDashboard(pm.dashboardSetting, UI, api.orgIdentifier(), created.dashboardId);
    await src.fillCustomSqlSource({ name: 'missing field', sql: `SELECT _timestamp, message FROM "${stream}"`, titleTemplate: '{service}' });
    await src.run();
    await expect(src.previewFlags.filter({ hasText: '{service}' })).toBeVisible({ timeout: 30000 });
    await expect(src.saveBtn).toBeDisabled();
  });

  test('Run queries over _search_stream', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);
    const src = pm.dashboardAnnotationSources;
    await src.openNewSourceFormOnDashboard(pm.dashboardSetting, UI, api.orgIdentifier(), created.dashboardId);
    await src.fillCustomSqlSource({ name: 'stream search', sql: `SELECT _timestamp, message FROM "${stream}"`, titleTemplate: '{message}' });
    const urls = [];
    page.on('request', (r) => urls.push(new URL(r.url()).pathname));
    await src.run();
    await src.expectPreviewRows();
    expect(urls.filter((u) => u.endsWith('/_search_stream'))).not.toHaveLength(0);
    expect(urls.filter((u) => u.endsWith('/_search'))).toHaveLength(0);
  });
});
