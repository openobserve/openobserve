// tracesTriageLoop.spec.js — select spans on a RED chart, compare them in Drill down, filter, repeat.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const {
  TracesPage,
  decodedSqlOf,
  isTableSearch,
  bandSql,
} = require('../../pages/tracesPages/tracesPage.js');

const USER_FILTER = "duration >= '1ms'";

// The default brush spans 35-75% of a 15m range (~10-4 min ago); spans stamped now sit right of it.
const BRUSH_WINDOW_AGE_MS = 6 * 60 * 1000;

// Shapes only Drill down sends: per-field value counts, its histogram strip, and a selection/baseline split.
const DRILL_DOWN_SHAPES = [
  /COALESCE\(CAST\(.+ AS VARCHAR\), '.*'\) AS value\b/i,
  /\bhistogram\("[^"]+"\) AS t, /i,
  /'(selection|baseline)' AS series\b/i,
];
const isDrillDownQuery = (q) =>
  !isTableSearch(q) && /\bFROM "default"/.test(q.sql) && DRILL_DOWN_SHAPES.some((shape) => shape.test(q.sql));

// Charts re-render after a search, and a drag landing mid-render is dropped; wait until no search has gone out for a while.
async function waitForQuietSearches(page, list) {
  await page.waitForLoadState('networkidle');
  let seen = -1;
  await expect
    .poll(() => {
      const quiet = list.length === seen;
      seen = list.length;
      return quiet;
    }, { intervals: [1000], timeout: 30000 })
    .toBe(true);
}

