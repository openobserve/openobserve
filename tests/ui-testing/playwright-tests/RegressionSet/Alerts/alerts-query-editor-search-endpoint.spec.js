const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { seedNotificationDestination } = require('../../utils/slo-seed.js');
const { urls, api } = require('../../utils/alerts-api-helpers.js');

const RUN_ID = Date.now().toString(36).slice(-6);
const PREFIX = `e2e_alert_11167_${RUN_ID}`;
const STREAM = 'e2e_automate';

// Run Query and Apply VRL share `triggerQuery`, so the endpoint it picks is the contract.
test.describe('Alerts query editor picks the right search endpoint', () => {
  test.describe.configure({ mode: 'serial' });
  let pm;

  test.beforeAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: 'playwright-tests/utils/auth/user.json' });
    const page = await context.newPage();
    // The self-ingest sink is loopback, which the SSRF guard refuses; this
    // destination only has to exist so Add Alert is enabled.
    await seedNotificationDestination(page, PREFIX, { url: 'https://example.com/webhook' });
    await context.close();
  });

  test.afterAll(async ({ browser }) => {
    const context = await browser.newContext({ storageState: 'playwright-tests/utils/auth/user.json' });
    const page = await context.newPage();
    try {
      // The template is refused while the destination still names it.
      for (const path of [`destinations/${PREFIX}_dest`, `templates/${PREFIX}_tmpl`]) {
        const response = await api(page, 'delete', `${urls().v1}/alerts/${path}`);
        if (!response.ok()) testLogger.warn('Notification fixture cleanup refused', { path, status: response.status() });
      }
    } finally {
      await context.close();
    }
  });

  test.beforeEach(async ({ page }) => {
    pm = new PageManager(page);
    await navigateToBase(page);
    await pm.alertsPage.navigateToAlertsPage();
  });

  // UI searches stream (AGENTS.md); a single window must never take the multi-window endpoint.
  test('single-window Run Query streams over _search_stream, never a multi-window search', {
    tag: ['@bug-11167', '@P2', '@regression', '@alertsRegression', '@alertsRegressionQueryEditor']
  }, async () => {
    await pm.alertsPage.setupScheduledAlertWizardToStep2(STREAM, `${PREFIX}_single`);
    await pm.alertsPage.captureSearchRequests();

    await pm.alertsPage.clickSqlTab();
    await pm.alertsPage.clickViewEditorButton();
    await pm.alertsPage.typeSqlInEditor(`SELECT COUNT(*) as cnt FROM "${STREAM}"`);
    const run = await pm.alertsPage.runQueryAndGetSearchResult();

    expect(run.endpoint, 'Run Query itself must use the single-window stream').toBe('_search_stream');
    expect(run.status).toBe(200);
    await pm.alertsPage.expectSqlOutputRendered();
    const endpoints = pm.alertsPage.getCapturedSearchEndpoints();
    expect(endpoints).toContain('_search_stream');
    expect(endpoints).not.toContain('_search_multi');
    expect(endpoints).not.toContain('_search_multi_stream');
    expect(endpoints, 'no one-shot search once streaming is available').not.toContain('_search');
    testLogger.info('Single-window query streamed over _search_stream', { endpoints });
  });

  test('the all-time-windows badge stays hidden without comparison windows', {
    tag: ['@bug-11167', '@P2', '@regression', '@alertsRegression', '@alertsRegressionQueryEditor']
  }, async () => {
    await pm.alertsPage.setupScheduledAlertWizardToStep2(STREAM, `${PREFIX}_badge`);

    await pm.alertsPage.clickSqlTab();
    await pm.alertsPage.clickViewEditorButton();
    await pm.alertsPage.typeSqlInEditor(`SELECT COUNT(*) as cnt FROM "${STREAM}"`);
    const run = await pm.alertsPage.runQueryAndGetSearchResult();
    expect(run.status).toBe(200);

    await pm.alertsPage.expectNoMultiWindowBadge();
    testLogger.info('Multi-window badge correctly absent');
  });
});
