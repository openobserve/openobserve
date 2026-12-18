// tracesRedActions.spec.js — Create alert and Add to dashboard from the Traces RED charts and the ≡ menu.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { ingestTraces } = require('../utils/trace-ingestion.js');
const { DEST, seedAlertFixturesOnce } = require('../utils/alerts-api-helpers.js');
const fx = require('../utils/alert-form-fixtures.js');

const RED_TITLE_PREFIXES = ['Rate · ', 'Errors · ', 'Duration · '];

test.describe('Traces RED actions', () => {
  let pm;
  const created = [];

  // The Errors seed query needs at least one error span in the window.
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120000);
    const context = await browser.newContext({
      storageState: 'playwright-tests/utils/auth/user.json',
    });
    const page = await context.newPage();
    try {
      await ingestTraces(page, 6, { forceScenario: 'error' });
      await ingestTraces(page, 10, { forceScenario: 'success' });
    } catch (e) {
      testLogger.warn('RED actions trace seeding failed (continuing)', { error: e.message });
    } finally {
      await context.close();
    }
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    await page.waitForLoadState('networkidle');
    await pm.tracesPage.navigateToTraces();
    await pm.tracesPage.isStreamSelectVisible();
    await pm.tracesPage.selectTraceStream('default');
  });

  test.afterEach(async ({ page }, testInfo) => {
    const leaked = await fx.deleteAlerts(page, created.splice(0));
    expect(leaked, 'every alert a test saved is deleted').toEqual([]);
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  async function searchAndShowCharts() {
    await pm.tracesPage.setupTraceSearch();
    await pm.tracesPage.waitForTraceSearchResults();
    expect(await pm.tracesPage.hasTraceResults(), 'Trace results must be available').toBeTruthy();
    expect(await pm.tracesPage.ensureMetricsDashboardVisible(), 'RED charts must show').toBeTruthy();
    const rendered = await pm.tracesPage.waitForMetricsPanels();
    expect(rendered, `Panels rendered: ${rendered.join(', ')}`).toContain('Errors');
  }

  test('Errors ⋮ → Create alert opens the alert form with a traces HAVING query and a ≥ 1 row trigger', {
    tag: ['@tracesRedActions', '@traces', '@alertsForm', '@P0', '@all'],
  }, async ({ page }) => {
    // The alert form loads its destination list once on mount, so DEST must exist before it opens.
    await seedAlertFixturesOnce(page);
    await searchAndShowCharts();

    await pm.tracesPage.createAlertFromChartMenu('Errors');

    await pm.createAlertFromSourceDialog.expectDialogVisible();
    const preview = pm.createAlertFromSourceDialog.queryPreview;
    await expect(preview).toBeVisible({ timeout: 15000 });
    await expect(preview).toContainText(/HAVING/i);
    await expect(preview).toContainText("span_status = 'ERROR'");

    await pm.createAlertFromSourceDialog.clickContinue();
    await pm.tracesPage.expectAlertFormPrefilledFromTraces();

    // The prefilled form must also save what it showed: the traces HAVING query and the >= 1 trigger.
    const name = fx.afsName('from_traces');
    await pm.alertFormSections.nameAlert(name);
    await pm.alertFormSections.pickDestination(DEST);
    const saved = await pm.alertFormSections.saveAndReadBack();
    created.push({ id: saved.id });
    expect(saved.alert.name).toBe(name);
    expect(saved.alert.stream_type).toBe('traces');
    expect(saved.alert.stream_name).toBe('default');
    expect(saved.alert.query_condition.type).toBe('sql');
    expect(saved.alert.query_condition.sql).toMatch(/HAVING/i);
    expect(saved.alert.query_condition.sql).toContain("span_status = 'ERROR'");
    expect(saved.alert.trigger_condition.threshold).toBe(1);
    expect(saved.alert.trigger_condition.operator).toBe('>=');
  });

  test('≡ → Add RED charts to dashboard adds Rate, Errors and Duration panels', {
    tag: ['@tracesRedActions', '@traces', '@P0', '@all'],
  }, async ({ page }) => {
    const dashboardTitle = `traces_red_${Date.now()}`;
    const { dashboardId, folderId } = await pm.apiCleanup.createDashboardWithPanel(
      dashboardTitle,
      'seed',
      'e2e_automate',
    );

    try {
      await searchAndShowCharts();

      await pm.tracesPage.clickAddRedChartsToDashboard();
      await pm.tracesPage.expectAddToDashboardPanels(3);
      await pm.tracesPage.selectDashboardInAddDialog(dashboardTitle);
      await pm.tracesPage.confirmAddToDashboard();

      await expect(page).toHaveURL(new RegExp(`dashboard=${dashboardId}`), { timeout: 30000 });
      for (const prefix of RED_TITLE_PREFIXES) {
        await expect(page.getByText(prefix, { exact: false }).first()).toBeVisible({ timeout: 30000 });
      }
    } finally {
      await pm.apiCleanup.deleteDashboard(dashboardId, folderId);
    }
  });
});
