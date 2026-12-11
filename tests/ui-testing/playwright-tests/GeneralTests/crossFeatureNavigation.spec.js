// Cross-feature navigation: every way of moving between features lands on the right page, lights the right rail tile and keeps the org.

const { test, expect } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const { collectConsoleErrors } = require('../utils/console-errors.js');
const { NavRailPage, NAV_ROUTES, TILE_LANDING } = require('../../pages/generalPages/navRailPage.js');

const TAGS = ['@crossFeatureNav', '@navigation', '@all'];
const CORE_TILES = ['/', '/logs', '/metrics', '/traces', '/alerts', '/dashboards', '/streams', '/settings'];
const GROUPS = ['reliability', 'data', 'dashboards', 'infra', 'experience', 'settings'];
const tileLink = (dataTest) => dataTest.replace(/^menu-link-/, '').replace(/-item$/, '');

test.describe('Cross-feature navigation', () => {
  let rail;
  let errors;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    rail = new NavRailPage(page);
    errors = collectConsoleErrors(page);
  });

  async function landed(route, label, opts) {
    await rail.expectLanded(route, opts);
    errors.expectNone(label || route.path);
  }

  // Infra's tile lands on Databases or Hosts depending on the DBM gate.
  function routeForTile(link) {
    const key = TILE_LANDING[link];
    if (link === '/infra/databases') {
      return rail.pathOf().startsWith('/infra/databases') ? NAV_ROUTES.dbmDatabases : NAV_ROUTES.infraHosts;
    }
    return key ? NAV_ROUTES[key] : null;
  }

  async function walkTiles(order) {
    const links = (await rail.railTiles()).map((t) => tileLink(t.dataTest));
    for (const core of CORE_TILES) expect(links, `core tile ${core} present`).toContain(core);
    const ordered = order === 'reverse' ? [...links].reverse() : links;
    let visited = 0;
    for (const link of ordered) {
      await test.step(`rail tile ${link}`, async () => {
        await rail.clickTile(link);
        const route = link === '/infra/databases' ? await resolveInfra() : routeForTile(link);
        expect(route, `rail tile ${link} has a TILE_LANDING entry`).toBeTruthy();
        await landed(route, `tile ${link}`, { tile: link });
        visited++;
      });
    }
    expect(visited).toBeGreaterThanOrEqual(CORE_TILES.length);
  }

  async function resolveInfra() {
    await expect.poll(() => rail.pathOf()).toMatch(/^\/infra\//);
    return routeForTile('/infra/databases');
  }

  test('Home cards open the matching feature page', { tag: [...TAGS, '@P0'] }, async () => {
    test.setTimeout(240000);
    const cases = [
      { tab: 'overview', card: 'logs', route: 'logs' },
      { tab: 'overview', card: 'metrics', route: 'metrics' },
      { tab: 'overview', card: 'traces', route: 'traces' },
      { tab: 'overview', card: 'streams', route: 'logstreams', emptyRoute: 'ingestion' },
      { tab: 'overview', card: 'alerts', route: 'alertList', emptyRoute: 'addAlert' },
      { tab: 'overview', card: 'dataHealth', route: 'pipelines' },
      { tab: 'usage', card: 'usageDashboards', route: 'dashboards' },
      { tab: 'usage', card: 'usageFunctions', route: 'functionList' },
    ];
    for (const c of cases) {
      await test.step(`Home ${c.tab} card ${c.card} -> ${c.route}`, async () => {
        await rail.gotoWithRetry('/');
        await rail.openHomeTab(c.tab);
        const empty = await rail.clickHomeCard(c.card);
        await landed(NAV_ROUTES[empty ? c.emptyRoute : c.route], c.card);
      });
    }
  });

  test('Rail tile walk forward lands on every tile page', { tag: [...TAGS, '@P0'] }, async () => {
    test.setTimeout(300000);
    await rail.gotoWithRetry('/');
    await walkTiles('forward');
  });

  test('Rail tile walk in reverse lands on every tile page', { tag: [...TAGS, '@P0'] }, async () => {
    test.setTimeout(300000);
    await rail.gotoWithRetry('/');
    await walkTiles('reverse');
  });

  test('Streams Explore opens Logs with the stream carried over', { tag: [...TAGS, '@P0'] }, async ({ page }) => {
    await rail.gotoWithRetry('/streams');
    await rail.exploreStreamFromList('e2e_automate');
    await landed(NAV_ROUTES.logs, 'explore');
    await expect.poll(() => new URL(page.url()).searchParams.get('stream')).toContain('e2e_automate');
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
    test(`Flyout walk: every ${group} child lands on its page`, { tag: [...TAGS, '@P1'] }, async () => {
      test.setTimeout(300000);
      await rail.gotoWithRetry('/');
      const children = await rail.flyoutChildren(group);
      expect(children.length, `${group} flyout has rows`).toBeGreaterThan(0);
      let visited = 0;
      for (const child of children) {
        const route = NAV_ROUTES[child] || Object.values(NAV_ROUTES).find((r) => r.group === group && r.child === child);
        if (!route || route.ent) {
          testLogger.info('Flyout child left to the table or the ENT spec', { group, child });
          continue;
        }
        await test.step(`${group} -> ${child}`, async () => {
          await rail.openFlyoutAndClick(group, child);
          await landed(route, `${group}/${child}`);
          await rail.expectChildActive(group, child);
          visited++;
        });
      }
      expect(visited, `${group} children visited`).toBeGreaterThan(0);
    });
  }

  test('Flyout child to a flyout child in another group', { tag: [...TAGS, '@P1'] }, async () => {
    test.setTimeout(240000);
    const hops = [
      ['reliability', 'alertList', 'data', 'pipelines'],
      ['data', 'functionList', 'dashboards', 'reports'],
      ['dashboards', 'reports', 'settings', 'iam'],
    ];
    await rail.gotoWithRetry('/');
    for (const [g1, c1, g2, c2] of hops) {
      await test.step(`${g1}/${c1} -> ${g2}/${c2}`, async () => {
        await rail.openFlyoutAndClick(g1, c1);
        await landed(NAV_ROUTES[c1], `${g1}/${c1}`);
        await rail.openFlyoutAndClick(g2, c2);
        await landed(NAV_ROUTES[c2], `${g2}/${c2}`);
      });
    }
  });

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
    await expect.poll(() => new URL(page.url()).searchParams.get('stream')).toContain('e2e_automate');
  });

  test('Org switch keeps the current page', { tag: [...TAGS, '@P1'] }, async ({ page }) => {
    await rail.gotoWithRetry('/dashboards');
    test.skip(!(await rail.otherOrgId()), 'the user has no second organization');
    await landed(NAV_ROUTES.dashboards, 'before switch');
    await rail.switchToOtherOrg();
    await expect.poll(() => new URL(page.url()).searchParams.get('org_identifier')).not.toBe(process.env.ORGNAME || 'default');
    const newOrg = new URL(page.url()).searchParams.get('org_identifier');
    await landed(NAV_ROUTES.dashboards, 'page kept after switch', { org: newOrg });
    await rail.clickTile('/logs');
    await landed(NAV_ROUTES.logs, 'hop after switch', { org: newOrg });
  });

  test('A locked rail tile does not navigate', { tag: [...TAGS, '@P2'] }, async () => {
    await rail.gotoWithRetry('/');
    const locked = rail.lockedTiles();
    test.skip((await locked.count()) === 0, 'no locked rail tile on this edition');
    await rail.expectLockedMarkup(locked.first());
    await rail.expectInert(locked.first());
    errors.expectNone('locked tile');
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
