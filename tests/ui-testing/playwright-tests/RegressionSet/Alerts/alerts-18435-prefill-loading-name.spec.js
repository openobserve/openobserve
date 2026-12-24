const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const fx = require('../../utils/alert-form-fixtures.js');

const PANEL_TITLE = 'Unnamed Panel';

test.describe('Alert form opened from a panel while its prefill loads (#18435)', () => {
  test.describe.configure({ mode: 'serial' });
  let pm;
  let hold;
  let dashboard;
  let stream;
  let dest;
  let tmpl;
  const savedAlerts = [];

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    // Names come first so afterEach deletes exactly these even if a later setup step fails.
    stream = fx.afsStream('prefill');
    dest = stream + '_dest';
    tmpl = stream + '_tmpl';
    // The form loads its destinations once on mount, so the destination must exist before it opens.
    await pm.apiCleanup.createAlertTemplate(tmpl);
    await pm.apiCleanup.createAlertDestination(dest, tmpl);
    await pm.apiCleanup.createLogStreamWithRow(stream);
    dashboard = await pm.apiCleanup.createDashboardWithPanel(`e2e_18435_${Date.now()}`, PANEL_TITLE, stream);
    await pm.dashboardPanelActions.openDashboardById(dashboard.dashboardId, { folderId: dashboard.folderId });
  });

  test.afterEach(async ({ page }, testInfo) => {
    hold?.release();
    await hold?.stop();
    hold = undefined;
    const leaked = await fx.deleteAlerts(page, savedAlerts.splice(0));
    if (dashboard) {
      await pm.apiCleanup.deleteDashboard(dashboard.dashboardId, dashboard.folderId).catch((e) =>
        testLogger.warn(`Dashboard cleanup failed: ${e.message}`));
      dashboard = undefined;
    }
    if (dest) await pm.apiCleanup.deleteAlertDestination(dest);
    if (tmpl) await pm.apiCleanup.deleteAlertTemplate(tmpl);
    await fx.deleteStream(page, stream);
    expect(leaked, 'every alert a test saved is deleted').toEqual([]);
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  async function openPrefillHeld() {
    hold = await pm.alertFormSections.holdStreamLoads();
    await pm.dashboardPanelActions.openCreateAlertFromPanel(PANEL_TITLE);
    await pm.page.waitForURL(/alerts\/add.*prefill=panel/, { timeout: 30000 });
    await hold.whenHeld();
  }

  test('a name typed while the prefill loads is kept and saved', {
    tag: ['@bug-18435', '@P2', '@regression', '@alertsRegression', '@alertsRegressionPrefill'],
  }, async () => {
    const afs = pm.alertFormSections;
    const typed = fx.afsName('typed_while_loading');
    await openPrefillHeld();

    await afs.commitHeaderName(typed);
    const loaded = pm.page.waitForResponse((r) => /\/streams\/[^/]+\/schema/.test(r.url()), { timeout: 30000 });
    hold.release();
    await loaded;

    // The destination picker is locked until the prefill lands, so picking it also waits the load out.
    await afs.pickDestination(dest);
    await afs.expectHeaderName(typed);
    const saved = await afs.saveAndReadBack();
    savedAlerts.push({ id: saved.id });
    expect(saved.alert.name, 'the saved alert keeps the typed name, not the prefill name').toBe(typed);
    expect(saved.alert.stream_name).toBe(stream);
  });

  test('the form body and Save stay locked until the prefill has loaded', {
    tag: ['@bug-18435', '@P2', '@regression', '@alertsRegression', '@alertsRegressionPrefill'],
  }, async () => {
    const afs = pm.alertFormSections;
    await openPrefillHeld();

    await afs.expectPrefillLocked();

    hold.release();
    await afs.expectPrefillUnlocked();
  });
});
