const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

const LANGUAGE_COOKIE = 'vue3-typescript-admin-languageKey';
// French has the widest With data / All labels of the shipped locales.
const LOCALE = 'fr';
// Tablet up to wide laptop, with no side panel.
const VIEWPORTS = Array.from({ length: 85 }, (_, i) => 768 + i * 8);
// Row content widths a docked side panel leaves at desktop width (lg only); the 18rem-24rem gates sit in here.
const PANEL_ROWS = Array.from({ length: 21 }, (_, i) => 240 + i * 8);
const ROW_PADDING = 24;

function rowGeometry() {
  const row = document.querySelector('[data-test="metrics-explorer-search-row"]');
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.left, r: r.right, y: r.top, b: r.bottom };
  };
  const at = (name) => box(row.querySelector(`[data-test="metrics-explorer-${name}"]`));
  const controls = {
    search: at('search'),
    count: at('count'),
    usage: at('usage-filter'),
    // A narrow page renders the sort group as its dropdown button.
    sort: box(row.querySelector('[data-test="metrics-explorer-sort"], [data-test="metrics-explorer-sort-dropdown-btn"]')),
    view: at('view'),
    views: at('views-btn'),
  };
  const field = box(row.querySelector('[data-test="metrics-explorer-search"] > div'));
  const scope = at('data-scope');
  const input = row.querySelector('[data-test="metrics-explorer-search-field"]');
  const style = getComputedStyle(input);
  const rowBox = box(row);
  const meet = (a, b) => a.x < b.r - 0.5 && b.x < a.r - 0.5 && a.y < b.b - 0.5 && b.y < a.b - 0.5;
  const names = Object.keys(controls);
  const overlaps = names.flatMap((a, i) => names.slice(i + 1).filter((b) => meet(controls[a], controls[b])).map((b) => `${a}/${b}`));
  return {
    scopeInsideField: scope.x >= field.x - 0.5 && scope.r <= field.r + 0.5,
    textWidth: input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
    overlaps,
    rowOverflow: row.scrollWidth - row.clientWidth,
    pastRowEnd: names.filter((n) => controls[n].r > rowBox.r + 0.5 || controls[n].x < rowBox.x - 0.5),
  };
}

// The toggle's sliding indicator re-measures from a ResizeObserver, so wait for the next frame.
const settle = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));

async function expectRowFits(page, label) {
  await settle(page);
  const g = await page.evaluate(rowGeometry);
  expect(g.scopeInsideField, `${label}: the With data / All toggle stays inside the search field`).toBe(true);
  expect(g.textWidth, `${label}: the typed query keeps a visible text box`).toBeGreaterThanOrEqual(24);
  expect(g.overlaps, `${label}: no two controls of the row overlap`).toEqual([]);
  expect(g.rowOverflow, `${label}: the row does not overflow its column`).toBeLessThanOrEqual(1);
  expect(g.pastRowEnd, `${label}: every control ends inside the row`).toEqual([]);
}

// o2-enterprise#3955: a narrow column must leave the search room for its scope toggle, or the toggle covers the count and chips.
test.describe('Metrics Explorer search row in a narrow column (o2-enterprise#3955)', () => {
  test('keeps the scope toggle inside the search and every control apart at every width', {
    tag: ['@bug-ent3955', '@P2', '@regression', '@metrics', '@metricsRegression'],
  }, async ({ page, context }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    const host = new URL(process.env.ZO_BASE_URL).hostname;
    await context.addCookies([{ name: LANGUAGE_COOKIE, value: LOCALE, domain: host, path: '/' }]);
    await navigateToBase(page);
    const pm = new PageManager(page);
    // A typed query shows the clear button, which shares the field with the toggle.
    await pm.metricsExplorerPage.gotoExplorer({ search: 'e2e_ent3955' });
    await pm.metricsExplorerPage.expectExplorerVisible();
    await expect(page.locator('[data-test="metrics-explorer-search-field"]')).toHaveValue('e2e_ent3955');

    for (const width of VIEWPORTS) {
      await page.setViewportSize({ width, height: 900 });
      await expectRowFits(page, `${width}px viewport`);
    }

    // CI cannot dock the AI side panel, so narrow the explorer column the way the panel does.
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const rowContent of PANEL_ROWS) {
      await page.evaluate((w) => {
        document.querySelector('[data-test="metrics-explorer-search-row"]').parentElement.style.maxWidth = `${w}px`;
      }, rowContent + ROW_PADDING);
      await expectRowFits(page, `${rowContent}px row at 1440px`);
    }
  });
});
