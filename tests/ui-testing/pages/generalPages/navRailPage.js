// Page object for the left rail, its hover flyouts and the mobile drawer nav.

import { expect, test } from '@playwright/test';
const testLogger = require('../../playwright-tests/utils/test-logger.js');
const { getAuthHeaders } = require('../../playwright-tests/utils/cloud-auth.js');

// Minimum-jerk profile: the bell-shaped velocity of a real aimed hand movement.
const ease = (t) => 10 * t ** 3 - 15 * t ** 4 + 6 * t ** 5;
// The rail mask fades the last 3rem of an overflowing edge (railReveal.ts RAIL_FADE_REM).
const RAIL_FADE_REM = 3;
// Below ONavGroup OPEN_DELAY (120 ms): a longer gap between two moves reads to the app as a rest.
const STALL_MS = 80;
const SCAN_ATTEMPTS = 3;
const ACTIVE_TILE = '[data-test^="menu-link-"][aria-current="page"]';
const CORE_TILES = ['/', '/logs', '/metrics', '/traces', '/alerts', '/dashboards', '/streams', '/settings'];
// Billing is a cloud-only account page, not a feature landing, so the tile walk leaves it out.
const SKIPPED_TILES = ['/billings'];

export const tileLink = (dataTest) => dataTest.replace(/^menu-link-/, '').replace(/-item$/, '');