test.describe('Traces triage loop', () => {
  let pm;
  let queries;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(120000);
    await TracesPage.seedTraces(browser);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    queries = [];
    page.on('request', (r) => {
      const q = decodedSqlOf(r);
      if (q) queries.push(q);
    });
    await navigateToBase(page);
    pm = new PageManager(page);
    await page.waitForLoadState('networkidle');
    await pm.tracesPage.navigateToTraces();
    await pm.tracesPage.isStreamSelectVisible();
    await pm.tracesPage.selectTraceStream('default');
    await waitForQuietSearches(page, queries);
    await pm.tracesPage.switchToSpansMode();
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  async function searchWith(filter, range = '15m') {
    await pm.tracesPage.setTimeRange(range);
    expect(await pm.tracesPage.typeTraceQuery(filter), 'Filter must land in the editor').toBeTruthy();
    await pm.tracesPage.runTraceSearch();
    await pm.tracesPage.waitForTraceSearchResults();
    expect(await pm.tracesPage.ensureMetricsDashboardVisible(), 'RED charts must be visible').toBeTruthy();
    expect((await pm.tracesPage.waitForMetricsPanels()).includes('Duration'), 'Heatmap must render').toBeTruthy();
    await waitForQuietSearches(pm.tracesPage.page, queries);
  }

  for (const live of [true, false]) {
    test(`P1: box → Drill down → filter, then box again (live mode ${live ? 'on' : 'off'})`, {
      tag: ['@tracesTriageLoop', '@traces', '@functional', '@P1', '@all'],
    }, async ({ page }) => {
      test.setTimeout(240000);
      const liveSet = await pm.tracesPage.setLiveMode(live);
      test.skip(live && !liveSet, 'auto_query_enabled is off here, so live mode cannot be turned on');
      await searchWith(USER_FILTER);
      const preBox = queries.filter(isTableSearch).at(-1);

      // Step 2: box the slow rows across the whole range, where the just-seeded spans are; the box only opens its popover.
      const beforeBox = queries.length;
      expect(
        await pm.tracesPage.boxDurationBand({ startRatio: 0.2, endRatio: 0.97, yStartRatio: 0.15, yEndRatio: 0.45 }),
        'Heatmap must accept the box drag and open its popover',
      ).toBeTruthy();
      expect((await pm.tracesPage.getQueryEditorContent()).trim(), 'The box alone writes nothing').toBe(USER_FILTER);
      expect(queries.slice(beforeBox).filter(isTableSearch), 'A box alone must not search').toHaveLength(0);

      // Filter to selection writes the band; manual mode keeps it staged until Run.
      await pm.tracesPage.filterToHeatmapSelection();
      const editor = (await pm.tracesPage.getQueryEditorContent()).trim();
      expect(editor.startsWith(`(${USER_FILTER}) and `), `Editor keeps the user filter: ${editor}`).toBeTruthy();
      const band = bandSql(editor.slice(`(${USER_FILTER}) and `.length));
      expect(band, `The box must write a duration bound: ${editor}`).not.toBe('');
      if (!live) {
        expect(queries.slice(beforeBox).filter(isTableSearch), 'Manual mode must not search on Filter to selection').toHaveLength(0);
      }

      // Step 3: Drill down runs on the pending selection, without Run, over the range before the box.
      const beforeOpen = queries.length;
      const opened = await pm.tracesPage.openComparison();
      expect([pm.tracesPage.comparisonPage, pm.tracesPage.comparisonSideEmpty]).toContain(opened);
      await expect(page.locator(pm.tracesPage.drillDownSelectedChip), 'The box is the selection').toBeVisible();
      const analysed = queries.slice(beforeOpen).filter(isDrillDownQuery);
      testLogger.info('Drill down requests', { sql: analysed.map((q) => q.sql.slice(0, 200)) });
      expect(analysed.length, 'Drill down searches the stream itself').toBeGreaterThan(0);
      for (const q of analysed) {
        expect(Math.abs(q.start - preBox.start), 'Drill down measures the range the box came from').toBeLessThan(10000000);
      }
      test.skip(opened !== pm.tracesPage.comparisonPage, 'Every span fell inside the box, so there is no baseline');

      // Step 4: panels render, most different first.
      const cards = await pm.tracesPage.getComparisonCards();
      expect(cards.length).toBeGreaterThan(0);

      // Step 5: the window just before the box is the other baseline.
      await pm.tracesPage.pickDrillDownBaseline('before');
      const beforeState = await pm.tracesPage.waitForComparisonState();
      expect([pm.tracesPage.comparisonPage, pm.tracesPage.comparisonSideEmpty]).toContain(beforeState);
      await expect(page).toHaveURL(/drilldown_baseline=before/);
      await pm.tracesPage.pickDrillDownBaseline('rest');
      expect(await pm.tracesPage.waitForComparisonState()).toBe(pm.tracesPage.comparisonPage);

      // Step 6: include the top value and restore the range; live mode searches, manual mode waits for Run.
      const beforeApply = queries.length;
      const top = (await pm.tracesPage.getComparisonCards())[0];
      await pm.tracesPage.includeFirstComparisonValue(top.name);
      await expect.poll(() => pm.tracesPage.getQueryEditorContent(), { timeout: 15000 }).toContain(top.name);
      const applied = (await pm.tracesPage.getQueryEditorContent()).trim();
      expect(applied.startsWith(`(${USER_FILTER}) and `), `Editor after apply: ${applied}`).toBeTruthy();
      expect(applied).toContain(top.name);
      if (!live) {
        expect(queries.slice(beforeApply).filter(isTableSearch), 'Manual mode stages the value until Run').toHaveLength(0);
        await pm.tracesPage.runTraceSearch();
        await pm.tracesPage.waitForTraceSearchResults();
      }
      // Drill down stays open and re-analyses what the new search ran.
      await expect(page.locator(pm.tracesPage.drillDownPage)).toBeVisible();
      const tableAfter = queries.slice(beforeApply).filter(isTableSearch);
      expect(tableAfter.length, 'Applying a value must search').toBeGreaterThan(0);
      const restored = tableAfter.at(-1);
      // A relative range is re-anchored to "now" by each search, so allow a few seconds of drift.
      expect(Math.abs(restored.start - preBox.start)).toBeLessThan(10000000);
      expect(Math.abs(restored.end - preBox.end)).toBeLessThan(10000000);
      await pm.tracesPage.closeComparison();

      // Step 7: the heatmap is back and accepts another box, which Filter to selection applies.
      expect((await pm.tracesPage.waitForMetricsPanels()).includes('Duration')).toBeTruthy();
      await waitForQuietSearches(page, queries);
      expect(await pm.tracesPage.zoomDurationBand()).toBeTruthy();
      expect((await pm.tracesPage.getQueryEditorContent()).trim()).toMatch(/duration (>=|<) '\d+(us|ms|s)'$/);
      if (live) await pm.tracesPage.setLiveMode(false);
    });
  }

  test('P2: Drill down from the box popover compares the drawn box without applying it', {
    tag: ['@tracesTriageLoop', '@traces', '@functional', '@P2', '@all'],
  }, async ({ page }) => {
    test.setTimeout(300000);
    await searchWith('', '24h');
    expect(
      await pm.tracesPage.boxDurationBand({ startRatio: 0.85, endRatio: 0.97, yStartRatio: 0.15, yEndRatio: 0.85 }),
    ).toBeTruthy();
    const state = await pm.tracesPage.drillDownHeatmapSelection();
    testLogger.info('Box drill down state', { state });
    expect([pm.tracesPage.comparisonPage, pm.tracesPage.comparisonSideEmpty]).toContain(state);
    await expect(page.locator(pm.tracesPage.drillDownSelectedChip)).toBeVisible();
    expect((await pm.tracesPage.getQueryEditorContent()).trim(), 'The box is not applied').toBe('');
    await expect(page).toHaveURL(/drilldown_dur=/);
  });

  for (const panel of ['Errors', 'Rate']) {
    test(`P1: a ${panel} brush compares its window with the rest of the range`, {
      tag: ['@tracesTriageLoop', '@traces', '@functional', '@P1', '@all'],
    }, async ({ page, browser }) => {
      test.setTimeout(240000);
      await TracesPage.seedTraces(browser, BRUSH_WINDOW_AGE_MS);
      await searchWith('');
      const preBox = queries.filter(isTableSearch).at(-1);
      // The brush itself opens Drill down, so its queries start before the drag ends.
      const beforeOpen = queries.length;
      expect(await pm.tracesPage.zoomOnMetricsPanel(panel)).toBeTruthy();
      await expect(page.locator(pm.tracesPage.drillDownPage)).toBeVisible();
      const state = await pm.tracesPage.openComparison();
      expect([pm.tracesPage.comparisonPage, pm.tracesPage.comparisonSideEmpty]).toContain(state);
      await expect(page.locator(pm.tracesPage.drillDownSelectedChip)).toBeVisible();
      await expect(page.locator(pm.tracesPage.drillDownBaselineChip)).toBeVisible();
      const analysed = queries.slice(beforeOpen).filter(isDrillDownQuery);
      expect(analysed.length, 'The brush must start a Drill down analysis').toBeGreaterThan(0);
      // A brush value is already the picker's wall clock: a second zone shift would move it hours outside the range.
      for (const q of analysed) {
        expect(q.start).toBeGreaterThanOrEqual(preBox.start - 10000000);
        expect(q.end).toBeLessThanOrEqual(preBox.end + 10000000);
      }
    });
  }

  test('P2: Drill down without a selection shows the spans and offers the presets', {
    tag: ['@tracesTriageLoop', '@traces', '@functional', '@P2', '@all'],
  }, async ({ page }) => {
    await searchWith('');
    expect(await pm.tracesPage.openComparison()).toBe(pm.tracesPage.comparisonPage);
    await expect(page.locator(pm.tracesPage.drillDownSelectedChip)).toBeHidden();
    await page.locator(pm.tracesPage.drillDownPresetButton).click();
    await expect(page.locator(pm.tracesPage.drillDownPresetOption('errors'))).toBeVisible();
    await page.locator(pm.tracesPage.drillDownPresetOption('recent')).click();
    await expect(page.locator(pm.tracesPage.drillDownSelectedChip)).toBeVisible();
    await expect(page).toHaveURL(/drilldown_preset=recent/);
  });
});

