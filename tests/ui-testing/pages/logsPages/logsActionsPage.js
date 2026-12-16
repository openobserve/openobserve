const { expect } = require('@playwright/test');
const { getOrgIdentifier } = require('../../playwright-tests/utils/cloud-auth.js');

class LogsActionsPage {
  constructor(page) {
    this.page = page;
    this.backToLogsBtn = '[data-test="log-search-index-list-back-to-logs-btn"]';
    this.customRangeDownloadItem = '[data-test="logs-search-bar-download-custom-range-btn"]';
    this.histogramChart = '[data-test="logs-search-result-bar-chart"]';
    this.histogramSkeleton = '[data-test="logs-search-histogram-skeleton"]';
    this.searchErrorState = '[data-test="logs-search-error-state"]';
    this.streamSelectTrigger = '[data-test="log-search-index-list-select-stream-trigger"]';
  }

  getBackToLogsBtn() {
    return this.page.locator(this.backToLogsBtn);
  }

  getCustomRangeDownloadItem() {
    return this.page.locator(this.customRangeDownloadItem);
  }

  /** Resolves with the next non-histogram metrics search POST. */
  waitForMetricsSearchRequest(timeout = 30000) {
    return this.page.waitForRequest(
      (req) =>
        req.method() === 'POST' &&
        /\/_search(_stream)?\?/.test(req.url()) &&
        new URL(req.url()).searchParams.get('type') === 'metrics' &&
        !req.url().includes('is_ui_histogram=true'),
      { timeout },
    );
  }

  /** Right-clicks the first `column` cell reading exactly `value` and picks include or exclude. */
  async cellMenuAction(column, value, action) {
    const cell = this.page
      .locator(`[data-test="logs-search-result-logs-table"] td[data-test="o2-table-cell-${column}"]`)
      .filter({ hasText: new RegExp(`^\\s*${value}\\s*$`) })
      .first();
    await cell.scrollIntoViewIfNeeded();
    await cell.click({ button: 'right' });
    await expect(this.page.locator('[data-test="log-context-menu-field"]')).toHaveText(column);
    await this.page.locator(`[data-test="log-context-menu-${action}-term"]`).click();
  }

  /** Overrides `/config` fields in the browser only; must run before the page that reads them loads. */
  async pinConfig(overrides) {
    await this.page.route(/\/config(\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const body = await response.json().catch(() => ({}));
      await route.fulfill({ response, json: { ...body, ...overrides } });
    });
  }

  /** Live list of the bodies of non-histogram search POSTs sent from now on. */
  trackHitsSearchBodies() {
    const bodies = [];
    this.page.on('request', (req) => {
      const url = req.url();
      if (req.method() !== 'POST' || !/\/_search(_multi)?(_stream)?\?/.test(url) || url.includes('is_ui_histogram=true')) return;
      const body = req.postDataJSON();
      if (body?.query?.sql) bodies.push(body);
    });
    return bodies;
  }

  /** Live list of the `query_fn` (or null) of every non-histogram results search sent from now on. */
  trackHitsSearchFunctions() {
    const sent = [];
    this.page.on('request', (req) => {
      if (req.method() !== 'POST' || !/\/_search(_stream)?$/.test(new URL(req.url()).pathname)) return;
      if (new URL(req.url()).searchParams.get('is_ui_histogram') === 'true') return;
      const q = JSON.parse(req.postData() || '{}').query || {};
      sent.push(q.query_fn ?? null);
    });
    return sent;
  }

  /** Waits for the histogram to paint and returns its bars as `[epochMs, count]`, sorted by time. */
  async histogramBuckets() {
    await expect(this.page.locator(this.histogramSkeleton)).toHaveCount(0, { timeout: 60000 });
    // Production builds do not set el.__vueParentComponent, so the chart's component is found from the root vnode.
    const read = () =>
      this.page.locator(this.histogramChart).evaluate((host) => {
        const seen = new Set();
        const find = (vnode) => {
          if (!vnode || typeof vnode !== 'object' || seen.has(vnode)) return null;
          seen.add(vnode);
          if (vnode.component) {
            if (vnode.el === host && 'chart' in (vnode.component.setupState || {})) return vnode.component;
            return find(vnode.component.subTree);
          }
          if (vnode.suspense) return find(vnode.suspense.activeBranch);
          if (Array.isArray(vnode.children)) for (const child of vnode.children) { const hit = find(child); if (hit) return hit; }
          return null;
        };
        const data = find(document.querySelector('#app')?._vnode)?.setupState?.chart?.getOption()?.series?.[0]?.data ?? [];
        return data
          .map(([x, y]) => [x instanceof Date ? x.getTime() : new Date(x).getTime(), Number(y)])
          .sort((a, b) => a[0] - b[0]);
      });
    let buckets = [];
    await expect
      .poll(async () => (buckets = await read()).length, { timeout: 30000, message: 'the histogram never painted' })
      .toBeGreaterThan(0);
    return buckets;
  }