// Every rail destination: tile = rail link, group/child = flyout owner and row, path matches as a prefix.
export const NAV_ROUTES = {
  home: { tile: '/', path: '/', title: 'Home', indicator: 'home-page' },
  logs: { tile: '/logs', path: '/logs', title: 'Logs', indicator: 'logs-page-container' },
  metrics: { tile: '/metrics', path: '/metrics', title: 'Metrics', indicator: 'metrics-explorer' },
  traces: { tile: '/traces', group: 'traces', path: '/traces', title: 'Traces', indicator: 'traces-search-mode-spans-btn' },
  alertList: { tile: '/alerts', group: 'reliability', child: 'alertList', path: '/alerts', title: 'Alerts', indicator: 'alert-list-add-alert-btn' },
  // Sentence case from en-US alerts.addAlertMode (48e220f385).
  addAlert: { tile: '/alerts', path: '/alerts/add', title: 'Add alert', indicator: 'add-alert-header-title' },
  alertDestinations: { tile: '/alerts', group: 'reliability', child: 'alertDestinations', path: '/alert-destinations', title: 'Notification Destinations', indicator: 'alert-destinations-list-title' },
  alertTemplates: { tile: '/alerts', group: 'reliability', child: 'alertTemplates', path: '/alert-templates', title: 'Destination Templates', indicator: 'template-list-add-btn' },
  alertLibrary: { tile: '/alerts', group: 'reliability', child: 'alertLibrary', path: '/alert-library', title: 'Alert Library', indicator: 'alert-library-title' },
  alertSources: { tile: '/alerts', group: 'reliability', child: 'alertSources', path: '/alert-sources', title: 'External Alert Sources', indicator: 'alert-sources-list-title', ent: true },
  alertCalibration: { tile: '/alerts', group: 'reliability', child: 'alertCalibration', path: '/alert-calibration', title: 'Alert Calibration', indicator: 'alert-calibration-dashboard-page', ent: true },
  autoInvestigate: { tile: '/alerts', group: 'reliability', child: 'autoInvestigate', path: '/', title: 'Home', indicator: 'home-page', ent: true },
  sloList: { tile: '/alerts', group: 'reliability', child: 'sloList', path: '/slos', title: 'SLOs', indicator: 'slos-slolist-title' },
  incidentList: { tile: '/alerts', group: 'reliability', child: 'incidentList', path: '/incidents', title: 'Incidents', indicator: 'incident-list', ent: true },
  incidentMap: { tile: '/alerts', group: 'reliability', child: 'incidentMap', path: '/incident-map', title: 'Incident Map', indicator: 'incident-map-page', ent: true },
  downtimes: { tile: '/alerts', group: 'reliability', child: 'downtimes', path: '/downtimes', title: 'Downtimes', indicator: 'downtime-list-page', ent: true },
  onCallResponses: { tile: '/alerts', group: 'reliability', child: 'onCallResponses', path: '/oncall/responses', title: 'On-call pages', indicator: 'oncall-responses-page', ent: true },
  onCallTeams: { tile: '/alerts', group: 'reliability', child: 'onCallTeams', path: '/oncall/teams', title: 'On-call teams', indicator: 'oncall-teams-page', ent: true },
  onCallRouting: { tile: '/alerts', group: 'reliability', child: 'onCallRouting', path: '/oncall/routing', title: 'On-call routing', indicator: 'oncall-routing-page', ent: true },
  autoresolve: { tile: '/alerts', group: 'reliability', child: 'autoresolve', path: '/autoresolve', title: null, indicator: 'autoresolve-home-page', ent: true },
  onCallMine: { tile: '/alerts', group: 'reliability', child: 'onCallMine', path: '/oncall/me', title: 'My on-call', indicator: 'oncall-mine-page', ent: true },
  dbmDatabases: { tile: '/infra/databases', group: 'infra', child: 'dbmDatabases', path: '/infra/databases', title: 'Databases', indicator: 'dbm-databases-title' },
  infraHosts: { tile: '/infra/databases', group: 'infra', child: 'infraHosts', path: '/infra/hosts', title: 'Hosts', indicator: ['hosts-view-tabs', 'hosts-empty-state'] },
  infraKubernetes: { tile: '/infra/databases', group: 'infra', child: 'infraKubernetes', path: '/infra/kubernetes', title: 'Kubernetes', indicator: ['k8s2-breadcrumb', 'k8s2-empty-state'] },
  aiFactoryOverview: { tile: '/infra/databases', group: 'infra', child: 'aiFactoryOverview', path: '/infra/ai-factory', title: 'AI Factory', indicator: 'ai-factory-overview-title', ent: true },
  logstreams: { tile: '/streams', group: 'data', child: 'logstreams', path: '/streams', title: 'Streams', indicator: 'log-stream-title-text' },
  pipelines: { tile: '/streams', group: 'data', child: 'pipelines', path: '/pipeline/pipelines', title: 'Pipeline', indicator: 'pipeline-list-page' },
  functionList: { tile: '/streams', group: 'data', child: 'functionList', path: '/pipeline/functions', title: 'Pipeline', indicator: 'function-list-page' },
  enrichmentTables: { tile: '/streams', group: 'data', child: 'enrichmentTables', path: '/pipeline/enrichment-tables', title: 'Pipeline', indicator: 'enrichment-tables-list-page' },
  ingestion: { tile: '/streams', group: 'data', child: 'ingestion', path: '/ingestion', title: 'Ingestion', indicator: 'ingestion-page' },
  fleet: { tile: '/streams', group: 'data', child: 'fleet', path: '/fleet', title: 'Fleet management', indicator: 'fleet-manager-page', ent: true },
  dashboards: { tile: '/dashboards', group: 'dashboards', child: 'dashboards', path: '/dashboards', title: 'Dashboards', indicator: 'dashboard-new' },
  reports: { tile: '/dashboards', group: 'dashboards', child: 'reports', path: '/reports', title: 'Reports', indicator: 'report-list-title' },
  rum: { tile: '/rum', group: 'experience', child: 'RUM', path: '/rum', title: 'Real User Monitoring', indicator: 'rum-tab-performance' },
  synthetics: { tile: '/rum', group: 'experience', child: 'synthetics', path: '/synthetics', title: 'Synthetics', indicator: 'synthetic-monitoring-new-check-btn', ent: true },
  productAnalytics: { tile: '/rum', group: 'experience', child: 'productAnalytics', path: '/product-analytics', title: 'Product Analytics', indicator: 'rum-analytics-page', ent: true },
  settings: { tile: '/settings', group: 'settings', child: 'settings', path: '/settings', title: 'General', indicator: 'general-settings-tab' },
  iam: { tile: '/settings', group: 'settings', child: 'iam', path: '/iam', title: 'Users', indicator: 'iam-page' },
  profiles: { tile: '/profiles', path: '/profiles', title: 'Profiles', indicator: 'profiles-page', ent: true },
  ai: { tile: '/ai', path: '/ai', title: 'Insights', indicator: 'ai-secondary-nav-llm-insights', ent: true },
  autoobserve: { tile: '/autoobserve', path: '/autoobserve', title: 'AutoObserve', indicator: 'autoobserve-home', ent: true, firstVisitDrawer: true },
};

