// Starter Packs: setup creates real objects on the server, and the pack's page links to them.
// Enterprise only: the catalog route answers 403 on OSS.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const sp = require('../utils/starter-packs-api.js');
const testLogger = require('../utils/test-logger.js');

test.describe('Starter Packs · setup', { tag: ['@enterprise', '@starterPacks'] }, () => {
  // One org whose data grows test by test: default-only, then one k8s series, then full data.
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(5 * 60_000);

  const tracker = sp.makeTracker();
  let org;

  test.beforeAll(async ({ request }) => {
    await sp.expectCatalogAvailable(test, request);
    org = await sp.createOrg(request, `sp_e2e_su_${sp.runTag()}`);
    await sp.ingestLogs(request, org, 'default', sp.plainLogs());
    tracker.streams(org, { name: 'default', type: 'logs' });
    await sp.waitForStreams(request, org, 'logs', ['default']);
    testLogger.info('Setup org ready', { org });
  });

  test.afterAll(async ({ request }) => {
    if (!org) return;
    await sp.trackPackObjects(request, tracker, org);
    await tracker.cleanup(request);
  });

  test('Kubernetes is offered only once a k8s stream exists', { tag: ['@P0'] }, async ({ browser, request }) => {
    const before = await sp.packSession(browser);
    try {
      await before.packs.gotoHome(org);
      await before.packs.openPopup();
      await expect(before.packs.listEmpty).toBeVisible({ timeout: 60_000 });
      await expect(before.packs.row('kubernetes')).toHaveCount(0);
    } finally {
      await before.context.close();
    }

    testLogger.info('No Kubernetes offer before a k8s stream; ingesting one');
    await sp.ingestMetricsTracked(request, tracker, org, [sp.metric('k8s_pod_cpu_usage', 'gauge', { k8s_cluster: 'c1', k8s_pod_name: 'x' }, 1, Date.now() * 1000)]);
    await sp.waitForStreams(request, org, 'metrics', ['k8s_pod_cpu_usage']);

    // A fresh context, so the five-minute saved check from above is not reused.
    const after = await sp.packSession(browser);
    try {
      await after.packs.gotoHome(org);
      await after.packs.openPopup();
      await expect(after.packs.row('kubernetes')).toBeVisible({ timeout: 60_000 });
    } finally {
      await after.context.close();
    }
  });

  test('Hosts: setup creates the folder, dashboard and alerts, and the pack page opens each one', { tag: ['@P0'] }, async ({ page, request }) => {
    await sp.ingestMetricsTracked(request, tracker, org, sp.hostRows());
    await sp.ingestK8sTracked(request, tracker, org);
    await sp.waitForStreams(request, org, 'metrics', ['system_cpu_time']);

    const pm = new PageManager(page);
    const packs = pm.starterPacksPage;
    expect(await packs.setUpPack(org, 'hosts')).toBe('ready');
    await expect(packs.undoOrRemove).toHaveCount(0);
    const record = await sp.waitForRecordTracked(request, tracker, org, 'hosts');
    const live = await sp.itemStatuses(request, org, record);
    expect(live.map((s) => s.kind)).toEqual(expect.arrayContaining(['folder', 'dashboard', 'alert']));
    expect(live.filter((s) => s.status !== 200)).toEqual([]);

    const dash = record.items.find((i) => i.kind === 'dashboard' && i.status === 'created');
    const createdAlerts = record.items.filter((i) => i.kind === 'alert' && i.status === 'created');
    const alertIds = createdAlerts.map((i) => i.id);
    const alertNames = await sp.libraryAlertTitles(request, createdAlerts.map((i) => i.copyOf ?? i.itemId));

    testLogger.info('Hosts set up; checking View Pack links', { dashboard: dash.id, alerts: alertIds.length });
    await packs.openPack(org, 'hosts');
    await expect(packs.viewDashboardOpen).toBeVisible({ timeout: 60_000 });
    await expect(packs.viewGroupAlert).toBeVisible();
    await expect(packs.viewAlertRows.first()).toBeVisible();
    const shownNames = await packs.viewAlertNames();
    expect(shownNames.length, 'View Pack alert row names').toBeGreaterThan(0);
    expect(shownNames.length).toBe(await packs.viewAlertRows.count());
    for (const name of shownNames) expect(alertNames, `View Pack row ${name}`).toContain(name);
    await expect(packs.undoOrRemove).toHaveCount(0);
    await packs.viewDashboardOpen.click();
    await packs.expectDashboardViewUrl(dash.id);
    const { body } = await sp.getDashboard(request, org, dash.id, dash.folderId);
    const title = (body[`v${body.version}`] ?? body).title;
    await packs.expectDashboardTitle(title);

    await packs.openPack(org, 'hosts');
    await packs.viewAlertRows.first().click();
    const openedAlert = await packs.openedAlertId();
    expect(alertIds).toContain(openedAlert);
  });

  test('Kubernetes: setup creates folders, dashboard, alerts and the saved view, and the pack page opens', { tag: ['@P0'] }, async ({ page, request }) => {
    await sp.ingestK8sTracked(request, tracker, org);
    const pm = new PageManager(page);
    const packs = pm.starterPacksPage;
    expect(await packs.setUpPack(org, 'kubernetes')).toBe('ready');
    await expect(packs.undoOrRemove).toHaveCount(0);
    const record = await sp.waitForRecordTracked(request, tracker, org, 'kubernetes');
    const live = await sp.itemStatuses(request, org, record);
    expect(live.map((s) => s.kind)).toEqual(expect.arrayContaining(['folder', 'dashboard', 'alert', 'savedView']));
    expect(live.filter((s) => s.status !== 200)).toEqual([]);

    await expect(packs.readyTitle).toBeVisible();

    testLogger.info('Kubernetes set up; opening its pack page');
    await packs.openPack(org, 'kubernetes');
    await expect(packs.viewOrdinaryNote).toBeVisible({ timeout: 60_000 });
    await expect(packs.undoOrRemove).toHaveCount(0);
    const dash = record.items.find((i) => i.kind === 'dashboard' && i.status === 'created');
    await packs.openDashboardBtn.click();
    await packs.expectDashboardViewUrl(dash.id);
  });
});