  /** Opens Logs in the current org with no stream in the URL. */
  async openLogsWithoutStream() {
    await this.page.goto(`${process.env.ZO_BASE_URL}/web/logs?org_identifier=${getOrgIdentifier() || 'default'}`);
    await this.page.locator(this.streamSelectTrigger).waitFor({ state: 'visible', timeout: 30000 });
  }

  viewAppliedToast(viewName) {
    return this.page.locator(`[data-test-variant="success"][data-test-message^="${viewName} "]`);
  }

  async expectStreamNotSelected(stream) {
    const picker = this.page.locator(this.streamSelectTrigger);
    await expect(picker).toBeVisible({ timeout: 30000 });
    await expect(picker).not.toContainText(stream);
  }

  async expectTextAbsent(text) {
    await expect(this.page.getByText(text)).toHaveCount(0);
  }

  async expectTextVisible(text) {
    await expect(this.page.getByText(text).first()).toBeVisible({ timeout: 30000 });
  }

  async expectSearchErrorContains(text) {
    await expect(this.page.locator(this.searchErrorState)).toContainText(text, { timeout: 30000 });
  }

  async expectNoSearchError() {
    await expect(this.page.locator(this.searchErrorState)).toHaveCount(0, { timeout: 30000 });
  }

  /** The browser's IANA zone and the app's stored display zone (empty when it follows the browser). */
  async timezones() {
    return this.page.evaluate(() => ({
      browser: Intl.DateTimeFormat().resolvedOptions().timeZone,
      stored: localStorage.getItem('timezone') || '',
    }));
  }

  /** Resolves with the next hits `_search_stream` response (not the histogram) that has, or lacks, `clear_cache=true`. */
  waitForHitsSearchResponse({ clearCache }) {
    return this.page.waitForResponse(
      (r) =>
        /\/_search_stream\?/.test(r.url()) &&
        !r.url().includes('is_ui_histogram=true') &&
        r.url().includes('clear_cache=true') === clearCache,
      { timeout: 30000 },
    );
  }

  /** Holds every request matching `urlPattern` until `release()`; `request` resolves with the first held one, `outcome` with how it ended. */
  async holdRequests(urlPattern) {
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const request = this.page.waitForRequest((r) => urlPattern.test(r.url()), { timeout: 90000 });
    await this.page.route(urlPattern, async (route) => {
      await held;
      await route.continue();
    });
    const outcome = request.then(
      (req) =>
        new Promise((resolve) => {
          this.page.on('requestfinished', (r) => r === req && resolve('finished'));
          this.page.on('requestfailed', (r) => r === req && resolve(`failed: ${r.failure()?.errorText}`));
        }),
    );
    outcome.catch(() => {});
    return { request, outcome, release, stop: () => this.page.unroute(urlPattern) };
  }

  /** Opens a 9 s window on `stream`, checks the search ran over it with a 1 s histogram interval, and returns the drawn buckets. */
  async openOneSecondWindow(logsPage, stream, start, spanMs, expectedRows) {
    const searchWindows = logsPage.trackSearchWindows();
    await logsPage.openLogsWithParams(stream, { from: String(start * 1000), to: String((start + spanMs) * 1000), sql_mode: 'false', quick_mode: 'false' });
    await logsPage.runQueryAndWaitForResults();
    await logsPage.waitForResultTotal(expectedRows);
    expect(searchWindows(), 'Precondition: the search ran over the selected range').toContainEqual({ start: start * 1000, end: (start + spanMs) * 1000 });
    const buckets = await this.histogramBuckets();
    const intervals = (await logsPage.getHistogramMetadata()).map((m) => m.histogram_interval).filter((v) => v !== undefined);
    expect(intervals.length, 'Precondition: the histogram reported its interval').toBeGreaterThan(0);
    expect([...new Set(intervals)], 'Precondition: the server chose the 1 s interval').toEqual([1]);
    return buckets;
  }

  logsUrlParams() {
    const params = new URL(this.page.url()).searchParams;
    return { streamType: params.get('stream_type'), stream: params.get('stream') };
  }
}

module.exports = { LogsActionsPage };