// Group tiles land on their first child.
export const TILE_LANDING = {
  '/': 'home',
  '/logs': 'logs',
  '/metrics': 'metrics',
  '/traces': 'traces',
  '/alerts': 'alertList',
  '/infra/databases': 'dbmDatabases',
  '/streams': 'logstreams',
  '/dashboards': 'dashboards',
  '/rum': 'rum',
  '/settings': 'settings',
  '/profiles': 'profiles',
  '/ai': 'ai',
  '/autoobserve': 'autoobserve',
};

function pathMatches(actual, expected) {
  if (expected === '/') return actual === '/';
  return actual === expected || actual.startsWith(`${expected}/`);
}

// A Home card with no data swaps its view-all target for an onboarding one.
const HOME_EMPTY_STATE = { streams: 'overview-streams-empty', alerts: 'overview-alerts-empty' };

const HOME_CARDS = {
  logs: 'overview-signal-logs-view-all',
  metrics: 'overview-signal-metrics-view-all',
  traces: 'overview-signal-traces-view-all',
  streams: 'overview-streams-view-all',
  alerts: 'overview-alerts-view-all',
  usageDashboards: 'home-usage-tab-dashboards-card',
  usageFunctions: 'home-usage-tab-functions-card',
  dataHealth: 'overview-data-health-view-all',
};

const apiBase = () => (process.env.ZO_BASE_URL || '').replace(/\/+$/, '');

