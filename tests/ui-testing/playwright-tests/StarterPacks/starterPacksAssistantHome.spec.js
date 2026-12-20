// Starter Packs from Home's AI tab: a pack card opens setup, and a real setup ends that card's offer.
// Enterprise only: the catalog route answers 403 on OSS.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const sp = require('../utils/starter-packs-api.js');
const testLogger = require('../utils/test-logger.js');

test.describe('Starter Packs · AI Home', { tag: ['@enterprise', '@starterPacks'] }, () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(5 * 60_000);

  const tracker = sp.makeTracker();
  let org;

  test.beforeAll(async ({ request }) => {
    await sp.expectCatalogAvailable(test, request);
    org = await sp.createOrg(request, `sp_e2e_ah_${sp.runTag()}`);
    await sp.ingestMetricsTracked(request, tracker, org, sp.hostRows());
    await sp.waitForStreams(request, org, 'metrics', ['system_cpu_time', 'system_memory_usage']);
    testLogger.info('AI Home org ready', { org });
  });

  test.afterAll(async ({ request }) => {
    if (!org) return;
    await sp.trackPackObjects(request, tracker, org);
    await tracker.cleanup(request);
  });

  test('The Hosts card opens Review in the header popup, and once set up Home no longer offers it', { tag: ['@P0'] }, async ({ page, request }) => {
    const packs = new PageManager(page).starterPacksPage;
    sp.skipOrFail(test, !(await packs.gotoAiHome(org)), sp.AI_TAB_ABSENT);
    sp.skipOrFail(test, !(await sp.waitForStreamStats(request, org, 'metrics', ['system_cpu_time'])), sp.NO_STREAM_STATS);
    await packs.gotoAiHome(org);
    testLogger.info('Opening the Hosts card from AI Home');
    const card = packs.aiPackCard('hosts');
    await expect(card).toBeVisible({ timeout: 60_000 });
    await card.click();
    await expect(packs.popup).toBeVisible({ timeout: 20_000 });
    await expect(packs.submitBtn).toBeEnabled({ timeout: 90_000 });

    expect(await packs.setUpExpectReady()).toBe('ready');
    const record = await sp.waitForRecordTracked(request, tracker, org, 'hosts');
    expect((await sp.itemStatuses(request, org, record)).filter((s) => s.status !== 200)).toEqual([]);

    testLogger.info('Hosts set up; checking Home no longer offers it');
    await packs.closePopup();
    await expect(packs.aiHome).toBeVisible();
    await expect(packs.aiPackAny('hosts')).toHaveCount(0, { timeout: 30_000 });
  });
});
