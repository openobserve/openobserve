const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const {
  newRun,
  ingestPrefixCountFixtures,
  waitForPrefixCountFixtures,
  deletePrefixCountFixtures,
} = require('../../utils/metrics-prefix-count-fixtures.js');

test.describe('Metrics Explorer prefix counts testcases', () => {
  test.describe.configure({ mode: 'serial' });

  const run = newRun();

  test.beforeAll(async () => {
    await ingestPrefixCountFixtures(run);
    const ready = await waitForPrefixCountFixtures(run);
    expect(ready, 'fixture streams should be listed and queryable').toBe(true);
  });

  test.afterAll(async () => {
    await deletePrefixCountFixtures(run);
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test('a prefix past the first page reads its whole count, and a stale prefix settles to 0 once ticked', {
    tag: ['@bug-17163', '@P3', '@regression', '@metrics', '@metricsRegression'],
  }, async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);
    const explorer = pm.metricsExplorerPage;

    // Searching the run's tag leaves only its 14 metrics: the live ones fill page one with data, so nothing reaches zz.
    await explorer.gotoExplorer({ period: '15m', search: run.TAG });
    await explorer.expectExplorerVisible();
    await explorer.expectWithDataOn();

    // Two of the live prefix's metrics sit past page one, yet its count is whole: it comes from one lookup of the metrics with data, never a floor.
    await explorer.expectPrefixCount(run.LIVE_PREFIX, String(run.live.length));

    // Fresh streams have no stats yet, so the lookup still lists the stale ones; the chip is a settled number, never a floor or a placeholder.
    await expect(explorer.prefixCount(run.STALE_PREFIX)).toHaveText(/^\d+$/, { timeout: 60000 });

    await explorer.tickPrefix(run.STALE_PREFIX);

    await explorer.expectPrefixCount(run.STALE_PREFIX, '0');
    await explorer.expectNoMatchSaysNoData();
  });
});