// Home offers starter packs instead of the Overview cards while the org has no function, dashboard, alert or pipeline.
export async function seedOverviewResource(request) {
  const org = process.env.ORGNAME || 'default';
  const name = `e2e_nav_home_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;
  const res = await request.post(`${apiBase()}/api/${org}/functions`, {
    headers: getAuthHeaders(),
    data: { name, function: '.nav = 1', params: 'row', transType: 0 },
  });
  expect(res.ok(), `create function ${name}: ${res.status()}`).toBe(true);
  return name;
}

export async function removeOverviewResource(request, name) {
  const org = process.env.ORGNAME || 'default';
  const res = await request.delete(`${apiBase()}/api/${org}/functions/${name}`, { headers: getAuthHeaders() });
  expect(res.ok(), `delete function ${name}: ${res.status()}`).toBe(true);
}

export class NavRailPage {
  constructor(page) {
    this.page = page;
    // The desktop rail comes first in DOM order; the drawer renders its own nav.
    this.nav = page.locator('[data-test="navbar-main-nav"]').first();
    this.drawerToggle = page.locator('[data-test="header-mobile-nav-toggle"]');
    this.drawerNav = page.locator(
      '[data-test="main-layout-mobile-nav-drawer"] [data-test="navbar-main-nav"]',
    );
    this.contentScroll = page.locator('.o2-content-scroll');
    this.profileMenuBtn = page.locator('[data-test="header-my-account-profile-icon"]');
    this.headerDropdown = page.locator('[data-reka-popper-content-wrapper]');
  }

  url(path = '/') {
    const base = (process.env.ZO_BASE_URL || '').replace(/\/+$/, '');
    const org = process.env.ORGNAME || 'default';
    const sep = path.includes('?') ? '&' : '?';
    return `${base}/web${path}${sep}org_identifier=${org}`;
  }

  async goto(path = '/') {
    await this.page.goto(this.url(path), { waitUntil: 'domcontentloaded' });
    await this.nav.locator(ACTIVE_TILE).first().waitFor({ state: 'attached', timeout: 60000 });
    await this.waitTileCountStable();
  }

  // Config-driven tiles arrive after first paint, so wait until the tile count stops changing.
  async waitTileCountStable() {
    let prev = -1;
    let same = 0;
    await expect
      .poll(async () => {
        const n = await this.nav.locator('[data-test^="menu-link-"]').count();
        same = n === prev ? same + 1 : 0;
        prev = n;
        return same >= 3;
      }, { intervals: [100], timeout: 15000 })
      .toBe(true);
  }

  // Waits for a slide-in or resize transition to finish by watching the box stop moving.
  async waitBoxStable(locator) {
    let prev = '';
    let same = 0;
    await expect
      .poll(async () => {
        const b = await locator.boundingBox();
        const cur = JSON.stringify(b);
        same = cur === prev ? same + 1 : 0;
        prev = cur;
        return same >= 3;
      }, { intervals: [50], timeout: 5000 })
      .toBe(true);
  }

  // A menu opened while the home view is still loading can end with focus on <body>, so arrows go nowhere.
  async waitForHomeLoaded() {
    await expect(this.page.locator('[data-test="home-page"]')).toBeVisible();
    await expect(this.page.locator('[data-test="home-view-skeleton-tile"]')).toHaveCount(0);
  }

  async expectFocusInMenu() {
    await expect
      .poll(() => this.page.evaluate(() => !!document.activeElement?.closest('[role="menu"]')))
      .toBe(true);
  }

  async setDir(dir) {
    await this.page.evaluate((d) => {
      document.documentElement.dir = d;
    }, dir);
    await this.page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
    );
  }

  tile(link) {
    return this.nav.locator(`[data-test="menu-link-${link}-item"]`);
  }

  groupTile(key) {
    return this.nav.locator(`[data-test="nav-group-${key}"] [data-test^="menu-link-"]`);
  }

  flyout(key) {
    return this.page.locator(`[data-test="nav-group-flyout-${key}"]`);
  }

  flyoutItems(key) {
    return this.flyout(key).locator("a[data-test^='nav-group-item-']");
  }

  async openFlyoutKeys() {
    return this.page.$$eval("[data-test^='nav-group-flyout-']", (els) =>
      els
        .map((e) => e.getAttribute('data-test').replace('nav-group-flyout-', ''))
        .filter((k) => !k.endsWith('-trial-note')),
    );
  }

  // Rail tiles in order: { dataTest, kind: 'link' | 'group', groupKey }.
  async railTiles() {
    return this.nav.evaluate((nav) =>
      Array.from(nav.querySelectorAll("a[data-test^='menu-link-'], button[data-test^='menu-link-']")).map(
        (el) => {
          const group = el.closest("[data-test^='nav-group-']");
          const key = group ? group.getAttribute('data-test').replace('nav-group-', '') : null;
          return { dataTest: el.getAttribute('data-test'), kind: key ? 'group' : 'link', groupKey: key };
        },
      ),
    );
  }

  async railState() {
    return this.page.evaluate(({ fadeRem, activeSel }) => {
      const nav = document.querySelector('[data-test="navbar-main-nav"]');
      const active = nav.querySelector(activeSel);
      const r = nav.getBoundingClientRect();
      const a = active ? active.getBoundingClientRect() : null;
      const content = document.querySelector('.o2-content-scroll');
      return {
        scrollTop: nav.scrollTop,
        maxScrollTop: nav.scrollHeight - nav.clientHeight,
        overflowTop: nav.getAttribute('data-overflow-top'),
        overflowBottom: nav.getAttribute('data-overflow-bottom'),
        maskImage: getComputedStyle(nav).maskImage,
        docScrollTop: document.scrollingElement.scrollTop,
        contentScrollTop: content ? content.scrollTop : null,
        active: active ? active.getAttribute('data-test') : null,
        rail: { top: r.top, bottom: r.bottom, left: r.left, width: r.width },
        activeBox: a ? { top: a.top, bottom: a.bottom } : null,
        fadePx: fadeRem * parseFloat(getComputedStyle(document.documentElement).fontSize),
      };
    }, { fadeRem: RAIL_FADE_REM, activeSel: ACTIVE_TILE });
  }

  // Whether a tile sits fully inside the rail and outside any drawn fade band.
  async isClearOfFade(tileLocator) {
    const box = await tileLocator.boundingBox();
    const s = await this.railState();
    const top = s.rail.top + (s.overflowTop ? s.fadePx : 0);
    const bottom = s.rail.bottom - (s.overflowBottom ? s.fadePx : 0);
    return box.y >= top - 0.5 && box.y + box.height <= bottom + 0.5;
  }

  async resetPointer() {
    const vp = this.page.viewportSize();
    const rail = await this.nav.boundingBox();
    // In RTL the rail hugs the right edge, so the bottom-right corner would rest the pointer on a tile.
    const x = rail && rail.x + rail.width / 2 > vp.width / 2 ? 40 : vp.width - 40;
    await this.page.mouse.move(x, vp.height - 40);
    await expect
      .poll(async () => (await this.openFlyoutKeys()).length, { message: 'no flyout stays open once the pointer leaves' })
      .toBe(0);
  }

  async centre(locator) {
    const b = await locator.boundingBox();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  }

  async restOn(locator, groupKey) {
    // On short viewports the tile can sit below the rail's visible area, so its centre would be off-screen.
    await locator.scrollIntoViewIfNeeded();
    const c = await this.centre(locator);
    await this.page.mouse.move(c.x, c.y);
    await expect(this.flyout(groupKey)).toBeVisible();
  }

  // Position follows wall time, so a slow round trip skips ahead instead of stalling the pointer.
  async glide(start, end, durationMs, profile = 'ease') {
    const t0 = Date.now();
    for (;;) {
      const t = Math.min(1, (Date.now() - t0) / durationMs);
      const k = profile === 'linear' ? t : ease(t);
      await this.page.mouse.move(start.x + (end.x - start.x) * k, start.y + (end.y - start.y) * k);
      if (t >= 1) return;
    }
  }

  // Glide while recording every flyout shown; a scan whose own pacing stalled is redone, and the caller asserts on the last one.
  async scan(start, end, durationMs, { profile = 'ease', redo } = {}) {
    let result;
    for (let attempt = 1; attempt <= SCAN_ATTEMPTS; attempt++) {
      if (attempt > 1 && redo) await redo();
      await this.startScanRecorder();
      await this.glide(start, end, durationMs, profile);
      result = { ...(await this.stopScanRecorder()), attempt };
      if (result.maxGapMs <= STALL_MS) return result;
      testLogger.info('Nav rail scan stalled, redoing it', { attempt, of: SCAN_ATTEMPTS, maxGapMs: result.maxGapMs });
    }
    return result;
  }

  // Page-side, so runner/CDP stalls show up as the gap the app saw and a flyout shown between two moves is still caught.
  async startScanRecorder() {
    await this.page.evaluate(() => {
      const sel = "[data-test^='nav-group-flyout-']";
      const rec = { moves: [], seen: new Set() };
      const note = (el) => {
        const k = el.getAttribute('data-test').replace('nav-group-flyout-', '');
        if (!k.endsWith('-trial-note')) rec.seen.add(k);
      };
      const collect = (node) => {
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        if (node.matches(sel)) note(node);
        node.querySelectorAll(sel).forEach(note);
      };
      rec.record = (records) => {
        for (const m of records) {
          if (m.type === 'attributes') collect(m.target);
          else m.addedNodes.forEach(collect);
        }
      };
      collect(document.documentElement);
      rec.observer = new MutationObserver(rec.record);
      rec.observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-test'] });
      rec.onMove = () => rec.moves.push(performance.now());
      document.addEventListener('pointermove', rec.onMove, true);
      window.__navRailScan = rec;
    });
  }

  async stopScanRecorder() {
    return this.page.evaluate(() => {
      const rec = window.__navRailScan;
      rec.record(rec.observer.takeRecords());
      rec.observer.disconnect();
      document.removeEventListener('pointermove', rec.onMove, true);
      window.__navRailScan = null;
      let max = 0;
      for (let i = 1; i < rec.moves.length; i++) max = Math.max(max, rec.moves[i] - rec.moves[i - 1]);
      return { seen: [...rec.seen], maxGapMs: Math.round(max) };
    });
  }

  async activeElementDataTest() {
    return this.page.evaluate(() => {
      const el = document.activeElement;
      return el ? { tag: el.tagName, dataTest: el.getAttribute('data-test'), inContent: !!el.closest('.o2-content-scroll') } : null;
    });
  }

  // ODropdownItem animates its colours over 150 ms; read once its transitions have finished.
  async settledBackground(locator) {
    await expect.poll(() => locator.evaluate((el) => el.getAnimations().length)).toBe(0);
    return locator.evaluate((el) => getComputedStyle(el).backgroundColor);
  }

  async focusedMenuRow() {
    return this.page.evaluate(() => {
      const el = document.activeElement;
      return el && el.closest('[role="menu"]') ? el.getAttribute('data-test') || el.textContent.trim() : null;
    });
  }

  // Holds the org's full /api/{org}/config (not the bootstrap /config) until release().
  async holdOrgConfig() {
    const path = `/api/${process.env.ORGNAME || 'default'}/config`;
    let release;
    const released = new Promise((resolve) => (release = resolve));
    let served;
    const done = new Promise((resolve) => (served = resolve));
    await this.page.route(
      (url) => url.pathname.endsWith(path),
      async (route) => {
        await released;
        await route.continue();
        served();
      },
    );
    return { release, served: done };
  }

  async openDrawer() {
    await this.drawerToggle.click();
    await this.drawerNav.waitFor({ state: 'visible' });
    await this.waitBoxStable(this.drawerNav);
  }

  // A loaded shared env can serve a blank shell, so reload once if the rail has not drawn.
  async gotoWithRetry(path = '/') {
    const active = this.nav.locator(ACTIVE_TILE).first();
    await this.page.goto(this.url(path), { waitUntil: 'domcontentloaded' }).catch(() =>
      this.page.goto(this.url(path), { waitUntil: 'domcontentloaded' }),
    );
    const drawn = await active.waitFor({ state: 'attached', timeout: 20000 }).then(() => true, () => false);
    if (!drawn) {
      await this.page.reload({ waitUntil: 'domcontentloaded' });
      await active.waitFor({ state: 'attached', timeout: 60000 }).catch((e) => {
        throw new Error(`rail not drawn for ${path} after one reload: ${e.message}`);
      });
    }
    await this.waitUrlStable(500);
  }

  pathOf(url = this.page.url()) {
    return new URL(url).pathname.replace(/^\/web/, '') || '/';
  }

  // A page's late query rewrite overrides a rail click, so let it settle first.
  async settle() {
    await this.waitUrlStable(1500);
  }

  // The first-visit drawer opens a beat after mount.
  async dismissFirstVisitDrawer() {
    const overlay = this.page.locator('[data-test="o-drawer-overlay"]');
    const opened = await overlay.first().waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);
    if (!opened) return;
    await this.page.keyboard.press('Escape');
    await expect(overlay).toHaveCount(0);
  }

  async back() {
    await this.settle();
    await this.page.goBack();
  }

  async forward() {
    await this.settle();
    await this.page.goForward();
  }

  async clickTile(link) {
    await this.settle();
    await this.resetPointer();
    await this.tile(link).click();
  }

  childRow(groupKey, child) {
    return this.flyout(groupKey).locator(`[data-test="nav-group-item-${child}"]`);
  }

  flyoutOwner(groupKey) {
    return groupKey === 'traces' ? this.tile('/traces') : this.groupTile(groupKey);
  }

  async openFlyoutAndClick(groupKey, child) {
    await this.settle();
    await this.resetPointer();
    await this.restOn(this.flyoutOwner(groupKey), groupKey);
    const row = this.childRow(groupKey, child);
    await expect(row).toBeVisible();
    await row.click();
    await this.resetPointer();
  }

  async flyoutChildren(groupKey) {
    await this.resetPointer();
    await this.restOn(this.flyoutOwner(groupKey), groupKey);
    await expect(this.flyoutItems(groupKey).first()).toBeVisible();
    const names = await this.flyoutItems(groupKey).evaluateAll((els) =>
      els.map((e) => e.getAttribute('data-test').replace('nav-group-item-', '')),
    );
    await this.resetPointer();
    return names;
  }

  async activeTileTestId() {
    return (await this.railState()).active;
  }

  async expectActive(link) {
    await expect.poll(() => this.activeTileTestId(), { message: `active rail tile for ${link}` }).toBe(`menu-link-${link}-item`);
    await expect(this.tile(link)).toHaveAttribute('aria-current', 'page');
  }

  async expectOrg(org = process.env.ORGNAME || 'default') {
    await expect.poll(() => new URL(this.page.url()).searchParams.get('org_identifier')).toBe(org);
  }

  async expectChildActive(groupKey, child) {
    await this.resetPointer();
    await this.restOn(this.flyoutOwner(groupKey), groupKey);
    await expect(this.childRow(groupKey, child)).toHaveAttribute('aria-current', 'page');
    await this.resetPointer();
  }

  indicator(route) {
    const [first, ...rest] = [].concat(route.indicator).map((id) => this.page.locator(`[data-test="${id}"]`));
    return rest.reduce((acc, loc) => acc.or(loc), first).first();
  }

  // Dashboards rewrites its query after mount and drops clicks in that window.
  async waitUrlStable(quietMs = 800) {
    let last = this.page.url();
    let since = Date.now();
    await expect
      .poll(() => {
        const now = this.page.url();
        if (now !== last) {
          last = now;
          since = Date.now();
        }
        return Date.now() - since >= quietMs;
      }, { timeout: 30000 })
      .toBe(true);
  }

  async landed(route, errors, label, opts) {
    await this.expectLanded(route, opts);
    errors.expectNone(label || route.path);
  }

  // Infra's tile lands on Databases or Hosts depending on the DBM gate.
  routeForTile(link) {
    if (link === '/infra/databases') {
      return this.pathOf().startsWith('/infra/databases') ? NAV_ROUTES.dbmDatabases : NAV_ROUTES.infraHosts;
    }
    const key = TILE_LANDING[link];
    return key ? NAV_ROUTES[key] : null;
  }

  async walkTiles(order, part, parts, errors) {
    const links = (await this.railTiles()).map((t) => tileLink(t.dataTest)).filter((l) => !SKIPPED_TILES.includes(l));
    for (const core of CORE_TILES) expect(links, `core tile ${core} present`).toContain(core);
    const ordered = order === 'reverse' ? [...links].reverse() : links;
    const size = Math.ceil(ordered.length / parts);
    const slice = ordered.slice(part * size, (part + 1) * size);
    expect(slice.length, `rail tiles in part ${part + 1}`).toBeGreaterThan(0);
    let visited = 0;
    for (const link of slice) {
      await test.step(`rail tile ${link}`, async () => {
        await this.clickTile(link);
        if (link === '/infra/databases') await expect.poll(() => this.pathOf()).toMatch(/^\/infra\//);
        const route = this.routeForTile(link);
        expect(route, `rail tile ${link} has a TILE_LANDING entry`).toBeTruthy();
        await this.landed(route, errors, `tile ${link}`, { tile: link });
        visited++;
      });
    }
    expect(visited, `tiles visited in part ${part + 1}`).toBe(slice.length);
  }

  // Rows owned by the ENT spec are left out; a row with no NAV_ROUTES entry fails the walk.
  async flyoutWalkRows(group) {
    const children = await this.flyoutChildren(group);
    expect(children.length, `${group} flyout has rows`).toBeGreaterThan(0);
    const rows = [];
    for (const child of children) {
      const route = NAV_ROUTES[child] || Object.values(NAV_ROUTES).find((r) => r.group === group && r.child === child);
      expect(route, `${group} flyout row ${child} has a NAV_ROUTES entry`).toBeTruthy();
      if (!route.ent) rows.push({ child, route });
    }
    return rows;
  }

  async walkFlyout(group, part, parts, errors) {
    const rows = await this.flyoutWalkRows(group);
    const size = Math.ceil(rows.length / parts);
    const slice = rows.slice(part * size, (part + 1) * size);
    expect(slice.length, `${group} rows in part ${part + 1}`).toBeGreaterThan(0);
    let visited = 0;
    for (const { child, route } of slice) {
      await test.step(`${group} -> ${child}`, async () => {
        await this.openFlyoutAndClick(group, child);
        await this.landed(route, errors, `${group}/${child}`);
        await this.expectChildActive(group, child);
        visited++;
      });
    }
    expect(visited, `${group} children visited in part ${part + 1}`).toBe(slice.length);
  }

  async expectLanded(route, { tile = route.tile, org } = {}) {
    await expect
      .poll(() => (pathMatches(this.pathOf(), route.path) ? route.path : this.pathOf()), { message: `path for ${route.path}`, timeout: 30000 })
      .toBe(route.path);
    await expect(this.indicator(route)).toBeVisible({ timeout: 30000 });
    if (route.title) await expect(this.page).toHaveTitle(new RegExp(` · ${route.title} · OpenObserve$`));
    await this.expectActive(tile);
    await this.expectOrg(org);
    if (route.firstVisitDrawer) await this.dismissFirstVisitDrawer();
    await this.waitUrlStable();
  }

  async openHomeTab(id) {
    await this.page.locator(`[data-test="home-tab-${id}"]`).click();
  }

  async expectOverviewCards() {
    await expect(this.page.locator('[data-test="overview-canvas"]')).toBeVisible({ timeout: 30000 });
    await expect(this.page.locator('[data-test="home-pack-hero"]')).toHaveCount(0);
  }

  async clickHomeCard(key) {
    const card = this.page.locator(`[data-test="${HOME_CARDS[key]}"]`);
    await expect(card).toBeVisible({ timeout: 30000 });
    const empty = HOME_EMPTY_STATE[key] ? await this.page.locator(`[data-test="${HOME_EMPTY_STATE[key]}"]`).isVisible() : false;
    await card.click();
    return empty;
  }

  async exploreStreamFromList(name) {
    await this.page.locator('[data-test="streams-search-stream-input-field"]').fill(name);
    const row = this.page.locator('[data-test^="o2-table-row-"]').filter({ has: this.page.getByText(name, { exact: true }) });
    await expect(row).toHaveCount(1);
    await row.locator('[data-test="log-stream-explore-btn"]').click();
  }

  async clickDrawerTile(link) {
    await this.settle();
    await this.drawerNav.locator(`[data-test="menu-link-${link}-item"]`).click();
  }

  // Drawer group tiles expand inline instead of opening a flyout.
  async clickDrawerGroupChild(groupKey, child) {
    await this.drawerNav.locator(`[data-test="nav-group-${groupKey}"] [data-test^="menu-link-"]`).click();
    await this.drawerNav.locator(`[data-test="nav-group-inline-${groupKey}"] [data-test="nav-group-item-${child}"]`).click();
  }

  async isEnterprise() {
    if (!process.env.ZO_BASE_URL) throw new Error('ZO_BASE_URL is not set');
    const org = process.env.ORGNAME || 'default';
    const res = await this.page.request.get(`${(process.env.ZO_BASE_URL || '').replace(/\/+$/, '')}/api/${org}/config`);
    if (!res.ok()) throw new Error(`config request failed with ${res.status()}`);
    // A cloud build is an enterprise build with the cloud features on top, and reports build_type "cloud".
    return ['enterprise', 'cloud'].includes((await res.json()).build_type);
  }
}
