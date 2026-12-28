// What a person does in the UI, measured. Every check returns { check name: { metric: value } }.
const { REFRESH_PANELS } = require('./seed.js');

const VIEWPORT = { width: 1366, height: 768 };
const LAPTOP_NETWORK = { offline: false, latency: 40, downloadThroughput: 10e6 / 8, uploadThroughput: 5e6 / 8 };
const LOAD_PAGES = [
  { check: 'Open login', url: 'login', ready: '[data-test="login-user-id-field"]', signedOut: true },
  { check: 'Open login in German', url: 'login', ready: '[data-test="login-user-id-field"]', signedOut: true, locale: 'de-DE' },
  { check: 'Open home', url: 'home', ready: '[data-test="navbar-main-nav"]' },
  { check: 'Open logs', url: 'logs', ready: 'tbody tr' },
  { check: 'Open dashboard', url: 'charts', ready: '.grid-stack canvas' },
];
const REVISITED_PAGES = ['logs', 'charts', 'traces', 'alerts', 'streams'];
const VISITS = 3;
const REFRESH_MS = 5000;
const REFRESHES = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Counts traffic from the browser's own events, which also cover preloads. */
class Traffic {
  constructor(page, cdp) {
    this.open = new Map();
    this.files = 0;
    this.bytes = 0;
    this.apiCalls = 0;
    this.searches = 0;
    this.lastChange = Date.now();
    const done = (id, bytes) => {
      const url = this.open.get(id);
      if (url === undefined) return;
      this.open.delete(id);
      this.lastChange = Date.now();
      this.bytes += bytes;
    };
    cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
      if (!request.url.startsWith('http') || this.open.has(requestId)) return;
      const { pathname } = new URL(request.url);
      this.open.set(requestId, pathname);
      this.lastChange = Date.now();
      if (pathname.startsWith('/web')) this.files++;
      else this.apiCalls++;
      if (pathname.includes('/_search')) this.searches++;
    });
    cdp.on('Network.loadingFinished', (e) => done(e.requestId, e.encodedDataLength));
    cdp.on('Network.loadingFailed', (e) => done(e.requestId, 0));

    // Chromium reports the start of a worker's file on the page's session, but its end only on the worker's own.
    const workers = new Set();
    const workerFileDone = async (request) => {
      if (!workers.has(request.url())) return;
      const response = await request.response().catch(() => null);
      const { pathname } = new URL(request.url());
      const [id] = [...this.open].find(([, path]) => path === pathname) ?? [];
      done(id, Number(response?.headers()['content-length'] ?? 0));
    };
    page.on('worker', (worker) => workers.add(worker.url()));
    page.on('requestfinished', workerFileDone);
    page.on('requestfailed', workerFileDone);
  }

  async quiet(ms = 1000, timeout = 60_000) {
    const end = Date.now() + timeout;
    while (this.open.size || Date.now() - this.lastChange < ms) {
      if (Date.now() > end) throw new Error(`the page was still loading after ${timeout / 1000} s: ${[...this.open.values()].slice(0, 5)}`);
      await sleep(50);
    }
  }
}

async function openTab(browser, site, { locale = 'en-US', signedOut = false, network = null } = {}, use) {
  const context = await browser.newContext({ viewport: VIEWPORT, locale, ...(signedOut ? {} : { storageState: site.state }) });
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    if (network) await cdp.send('Network.emulateNetworkConditions', network);
    // CPU time of the page's main thread, so a busy runner does not look like a slow page.
    await cdp.send('Performance.enable', { timeDomain: 'threadTicks' });
    const opened = [];
    page.on('request', (r) => r.isNavigationRequest() && r.frame() === page.mainFrame() && opened.push(r.url()));
    try {
      return await use({ page, cdp, traffic: new Traffic(page, cdp), site });
    } catch (error) {
      throw opened.length > 1 ? new Error(`the page reloaded itself to ${opened.at(-1)}`, { cause: error }) : error;
    }
  } finally {
    await context.close();
  }
}

async function cpuMs(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  return metrics.find((m) => m.name === 'TaskDuration').value * 1000;
}

async function visit({ page, traffic, site }, url, ready) {
  await page.goto(site.url + site.urls[url], { waitUntil: 'commit' });
  await page.locator(ready).first().waitFor({ state: 'visible', timeout: 60_000 });
  await traffic.quiet(2000);
}

async function login(browser, site) {
  const context = await browser.newContext({ viewport: VIEWPORT, locale: 'en-US' });
  const page = await context.newPage();
  await page.goto(`${site.url}/web/login`);
  const userId = page.locator('[data-test="login-user-id-field"]');
  const internalUser = page.locator('[data-test="login-as-internal-user"]');
  await userId.or(internalUser).first().waitFor();
  if (await internalUser.isVisible()) await internalUser.click();
  await userId.fill(process.env.ZO_ROOT_USER_EMAIL);
  await page.locator('[data-test="login-password-field"]').fill(process.env.ZO_ROOT_USER_PASSWORD);
  await page.locator('[data-test="login-sign-in"]').click();
  await page.locator('[data-test="navbar-main-nav"]').waitFor({ timeout: 60_000 });
  const state = await context.storageState();
  await context.close();
  return state;
}

