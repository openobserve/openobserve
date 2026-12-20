// Enterprise-only cross-feature navigation: ENT flyout children, the ENT rail tiles and the auto-investigate redirect.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const { collectConsoleErrors } = require('../utils/console-errors.js');
const { NavRailPage, NAV_ROUTES, tileLink } = require('../../pages/generalPages/navRailPage.js');
const { isCloudEnvironment } = require('../../pages/cloudPages/cloud-env.js');

const TAGS = ['@crossFeatureNavEnt', '@navigation', '@enterprise', '@all'];
// The shard sets no on-call, AutoResolve, synthetics or ZO_EXPERIMENTAL flag.
const FLAG_GATED = ['onCallResponses', 'onCallTeams', 'onCallRouting', 'onCallMine', 'autoresolve', 'synthetics', 'autoobserve'];
// Cloud runs with workflows off, and the nav gates Fleet and the Incident Map on isEnterprise, not isCloud.
if (isCloudEnvironment()) FLAG_GATED.push('workflows', 'fleet', 'incidentMap');

test.describe('Cross-feature navigation (enterprise)', () => {
  let rail;
  let errors;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    rail = new NavRailPage(page);
    errors = collectConsoleErrors(page);
    expect(await rail.isEnterprise(), 'this spec needs an enterprise build').toBe(true);
  });

  const ENT_CHILDREN = Object.entries(NAV_ROUTES).filter(([key, r]) => r.ent && r.group && !FLAG_GATED.includes(key));

  // Auto-investigate redirects to Home, so its own test below covers the landing.
  for (const [key, route] of ENT_CHILDREN.filter(([key]) => key !== 'autoInvestigate')) {
    test(`${route.group} enterprise child ${key} lands on its page`, { tag: [...TAGS, '@P2'] }, async () => {
      test.setTimeout(180000);
      await rail.gotoWithRetry('/');
      expect(await rail.flyoutChildren(route.group), `${key} row in the ${route.group} flyout`).toContain(route.child);
      await rail.openFlyoutAndClick(route.group, route.child);
      await rail.landed(route, errors, `${route.group}/${key}`);
      await rail.expectChildActive(route.group, route.child);
    });
  }

  for (const group of ['reliability', 'data', 'infra', 'experience']) {
    test(`${group} flyout lists its enterprise children`, { tag: [...TAGS, '@P2'] }, async () => {
      const expected = ENT_CHILDREN.filter(([, r]) => r.group === group).map(([, r]) => r.child);
      test.skip(isCloudEnvironment() && expected.length === 0, `every ${group} enterprise child is off on cloud`);
      test.setTimeout(180000);
      await rail.gotoWithRetry('/');
      const present = await rail.flyoutChildren(group);
      expect(expected.length, `${group} has enterprise children to check`).toBeGreaterThan(0);
      for (const child of expected) expect(present, `${group} flyout lists ${child}`).toContain(child);
    });
  }

  test('Auto-investigate redirects to the Home AI tab', { tag: [...TAGS, '@P2'] }, async ({ page }) => {
    await rail.gotoWithRetry('/');
    expect(await rail.flyoutChildren('reliability'), 'auto-investigate row in the reliability flyout').toContain('autoInvestigate');
    await rail.openFlyoutAndClick('reliability', 'autoInvestigate');
    await expect.poll(() => rail.pathOf()).toBe('/');
    await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBe('ai');
    await expect(rail.indicator(NAV_ROUTES.home)).toBeVisible({ timeout: 30000 });
    await rail.expectOrg();
    errors.expectNone('auto-investigate');
  });

  for (const key of ['profiles', 'ai']) {
    test(`Enterprise rail tile ${key} lands on its page`, { tag: [...TAGS, '@P2'] }, async () => {
      test.setTimeout(180000);
      const route = NAV_ROUTES[key];
      await rail.gotoWithRetry('/');
      const links = (await rail.railTiles()).map((t) => tileLink(t.dataTest));
      expect(links, `${key} tile on the rail`).toContain(route.tile);
      await rail.clickTile(route.tile);
      await rail.landed(route, errors, `tile ${route.tile}`);
    });
  }
});
