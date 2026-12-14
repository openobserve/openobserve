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

  const ENT_CHILDREN = Object.entries(NAV_ROUTES).filter(([, r]) => r.ent && r.group);

  for (const [key, route] of ENT_CHILDREN) {
    test(`${route.group} enterprise child ${key} lands on its page`, { tag: [...TAGS, '@P2'] }, async () => {
      test.setTimeout(180000);
      await rail.gotoWithRetry('/');
      const present = await rail.flyoutChildren(route.group);
      test.skip(!present.includes(route.child), `${key} row not on this build`);
      await rail.openFlyoutAndClick(route.group, route.child);
      await landed(route, `${route.group}/${key}`);
      await rail.expectChildActive(route.group, route.child);
    });
  }

  for (const [group, atLeast] of [['reliability', 1], ['data', 1], ['infra', 1], ['experience', 1]]) {
    test(`${group} flyout lists its enterprise children`, { tag: [...TAGS, '@P2'] }, async () => {
      test.setTimeout(180000);
      await rail.gotoWithRetry('/');
      const present = await rail.flyoutChildren(group);
      const rows = ENT_CHILDREN.filter(([, r]) => r.group === group && present.includes(r.child));
      expect(rows.length, `${group} enterprise children present in the flyout`).toBeGreaterThanOrEqual(atLeast);
    });
  }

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

  for (const key of ['profiles', 'ai', 'autoobserve']) {
    test(`Enterprise rail tile ${key} lands on its page`, { tag: [...TAGS, '@P2'] }, async () => {
      test.setTimeout(180000);
      const route = NAV_ROUTES[key];
      await rail.gotoWithRetry('/');
      const links = (await rail.railTiles()).map((t) => t.dataTest.replace(/^menu-link-/, '').replace(/-item$/, ''));
      test.skip(!links.includes(route.tile), `${key} tile not on this build`);
      await rail.clickTile(route.tile);
      await landed(route, `tile ${route.tile}`);
    });
  }
});
