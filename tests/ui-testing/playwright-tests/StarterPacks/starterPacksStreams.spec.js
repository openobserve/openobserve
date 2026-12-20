// Starter Packs: setup adapts to the streams an org really has.
// Enterprise only: the catalog route answers 403 on OSS.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const sp = require('../utils/starter-packs-api.js');
const testLogger = require('../utils/test-logger.js');

test.describe('Starter Packs · streams', { tag: ['@enterprise', '@starterPacks'] }, () => {
  // The hosts-only org is reused, and each test disposes its pack before the next starts.
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(5 * 60_000);

  const tracker = sp.makeTracker();
  let colonOrg;
  let hostsOrg;

  test.beforeAll(async ({ request }) => {
    await sp.expectCatalogAvailable(test, request);
    const tag = sp.runTag();

    colonOrg = await sp.createOrg(request, `sp_e2e_stc_${tag}`);
    await sp.ingestMetricsTracked(request, tracker, colonOrg, sp.k8sRows());
    for (const stream of ['prod:events', 'stage_events']) {
      await sp.ingestLogs(request, colonOrg, stream, sp.k8sEvents(stream));
      tracker.streams(colonOrg, { name: stream, type: 'logs' });
    }
    await sp.waitForStreams(request, colonOrg, 'logs', ['prod:events', 'stage_events']);
    await sp.waitForStreams(request, colonOrg, 'metrics', ['kube_pod_status_phase']);

    hostsOrg = await sp.createOrg(request, `sp_e2e_sth_${tag}`);
    await sp.ingestMetricsTracked(request, tracker, hostsOrg, sp.hostRows({ withMemory: false }));
    await sp.waitForStreams(request, hostsOrg, 'metrics', ['system_cpu_time', 'system_filesystem_usage']);
    testLogger.info('Streams orgs ready', { colonOrg, hostsOrg });
  });

  test.afterAll(async ({ request }) => {
    for (const org of [colonOrg, hostsOrg].filter(Boolean)) await sp.trackPackObjects(request, tracker, org);
    await tracker.cleanup(request);
  });

  test('"Use all" onto a logs stream named with ":" saves an alert copy on that stream', { tag: ['@P1'] }, async ({ page, request }) => {
    const pm = new PageManager(page);
    const packs = pm.starterPacksPage;
    await packs.openReview(colonOrg, 'kubernetes');
    await packs.chooseAdapted(/event/i);
    testLogger.info('Choosing "Use all" for the events question');
    await packs.useAllBtn.click();
    await expect(packs.submitBtn).toBeEnabled({ timeout: 60_000 });
    expect(await packs.setUpExpectReady()).toBe('ready');

    const record = await sp.waitForRecordTracked(request, tracker, colonOrg, 'kubernetes');
    const streams = [];
    for (const it of record.items.filter((i) => i.kind === 'alert' && i.id)) {
      const { status, body } = await sp.getAlert(request, colonOrg, it.id);
      expect(status).toBe(200);
      streams.push(body?.stream_name);
    }
    expect(streams).toEqual(expect.arrayContaining(['prod:events', 'stage_events']));
    await sp.disposePackTracked(request, tracker, colonOrg, 'kubernetes');
  });

  test('Hosts with no memory streams still installs a dashboard with CPU, disk and network panels', { tag: ['@P1'] }, async ({ page, request }) => {
    const pm = new PageManager(page);
    await pm.starterPacksPage.openReview(hostsOrg, 'hosts');
    expect(await pm.starterPacksPage.setUpExpectReady()).toBe('ready');

    const record = await sp.waitForRecordTracked(request, tracker, hostsOrg, 'hosts');
    const dash = record.items.find((i) => i.kind === 'dashboard');
    expect(dash?.status).toBe('created');
    testLogger.info('Hosts set up without memory streams; reading its dashboard', { dashboard: dash.id });
    const { status, body } = await sp.getDashboard(request, hostsOrg, dash.id, dash.folderId);
    expect(status).toBe(200);
    const doc = body[`v${body.version}`] ?? body;
    const titles = (doc.tabs ?? []).flatMap((t) => t.panels ?? []).map((p) => String(p.title));
    for (const want of [/cpu/i, /disk/i, /network/i]) expect(titles.some((t) => want.test(t)), `${want} panel in ${titles}`).toBe(true);
    await sp.disposePackTracked(request, tracker, hostsOrg, 'hosts');
  });

  test('A failed folder create shows the error and Retry, and Retry completes', { tag: ['@P1'] }, async ({ page, request }) => {
    const pm = new PageManager(page);
    const packs = pm.starterPacksPage;
    const unblock = await packs.failFolderCreate();
    await packs.openReview(hostsOrg, 'hosts');
    expect(await packs.setUp()).toBe('failed');
    await expect(packs.viewRowsFailed.first()).toBeVisible();

    testLogger.info('Folder create failed as injected; unblocking and retrying');
    unblock();
    expect(await packs.retry()).toBe('ready');
    tracker.fromRecord(hostsOrg, (await sp.packRecords(request, hostsOrg, 'hosts'))[0]);
    const record = await sp.waitForRecord(request, hostsOrg, 'hosts');
    const folder = record.items.find((i) => i.kind === 'folder' && i.itemId === 'alerts');
    expect((await sp.getAlertFolder(request, hostsOrg, folder.id)).status).toBe(200);
    await sp.disposePackTracked(request, tracker, hostsOrg, 'hosts');
  });

  test('No empty alerts folder is created when every pack alert already exists', { tag: ['@P1'] }, async ({ page, request }) => {
    const libIds = await sp.packAlertIds(request, hostsOrg, 'hosts');
    const created = await sp.precreatePackAlerts(request, tracker, hostsOrg, 'hosts', libIds);
    expect(created, 'pre-created library alerts').toEqual(Object.fromEntries(libIds.map((id) => [id, 200])));
    const foldersBefore = await sp.listAlertFolderIds(request, hostsOrg);
    testLogger.info('Pack alerts pre-created; setting up Hosts', { alerts: libIds.length });

    const pm = new PageManager(page);
    await pm.starterPacksPage.openReview(hostsOrg, 'hosts');
    expect(await pm.starterPacksPage.setUpExpectReady()).toBe('ready');
    const record = await sp.waitForRecordTracked(request, tracker, hostsOrg, 'hosts');
    const alerts = record.items.filter((i) => i.kind === 'alert');
    expect(alerts.length, 'pack alerts in the record').toBeGreaterThan(0);
    expect(alerts.filter((i) => i.status !== 'existing'), 'pack alerts not matched to the pre-created ones').toEqual([]);
    const foldersAfter = await sp.listAlertFolderIds(request, hostsOrg);
    expect(foldersAfter.filter((id) => !foldersBefore.includes(id))).toEqual([]);
  });
});
