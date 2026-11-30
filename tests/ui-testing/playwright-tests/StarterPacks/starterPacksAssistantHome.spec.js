// Starter Packs from Home's AI tab: a pack card opens setup, and a real setup ends that card's offer.
// Enterprise only: the catalog route answers 403 on OSS.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const sp = require('../utils/starter-packs-api.js');

test.describe('Starter Packs · AI Home', { tag: ['@enterprise', '@starterPacks'] }, () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(8 * 60_000);

  const tracker = sp.makeTracker();
  let org;

  test.beforeAll(async ({ request }) => {
    const probe = await sp.call(request, 'GET', `/api/${process.env.ORGNAME}/starter_packs/catalog`);
    sp.skipOrFail(test, probe.status !== 200, 'Starter Packs catalog unavailable (OSS build)');
    org = tracker.org(await sp.createOrg(request, `sp_e2e_ah_${sp.runTag()}`));
    const hosts = sp.hostRows();
    await sp.ingestMetrics(request, org, hosts);
    for (const name of new Set(hosts.map((r) => r.__name__))) tracker.streams(org, { name, type: 'metrics' });
    await sp.waitForStreams(request, org, 'metrics', ['system_cpu_time', 'system_memory_usage']);
  });

  test.afterAll(async ({ request }) => {
    if (!org) return;
    await sp.trackPackObjects(request, tracker, org);
    await tracker.cleanup(request);
  });

  test('The Hosts card opens Review in the header popup, and once set up Home no longer offers it', async ({ page, request }) => {
    const packs = new PageManager(page).starterPacksPage;
    sp.skipOrFail(test, !(await packs.gotoAiHome(org)), sp.AI_TAB_ABSENT);
    sp.skipOrFail(test, !(await sp.waitForStreamStats(request, org, 'metrics', ['system_cpu_time'])), sp.NO_STREAM_STATS);
    await packs.gotoAiHome(org);
    const card = packs.aiPackCard('hosts');
    await expect(card).toBeVisible({ timeout: 60_000 });
    await card.click();
    await expect(packs.popup).toBeVisible({ timeout: 20_000 });
    await expect(packs.submitBtn).toBeEnabled({ timeout: 90_000 });

    expect(await packs.setUpExpectReady(test.info())).toBe('ready');
    const record = await sp.waitForRecord(request, org, 'hosts');
    tracker.fromRecord(org, record);
    expect((await sp.itemStatuses(request, org, record)).filter((s) => s.status !== 200)).toEqual([]);

    await packs.closePopup();
    await expect(packs.aiHome).toBeVisible();
    await expect(card).toHaveCount(0, { timeout: 30_000 });
  });
});
