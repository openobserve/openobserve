// Starter Packs: concurrent setups make one record and one copy of each object, and View Pack trusts the server over the record.
// Enterprise only: the catalog route answers 403 on OSS.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const sp = require('../utils/starter-packs-api.js');
const testLogger = require('../utils/test-logger.js');

test.describe('Starter Packs · install records', { tag: ['@enterprise', '@starterPacks'] }, () => {
  // One org; each test leaves no pack record behind for the next.
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(5 * 60_000);

  const tracker = sp.makeTracker();
  const tag = sp.runTag();
  let org;

  test.beforeAll(async ({ request }) => {
    await sp.expectCatalogAvailable(test, request);
    org = await sp.createOrg(request, `sp_e2e_us_${tag}`);
    await sp.ingestMetricsTracked(request, tracker, org, sp.hostRows());
    await sp.waitForStreams(request, org, 'metrics', ['system_cpu_time']);
    testLogger.info('Record-safety org ready', { org });
  });

  test.afterAll(async ({ request }) => {
    if (!org) return;
    await sp.trackPackObjects(request, tracker, org);
    await tracker.cleanup(request);
  });

  test('The same user in two tabs: the second is told and starts no run, and nothing is made twice', { tag: ['@P1'] }, async ({ context, page, request }) => {
    const dashBefore = (await sp.listDashboards(request, org)).filter((d) => d.title === 'Host Metrics').length;
    const tabA = new PageManager(page).starterPacksPage;
    const pageB = await context.newPage();
    const tabB = new PageManager(pageB).starterPacksPage;
    await tabA.openReview(org, 'hosts');
    await tabB.openReview(org, 'hosts');

    const tabBWrites = tabB.recordWrites();
    const hold = await tabA.holdFirstAlertCreate();
    await tabA.submitBtn.click();
    await hold.reached;
    testLogger.info('Tab A run held; tab B presses Set up');
    await tabB.submitBtn.click();
    await expect(tabB.drawerSummary, 'tab B is told a run is going').toHaveText(tabB.busyYouText(), { timeout: 30_000 });
    await expect(tabB.runningBtn).toHaveCount(0);
    hold.release();
    expect(await tabA.waitForOutcome()).toBe('ready');
    expect(tabB.objectCreates(tabBWrites)).toEqual([]);

    const records = await sp.packRecords(request, org, 'hosts');
    records.forEach((r) => tracker.fromRecord(org, r));
    expect(records).toHaveLength(1);
    const made = (await sp.listDashboards(request, org)).filter((d) => d.title === 'Host Metrics');
    made.forEach((d) => tracker.dashboards(org, { id: d.id, folder: 'default' }));
    expect(made.length - dashBefore).toBe(1);
    const tagged = (await sp.listAlerts(request, org)).filter((a) => (a.tags ?? []).includes('pack:hosts'));
    expect(tagged).toHaveLength(records[0].items.filter((i) => i.kind === 'alert' && i.id).length);
    await pageB.close();
    await sp.disposePack(request, org, 'hosts');
  });

  test('View Pack does not list a dashboard that was deleted by hand', { tag: ['@P1'] }, async ({ page, request }) => {
    const pm = new PageManager(page);
    const packs = pm.starterPacksPage;
    expect(await packs.setUpPack(org, 'hosts')).toBe('ready');
    const record = await sp.waitForRecordTracked(request, tracker, org, 'hosts');
    const dash = record.items.find((i) => i.kind === 'dashboard');
    testLogger.info('Deleting the pack dashboard by hand', { dashboard: dash.id });
    expect((await sp.deleteDashboard(request, org, dash.id, dash.folderId)).status).toBe(200);
    expect((await sp.getDashboard(request, org, dash.id, dash.folderId)).status).toBe(404);

    await packs.openPack(org, 'hosts');
    await expect(packs.viewGroupTitle.first()).toBeVisible({ timeout: 60_000 });
    await expect(packs.viewGroupAlert).toBeVisible();
    await expect(packs.viewAlertRows.first()).toBeVisible();
    await expect(packs.viewDashboardGroup).toHaveCount(0);
    await expect(packs.drawer).not.toContainText('Host Metrics');
    await sp.disposePack(request, org, 'hosts');
  });

  test('A refresh mid-setup leaves the pack stopped with Finish in that tab, and Finish completes it (o2-enterprise#3944)', { tag: ['@P2', '@bug-3944'] }, async ({ page, request }) => {
    const packs = new PageManager(page).starterPacksPage;
    const leavePrompts = [];
    page.on('dialog', async (dialog) => {
      leavePrompts.push(dialog.type());
      await dialog.accept();
    });
    await packs.openReview(org, 'hosts');
    const hold = await packs.holdFirstAlertCreate();
    await packs.submitBtn.click();
    await hold.reached;

    // The held create never reaches the server, so the reload strands the run as `installing`.
    await page.reload();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    hold.release();
    expect(leavePrompts, 'a running setup asks before the page unloads').toContain('beforeunload');
    const stranded = await sp.packRecords(request, org, 'hosts');
    stranded.forEach((r) => tracker.fromRecord(org, r));
    expect(stranded.map((r) => r.status)).toEqual(['installing']);

    await packs.openPack(org, 'hosts');
    await expect(packs.finishBtn, 'the reloaded tab owns its stopped run').toBeVisible({ timeout: 30_000 });
    await expect(packs.drawerSummary, 'the tab is told its own run stopped, not that it runs elsewhere').toHaveText(packs.interruptedText());
    expect(await packs.retry()).toBe('ready');
    await sp.waitForRecordTracked(request, tracker, org, 'hosts');
    await sp.disposePack(request, org, 'hosts');
  });
});