test.describe('Traces triage loop across time zones', () => {
  test.use({ timezoneId: 'UTC' });

  test('P2: an Errors brush under an Asia/Kolkata app zone keeps the brushed window', {
    tag: ['@tracesTriageLoop', '@traces', '@functional', '@P2', '@all'],
  }, async ({ page, browser }) => {
    test.setTimeout(240000);
    await TracesPage.seedTraces(browser, BRUSH_WINDOW_AGE_MS);
    const queries = [];
    page.on('request', (r) => {
      const q = decodedSqlOf(r);
      if (q) queries.push(q);
    });
    await page.addInitScript(() => localStorage.setItem('timezone', 'Asia/Kolkata'));
    await navigateToBase(page);
    const pm = new PageManager(page);
    await pm.tracesPage.navigateToTraces();
    await pm.tracesPage.isStreamSelectVisible();
    await pm.tracesPage.selectTraceStream('default');
    await pm.tracesPage.switchToSpansMode();
    await pm.tracesPage.setTimeRange('15m');
    await pm.tracesPage.runTraceSearch();
    await pm.tracesPage.waitForTraceSearchResults();
    await pm.tracesPage.waitForMetricsPanels();
    await waitForQuietSearches(page, queries);
    const preBox = queries.filter(isTableSearch).at(-1);
    const beforeOpen = queries.length;
    expect(await pm.tracesPage.zoomOnMetricsPanel('Errors')).toBeTruthy();
    await expect(page.locator(pm.tracesPage.drillDownPage)).toBeVisible();
    const state = await pm.tracesPage.openComparison();
    expect([pm.tracesPage.comparisonPage, pm.tracesPage.comparisonSideEmpty]).toContain(state);
    const analysed = queries.slice(beforeOpen).filter(isDrillDownQuery);
    expect(analysed.length, 'The brush must start a Drill down analysis').toBeGreaterThan(0);
    for (const q of analysed) {
      expect(q.start).toBeGreaterThanOrEqual(preBox.start - 10000000);
      expect(q.end).toBeLessThanOrEqual(preBox.end + 10000000);
    }
  });
});