const loadChecks = LOAD_PAGES.map(({ check, url, ready, ...options }) => ({
  name: check,
  run: (browser, site) =>
    openTab(browser, site, { ...options, network: LAPTOP_NETWORK }, async (tab) => {
      await tab.page.addInitScript(() => {
        window.__lcp = 0;
        new PerformanceObserver((list) => list.getEntries().forEach((e) => (window.__lcp = e.startTime))).observe({ type: 'largest-contentful-paint', buffered: true });
      });
      await visit(tab, url, ready);
      const { files, bytes, apiCalls } = tab.traffic;
      return { [check]: { files, kb: bytes / 1024, apiCalls, lcpMs: await tab.page.evaluate(() => window.__lcp), cpuMs: await cpuMs(tab.cdp) } };
    }),
}));

/** Moves in fixed steps and waits for each frame, so both builds do the same scrolling however fast the machine is. */
function scrollSteps(page, selector, steps, px) {
  return page.evaluate(
    async ([target, count, distance]) => {
      let box = document.querySelector(target);
      while (box && !(box.scrollHeight > box.clientHeight + 50 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
      if (!box) throw new Error(`nothing scrolls around ${target}`);
      const start = box.scrollTop;
      for (let i = 0; i < count; i++) {
        box.scrollTop += distance;
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }
      if (box.scrollTop === start) throw new Error(`${target} did not scroll`);
    },
    [selector, steps, px]
  );
}

const scrollTable = {
  name: 'Scroll a 5,000 row table',
  run: (browser, site) =>
    openTab(browser, site, {}, async (tab) => {
      await visit(tab, 'table', 'tbody tr');
      const before = await cpuMs(tab.cdp);
      await scrollSteps(tab.page, 'tbody', 30, 600);
      const rows = await tab.page.locator('tbody tr').count();
      return { 'Scroll a 5,000 row table': { rows, cpuMs: (await cpuMs(tab.cdp)) - before } };
    }),
};

const scrollDashboard = {
  name: 'Scroll a 24 chart dashboard',
  run: (browser, site) =>
    openTab(browser, site, {}, async (tab) => {
      await visit(tab, 'charts', '.grid-stack canvas');
      const before = await cpuMs(tab.cdp);
      const calls = tab.traffic.apiCalls;
      await scrollSteps(tab.page, '.grid-stack', 24, 200);
      await tab.traffic.quiet(1500);
      return { 'Scroll a 24 chart dashboard': { apiCalls: tab.traffic.apiCalls - calls, cpuMs: (await cpuMs(tab.cdp)) - before } };
    }),
};

async function memory(cdp) {
  let nodes, jsEventListeners, before;
  for (let i = 0; i < 3 || (nodes !== before && i < 20); i++) {
    before = nodes;
    await cdp.send('HeapProfiler.collectGarbage');
    await sleep(100);
    ({ nodes, jsEventListeners } = await cdp.send('Memory.getDOMCounters'));
  }
  const { usedSize } = await cdp.send('Runtime.getHeapUsage');
  return { nodesKept: nodes, listenersKept: jsEventListeners, heapKeptMb: usedSize / 1048576 };
}

const revisitChecks = REVISITED_PAGES.map((name) => ({
  name: `Revisit ${name}`,
  run: (browser, site) =>
    openTab(browser, site, {}, async (tab) => {
      const open = async (url) => {
        // Returns nothing on purpose: Playwright reports a garbage-collected promise as a page reload.
        await tab.page.evaluate((to) => void document.querySelector('#app').__vue_app__.config.globalProperties.$router.push(to), site.urls[url].replace('/web', ''));
        const { pathname } = new URL(site.url + site.urls[url]);
        await tab.page.waitForURL((now) => now.pathname === pathname, { waitUntil: 'commit' });
        await sleep(300);
        await tab.traffic.quiet(1000);
      };
      await visit(tab, 'home', '[data-test="navbar-main-nav"]');
      let first;
      // The first two visits fill caches that stay on purpose; growth after them is what a visit leaves behind.
      for (let i = 0; i < 2 + VISITS; i++) {
        await open(name);
        await open('home');
        if (i === 1) first = await memory(tab.cdp);
      }
      const last = await memory(tab.cdp);
      return { [`Revisit ${name}`]: Object.fromEntries(Object.keys(last).map((k) => [k, Math.max(0, last[k] - first[k]) / VISITS])) };
    }),
}));

const autoRefresh = {
  name: 'Auto refresh',
  run: (browser, site) =>
    openTab(browser, site, {}, async (tab) => {
      await visit(tab, 'refresh', '.grid-stack canvas');
      const count = async () => {
        const before = tab.traffic.searches;
        await sleep(REFRESHES * REFRESH_MS);
        return tab.traffic.searches - before;
      };
      const seen = tab.traffic.searches;
      for (let i = 0; tab.traffic.searches === seen; i++) {
        if (i > 200) throw new Error('auto refresh never ran');
        await sleep(50);
      }
      // Half a period after a refresh, so a late timer cannot move one into or out of the counted window.
      await sleep(REFRESH_MS / 2);
      const front = await count();
      if (front < REFRESH_PANELS) throw new Error(`auto refresh sent only ${front} searches`);
      await tab.page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' });
        Object.defineProperty(document, 'hidden', { get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      return {
        [`Auto refresh, tab in front (${REFRESHES} refreshes)`]: { searches: front },
        [`Auto refresh, tab hidden (${REFRESHES} refreshes)`]: { searches: await count() },
      };
    }),
};

module.exports = {
  login,
  // Timed checks run one at a time and repeat; the counted ones give the same answer every time.
  timedChecks: [...loadChecks, scrollTable, scrollDashboard],
  countedChecks: [...revisitChecks, autoRefresh],
};
