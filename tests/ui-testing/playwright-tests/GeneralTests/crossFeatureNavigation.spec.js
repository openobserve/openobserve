// Cross-feature navigation: every way of moving between features lands on the right page, lights the right rail tile and keeps the org.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const { collectConsoleErrors } = require('../utils/console-errors.js');
const { NavRailPage, NAV_ROUTES, seedOverviewResource, removeOverviewResource } = require('../../pages/generalPages/navRailPage.js');

const TAGS = ['@crossFeatureNav', '@navigation', '@all'];
const WALK_PARTS = 3;
const GROUPS = ['reliability', 'data', 'dashboards', 'infra', 'experience', 'settings'];
const FLYOUT_PARTS = { reliability: 2, data: 2 };
const partsOf = (group) => FLYOUT_PARTS[group] || 1;

test.describe('Cross-feature navigation', () => {
  let rail;
  let errors;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    rail = new NavRailPage(page);
    errors = collectConsoleErrors(page);
  });

  const landed = (route, label, opts) => rail.landed(route, errors, label, opts);

  const HOME_CASES = [
    { tab: 'overview', card: 'logs', route: 'logs' },
    { tab: 'overview', card: 'metrics', route: 'metrics' },
    { tab: 'overview', card: 'traces', route: 'traces' },
    { tab: 'overview', card: 'streams', route: 'logstreams', emptyRoute: 'ingestion' },
    { tab: 'overview', card: 'alerts', route: 'alertList', emptyRoute: 'addAlert' },
    { tab: 'overview', card: 'dataHealth', route: 'pipelines' },
    { tab: 'usage', card: 'usageDashboards', route: 'dashboards' },
    { tab: 'usage', card: 'usageFunctions', route: 'functionList' },
  ];
  test.describe('Home cards', () => {
    let seeded;

    test.beforeAll(async ({ request }) => {
      seeded = await seedOverviewResource(request);
    });

    test.afterAll(async ({ request }) => {
      if (seeded) await removeOverviewResource(request, seeded);
    });

    for (const c of HOME_CASES) {
      test(`Home ${c.tab} card ${c.card} opens ${c.route}`, { tag: [...TAGS, '@P0'] }, async () => {
        test.setTimeout(180000);
        await rail.gotoWithRetry('/');
        await rail.openHomeTab(c.tab);
        if (c.tab === 'overview') await rail.expectOverviewCards();
        const empty = await rail.clickHomeCard(c.card);
        await landed(NAV_ROUTES[empty ? c.emptyRoute : c.route], c.card);
      });
    }
  });

  for (const order of ['forward', 'reverse']) {
    for (let part = 0; part < WALK_PARTS; part++) {
      test(`Rail tile walk ${order} part ${part + 1} of ${WALK_PARTS} lands on every tile page`, { tag: [...TAGS, '@P0'] }, async () => {
        test.setTimeout(180000);
        await rail.gotoWithRetry('/');
        await rail.walkTiles(order, part, WALK_PARTS, errors);
      });
    }
  }

  test('Streams Explore opens Logs with the stream carried over', { tag: [...TAGS, '@P0'] }, async ({ page }) => {
    await rail.gotoWithRetry('/streams');
    await rail.exploreStreamFromList('e2e_automate');
    await landed(NAV_ROUTES.logs, 'explore');
    await expect.poll(() => new URL(page.url()).searchParams.get('stream')).toBe('e2e_automate');
  });

  test('Functions to Dashboards and Alerts to Dashboards via the rail', { tag: [...TAGS, '@P0'] }, async ({ page }) => {
    await rail.gotoWithRetry('/pipeline/functions');
    await landed(NAV_ROUTES.functionList, 'functions start');
    await rail.clickTile('/dashboards');
    await landed(NAV_ROUTES.dashboards, 'functions -> dashboards');

    await rail.gotoWithRetry('/alerts');
    await landed(NAV_ROUTES.alertList, 'alerts start');
    await rail.clickTile('/dashboards');
    await landed(NAV_ROUTES.dashboards, 'alerts -> dashboards');
    const params = new URL(page.url()).searchParams;
    for (const stale of ['query', 'tab', 'search']) expect(params.has(stale), `no stale ${stale} param`).toBe(false);
  });

  test('Back and Forward over three rail hops restore each page', { tag: [...TAGS, '@P0'] }, async () => {
    await rail.gotoWithRetry('/logs');
    await rail.clickTile('/metrics');
    await landed(NAV_ROUTES.metrics, 'hop to metrics');
    await rail.clickTile('/dashboards');
    await landed(NAV_ROUTES.dashboards, 'hop to dashboards');
    await rail.back();
    await landed(NAV_ROUTES.metrics, 'back to metrics');
    await rail.back();
    await landed(NAV_ROUTES.logs, 'back to logs');
    await rail.forward();
    await landed(NAV_ROUTES.metrics, 'forward to metrics');
    await rail.forward();
    await landed(NAV_ROUTES.dashboards, 'forward to dashboards');
  });

  test('Back and Forward across a flyout hop keep the owning tile lit', { tag: [...TAGS, '@P0'] }, async () => {
    await rail.gotoWithRetry('/pipeline/functions');
    await landed(NAV_ROUTES.functionList, 'start');
    await rail.openFlyoutAndClick('reliability', 'alertList');
    await landed(NAV_ROUTES.alertList, 'flyout to alerts');
    await rail.back();
    await landed(NAV_ROUTES.functionList, 'back to functions');
    await rail.forward();
    await landed(NAV_ROUTES.alertList, 'forward to alerts');
  });

  for (const group of GROUPS) {
    const parts = partsOf(group);
    for (let part = 0; part < parts; part++) {
      test(`Flyout walk: every ${group} child lands on its page, part ${part + 1} of ${parts}`, { tag: [...TAGS, '@P1'] }, async () => {
        test.setTimeout(180000);
        await rail.gotoWithRetry('/');
        await rail.walkFlyout(group, part, parts, errors);
      });
    }
  }

  const FLYOUT_HOPS = [
    ['reliability', 'alertList', 'data', 'pipelines'],
    ['data', 'functionList', 'dashboards', 'reports'],
    ['dashboards', 'reports', 'settings', 'iam'],
  ];
  for (const [g1, c1, g2, c2] of FLYOUT_HOPS) {
    test(`Flyout child to a flyout child in another group: ${g1}/${c1} to ${g2}/${c2}`, { tag: [...TAGS, '@P1'] }, async () => {
      test.setTimeout(180000);
      await rail.gotoWithRetry('/');
      await rail.openFlyoutAndClick(g1, c1);
      await landed(NAV_ROUTES[c1], `${g1}/${c1}`);
      await rail.openFlyoutAndClick(g2, c2);
      await landed(NAV_ROUTES[c2], `${g2}/${c2}`);
    });
  }

  test('Traces flyout tabs set the tab param and Back returns to the previous tab', { tag: [...TAGS, '@P1'] }, async ({ page }) => {
    test.setTimeout(240000);
    await rail.gotoWithRetry('/');
    const tabs = (await rail.flyoutChildren('traces')).map((c) => c.replace(/^traces-/, ''));
    expect(tabs).toEqual(expect.arrayContaining(['spans', 'traces', 'services-catalog']));
    for (const tab of tabs) {
      await test.step(`traces tab ${tab}`, async () => {
        await rail.openFlyoutAndClick('traces', `traces-${tab}`);
        await landed(NAV_ROUTES.traces, `traces/${tab}`);
        await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBe(tab);
        await rail.expectChildActive('traces', `traces-${tab}`);
      });
    }
    await rail.back();
    await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBe(tabs[tabs.length - 2]);
    errors.expectNone('traces back');
  });

  test('Back from a rail hop restores the Logs query param', { tag: [...TAGS, '@P1'] }, async ({ page }) => {
    await rail.gotoWithRetry('/logs?stream_type=logs&stream=e2e_automate');
    await landed(NAV_ROUTES.logs, 'logs with stream');
    await rail.clickTile('/metrics');
    await landed(NAV_ROUTES.metrics, 'hop to metrics');
    await rail.back();
    await landed(NAV_ROUTES.logs, 'back to logs');
    await expect.poll(() => new URL(page.url()).searchParams.get('stream')).toBe('e2e_automate');
  });

  test('Mobile drawer hop opens the page, closes the drawer and keeps the org', { tag: [...TAGS, '@P2'] }, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await rail.gotoWithRetry('/');
    await rail.openDrawer();
    await rail.clickDrawerTile('/logs');
    await expect.poll(() => rail.pathOf()).toBe('/logs');
    await expect(rail.indicator(NAV_ROUTES.logs)).toBeVisible({ timeout: 30000 });
    await expect(rail.drawerNav).toBeHidden();
    await rail.expectOrg();
    await rail.openDrawer();
    await rail.clickDrawerGroupChild('dashboards', 'reports');
    await expect.poll(() => rail.pathOf()).toBe('/reports');
    await expect(rail.indicator(NAV_ROUTES.reports)).toBeVisible({ timeout: 30000 });
    await expect(rail.drawerNav).toBeHidden();
    await rail.expectOrg();
    errors.expectNone('drawer');
  });
});
