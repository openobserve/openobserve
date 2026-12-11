// Enterprise-only cross-feature navigation: ENT flyout children, the ENT rail tiles and the auto-investigate redirect.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const { collectConsoleErrors } = require('../utils/console-errors.js');
const { NavRailPage, NAV_ROUTES } = require('../../pages/generalPages/navRailPage.js');

const TAGS = ['@crossFeatureNavEnt', '@navigation', '@enterprise', '@all'];

test.describe('Cross-feature navigation (enterprise)', () => {
  let rail;
  let errors;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    rail = new NavRailPage(page);
    errors = collectConsoleErrors(page);
    test.skip(!(await rail.isEnterprise()), 'enterprise build only');
  });

  async function landed(route, label, opts) {
    await rail.expectLanded(route, opts);
    errors.expectNone(label || route.path);
  }

  async function walkEntChildren(group, { atLeast }) {
    await rail.gotoWithRetry('/');
    const present = await rail.flyoutChildren(group);
    const rows = Object.entries(NAV_ROUTES).filter(([, r]) => r.ent && r.group === group && present.includes(r.child));
    expect(rows.length, `${group} enterprise children present in the flyout`).toBeGreaterThanOrEqual(atLeast);
    for (const [key, route] of rows) {
      await test.step(`${group} -> ${key}`, async () => {
        await rail.openFlyoutAndClick(group, route.child);
        await landed(route, `${group}/${key}`);
        await rail.expectChildActive(group, route.child);
      });
    }
  }

  test('Reliability enterprise children land on their pages', { tag: [...TAGS, '@P2'] }, async () => {
    test.setTimeout(300000);
    await walkEntChildren('reliability', { atLeast: 6 });
  });

  test('Auto-investigate redirects to the Home AI tab', { tag: [...TAGS, '@P2'] }, async ({ page }) => {
    await rail.gotoWithRetry('/');
    const present = await rail.flyoutChildren('reliability');
    test.skip(!present.includes('autoInvestigate'), 'auto-investigate row not on this build');
    await rail.openFlyoutAndClick('reliability', 'autoInvestigate');
    await expect.poll(() => rail.pathOf()).toBe('/');
    await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBe('ai');
    await expect(rail.indicator(NAV_ROUTES.home)).toBeVisible({ timeout: 30000 });
    await rail.expectOrg();
    errors.expectNone('auto-investigate');
  });

  test('Data enterprise children land on their pages', { tag: [...TAGS, '@P2'] }, async () => {
    test.setTimeout(240000);
    await walkEntChildren('data', { atLeast: 2 });
  });

  test('Infra AI Factory lands on its page', { tag: [...TAGS, '@P2'] }, async () => {
    test.setTimeout(240000);
    await walkEntChildren('infra', { atLeast: 1 });
  });

  test('Experience enterprise children land on their pages', { tag: [...TAGS, '@P2'] }, async () => {
    test.setTimeout(240000);
    await walkEntChildren('experience', { atLeast: 2 });
  });

  test('Enterprise rail tiles land on their pages', { tag: [...TAGS, '@P2'] }, async () => {
    test.setTimeout(240000);
    await rail.gotoWithRetry('/');
    const links = (await rail.railTiles()).map((t) => t.dataTest.replace(/^menu-link-/, '').replace(/-item$/, ''));
    const tiles = [NAV_ROUTES.profiles, NAV_ROUTES.ai, NAV_ROUTES.autoobserve].filter((r) => links.includes(r.tile));
    expect(tiles.length, 'enterprise top-level tiles present').toBeGreaterThan(0);
    for (const route of tiles) {
      await test.step(`tile ${route.tile}`, async () => {
        await rail.clickTile(route.tile);
        await landed(route, `tile ${route.tile}`);
      });
    }
  });
});
