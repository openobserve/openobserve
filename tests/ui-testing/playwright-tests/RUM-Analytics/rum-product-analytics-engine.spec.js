// Runs the builders' SQL on the real engine over a seeded history and asserts the numbers the UI renders (AC-56).

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { encodeDef } = require('../../pages/rumPages/rumProductAnalyticsPage.js');
const { seedRumAnalytics, runAppId, DAY_MS, HOUR_MS } = require('../utils/rum-analytics-ingestion.js');

const NOW = Date.now();
let facts = null;

test.describe('RUM Product Analytics on the real engine', () => {
  test.describe.configure({ mode: 'default' });
  test.use({ timezoneId: 'UTC' });

  test.beforeAll(async ({ browser }) => {
    const page = await browser.newPage();
    facts = await seedRumAnalytics(page, { appId: runAppId('pa-engine'), nowMs: NOW });
    await page.close();
    testLogger.info('Engine seed ready', { appId: facts.appId, sessions: facts.sessions });
  });

  test.beforeEach(async ({}, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
  });

  test('Pages list renders the page-key template of every vector (AC-4)', {
    tag: ['@rum', '@rumAnalytics', '@P0'],
  }, async ({ page }) => {
    const pa = new PageManager(page).rumProductAnalyticsPage;
    // Only the key-vector sessions fall in this window, so all keys fit on one page of the list.
    const from = (NOW - 3 * DAY_MS - 3 * HOUR_MS - 60000) * 1000;
    const to = (NOW - 3 * DAY_MS - HOUR_MS) * 1000;
    await pa.goto('overview', { app: facts.appId, from, to });
    const keys = await pa.rankedKeys('pages');
    for (const v of facts.pageKeys) expect(keys, `page key for ${v.key}`).toContain(v.key);
    const body = await pa.overview.innerText();
    for (const secret of ['eyJhbGci', 'ana%40example.com', '12345', 'abc%2Bdef', '6c3984ca0a']) {
      expect(body, `raw URL fragment ${secret} never renders`).not.toContain(secret);
    }
  });

  test('Clicks list renders templated click keys and never the raw name (AC-43)', {
    tag: ['@rum', '@rumAnalytics', '@P0'],
  }, async ({ page }) => {
    const pa = new PageManager(page).rumProductAnalyticsPage;
    const from = (NOW - 3 * DAY_MS - 3 * HOUR_MS - 60000) * 1000;
    const to = (NOW - 3 * DAY_MS - HOUR_MS) * 1000;
    await pa.goto('overview', { app: facts.appId, from, to });
    const keys = await pa.rankedKeys('clicks');
    for (const v of facts.clickKeys) expect(keys, `click key for ${v.name}`).toContain(v.key);
    const body = await pa.overview.innerText();
    for (const secret of ['ana@example.com', '12345678', '3fa85f64']) {
      expect(body, `raw click fragment ${secret} never renders`).not.toContain(secret);
    }
  });

  test('Funnel counts match the seed, including B,A,B and B-then-A (AC-12)', {
    tag: ['@rum', '@rumAnalytics', '@P0'],
  }, async ({ page }) => {
    const pa = new PageManager(page).rumProductAnalyticsPage;
    const { a, b, c } = facts.funnel;
    const funnel = encodeDef({ s: [['p', a], ['c', b], ['p', c]], u: 'sessions', w: 'session' });
    // s1..s6 start one and two days back; a 7d preset over the shared Cloud _rumdata outlasts the 30 s load wait.
    const from = (NOW - 2 * DAY_MS - 4 * HOUR_MS) * 1000;
    const to = (NOW - DAY_MS + 2 * HOUR_MS) * 1000;
    await pa.goto('funnels', { app: facts.appId, from, to, funnel });
    await pa.expectFunnelCounts(facts.funnel.counts);
    await expect(pa.funnelOrderLabel).toHaveAttribute('aria-label', 'In order (other events allowed between)');

    // B then A: s4 (B,A,B) and s5 (B,A) both reach A after B; s1 and s2 do not.
    const reversed = encodeDef({ s: [['c', b], ['p', a]], u: 'sessions', w: 'session' });
    await pa.goto('funnels', { app: facts.appId, from, to, funnel: reversed });
    await pa.expectFunnelCounts([4, 2]);
  });

  test('Weekly retention grid cells match the seeded users, On and On or after (AC-31)', {
    tag: ['@rum', '@rumAnalytics', '@P0'],
  }, async ({ page }) => {
    const pa = new PageManager(page).rumProductAnalyticsPage;
    await pa.pinRumDataStart(facts.retentionFromMs * 1000);
    await pa.goto('retention', {
      app: facts.appId,
      from: facts.retentionFromMs * 1000,
      to: NOW * 1000,
      per: 'week',
    });
    await expect(pa.retentionGrid).toBeVisible({ timeout: 45000 });
    await expect(pa.retentionCell(0, 0)).toBeVisible({ timeout: 45000 });
    // Week 0 cohort r1 and r2: r1 returns in weeks 1 and 2, r2 only in week 2.
    expect(await pa.retentionPct(0, 0)).toBe(100);
    expect(await pa.retentionPct(0, 1)).toBe(50);
    expect(await pa.retentionPct(0, 2)).toBe(100);
    // Week 1 cohort r3 never returns.
    expect(await pa.retentionPct(1, 0)).toBe(100);
    expect(await pa.retentionPct(1, 1)).toBe(0);

    // The mode only re-reads the loaded result, so switching it must not issue a search.
    await pa.waitForNetworkQuiet();
    const searches = [];
    const onSearch = (r) => {
      if (/\/_search(\?|$)/.test(r.url())) searches.push(r.url());
    };
    page.on('request', onSearch);
    try {
      await pa.retentionModeAfter.click();
      await expect.poll(() => pa.retentionPct(0, 1), { timeout: 20000 }).toBe(100);
      expect(await pa.retentionPct(0, 2)).toBe(100);
      expect(await pa.retentionPct(1, 1)).toBe(0);
      expect(new URL(page.url()).searchParams.get('rmode')).toBe('after');
      await pa.waitForNetworkQuiet();
    } finally {
      page.off('request', onSearch);
    }
    expect(searches, 'On or after issues no new _search').toEqual([]);
  });
});
