// searchJobInspectorPage.js
import { expect } from '@playwright/test';

const { getOrgIdentifier } = require('../../playwright-tests/utils/cloud-auth.js');
const testLogger = require('../../playwright-tests/utils/test-logger.js');

/** Search Job Inspector (/web/logs/inspector); its entry points render only when the server runs with ZO_SEARCH_INSPECTOR_ENABLED=true. */
export class SearchJobInspectorPage {
  constructor(page) {
    this.page = page;

    this.inspectorPath = '/web/logs/inspector';

    this.moreOptionsMenuBtn = '[data-test="logs-search-bar-more-options-btn"]';
    this.searchInspectBtn = '[data-test="search-inspect-btn"]';
    this.traceIdInput = '[data-test="search-inspect-trace-id-input"]';
    this.inspectSubmitBtn = '[data-test="search-bar-search-inspect-dialog"] [data-test="o-dialog-primary-btn"]';

    // The results-bar Inspect is an inline button, or a menu item when the bar is narrow.
    this.resultInspectBtn = '[data-test="logs-inspect-button"]';
    this.resultActionsMenuBtn = '[data-test="logs-result-actions-menu-btn"]';

    this.historyInspectBtn = '[data-test="search-history-inspect-btn"]';

    this.inspectorTitle = '[data-test="inspector-title"]';
    this.inspectorBackBtn = '[data-test="inspector-close-button"]';
    this.inspectorErrorBanner = '[data-test="inspector-error-banner"]';
    this.inspectorEventsTable = '[data-test="inspector-events-table"]';
    this.tableRow = 'tr[data-test^="o2-table-row-"]';
    this.statTileClass = '.stat-tile';
    this.statValueClass = '.text-2xl';
    this.sqlDrawer = '[data-test="search-job-inspector-sql-drawer"]';
    this.sqlContent = '[data-test="inspector-sql-query-content"]';
    this.copySqlBtn = '[data-test="inspector-copy-sql-btn"]';
  }

  /** The trace id a search request carries in its W3C `traceparent` header. */
  static traceIdOf(request) {
    return request.headers().traceparent.split('-')[1];
  }

  /** Runs `sql` on `stream` from the Logs page; resolves to the hits search's trace id and every trace id the run sent. */
  async runAndGetTraceId(logsPage, { stream, marker, sql }) {
    const sent = logsPage.trackSearchRequests({ stream });
    await logsPage.openLogsWithParams(stream, {
      period: '15m',
      sql_mode: 'true',
      quick_mode: 'false',
      query: Buffer.from(sql, 'utf8').toString('base64'),
    });
    await logsPage.runQueryAndWaitForResults();
    const hits = sent.filter((r) => !r.histogram && r.size !== 0 && r.sql.includes(marker));
    expect(hits.length, 'Precondition: the hits search ran').toBeGreaterThan(0);
    const traceId = SearchJobInspectorPage.traceIdOf(hits.at(-1).req);
    testLogger.info('Hits search trace id', { traceId });
    return { traceId, traceIds: sent.map((r) => SearchJobInspectorPage.traceIdOf(r.req)) };
  }

  async navigateToInspector(traceId, { orgId = getOrgIdentifier() || 'default', startTime, endTime } = {}) {
    const query = new URLSearchParams({ trace_id: traceId, org_identifier: orgId });
    if (startTime) query.set('start_time', String(startTime));
    if (endTime) query.set('end_time', String(endTime));
    await this.page.goto(`${process.env.ZO_BASE_URL}${this.inspectorPath}?${query.toString()}`);
    await this.waitForInspectorPage();
  }

  /** Waits for the page and for its one profile fetch to settle (tiles or the error banner render). */
  async waitForInspectorPage() {
    await expect(this.page.locator(this.inspectorTitle)).toBeVisible({ timeout: 30000 });
    await expect(this.statTile('Results').or(this.page.locator(this.inspectorErrorBanner)).first()).toBeVisible({ timeout: 30000 });
  }

  /** Opens More > Search Inspect, submits `traceId`, and waits for the inspector. */
  async inspectViaDialog(traceId) {
    await this.page.locator(this.moreOptionsMenuBtn).click();
    await this.page.locator(this.searchInspectBtn).click();
    await this.page.locator(this.traceIdInput).locator('input').fill(traceId);
    await this.page.locator(this.inspectSubmitBtn).click();
    await this.waitForInspectorPage();
  }

  /** Clicks the results-bar Inspect, in either its inline or narrow-layout menu form. */
  async openResultInspect() {
    const menu = this.page.locator(this.resultActionsMenuBtn);
    if (await menu.isVisible()) {
      await menu.click();
      await this.page.locator(this.resultInspectBtn).click();
    } else {
      const inline = this.page.locator(this.resultInspectBtn);
      await expect(inline).toBeEnabled({ timeout: 30000 });
      await inline.click();
    }
    await this.waitForInspectorPage();
  }

  /** Finds the Search History row whose SQL contains `sqlFragment`, expands it, and clicks Inspect. */
  async inspectFromHistory(searchHistoryPage, sqlFragment, waitOptions = {}) {
    const row = await searchHistoryPage.waitForQueryRow(sqlFragment, waitOptions);
    await row.click();
    const inspect = this.page.locator(this.historyInspectBtn).first();
    await inspect.waitFor({ state: 'visible', timeout: 15000 });
    await inspect.click();
    await this.waitForInspectorPage();
  }

  statTile(label) {
    return this.page
      .locator(this.statTileClass)
      .filter({ has: this.page.getByText(label, { exact: true }) });
  }

  async statValue(label) {
    return ((await this.statTile(label).locator(this.statValueClass).first().textContent()) || '').trim();
  }

  // Spans reach the _meta org through a batched exporter, so a fresh run can read as NA for a few seconds.
  /** Reloads until the profile has data (Results is not NA); fails with the banner text if the error banner shows. */
  async waitForProfile({ timeout = 60000 } = {}) {
    const banner = this.page.locator(this.inspectorErrorBanner);
    let state;
    await expect
      .poll(
        async () => {
          if (await banner.isVisible()) return (state = 'error');
          if ((await this.statValue('Results')) !== 'NA') return (state = 'data');
          await this.page.reload();
          await this.waitForInspectorPage();
          return (state = 'NA');
        },
        { timeout, intervals: [3000], message: 'the inspector profile never loaded' },
      )
      .not.toBe('NA');
    if (state === 'error') throw new Error(`the inspector profile failed: ${((await banner.textContent()) || '').trim()}`);
    testLogger.info('Inspector profile loaded', { results: await this.statValue('Results') });
  }

  async expectStatValue(label, value) {
    await expect(this.statTile(label).locator(this.statValueClass).first()).toHaveText(value);
  }

  async expectEventRows() {
    await expect(this.page.locator(this.inspectorEventsTable).locator(this.tableRow).first()).toBeVisible({ timeout: 15000 });
  }

  viewQueryTrigger() {
    return this.statTile('View Query').locator('div').first();
  }

  async openViewQuery() {
    await this.viewQueryTrigger().click();
  }

  /** The tile has no disabled attribute; SearchJobInspector.vue marks it with cursor-not-allowed when the profile is empty. */
  async expectViewQueryDisabled() {
    await expect(this.viewQueryTrigger()).toHaveClass(/(^|\s)cursor-not-allowed(\s|$)/);
  }

  async expectSqlDrawerContains(...fragments) {
    const content = this.page.locator(this.sqlDrawer).locator(this.sqlContent);
    await expect(content).toBeVisible({ timeout: 15000 });
    for (const fragment of fragments) await expect(content).toContainText(fragment);
  }

  async expectCopySqlVisible() {
    await expect(this.page.locator(this.copySqlBtn)).toBeVisible();
  }

  /** Holds for `holdMs` and fails if the SQL drawer content appears at any point in that window. */
  async expectSqlDrawerStaysClosed({ holdMs = 2000 } = {}) {
    const opened = await this.page
      .locator(this.sqlContent)
      .waitFor({ state: 'attached', timeout: holdMs })
      .then(
        () => true,
        (error) => {
          if (error.name !== 'TimeoutError') throw error;
          return false;
        },
      );
    expect(opened, 'the SQL drawer opened from a disabled View Query').toBe(false);
  }

  async expectErrorBannerContains(text) {
    await expect(this.page.locator(this.inspectorErrorBanner)).toContainText(text, { timeout: 15000 });
  }

  async expectNoErrorBanner() {
    await expect(this.page.locator(this.inspectorErrorBanner)).toHaveCount(0);
  }

  async clickBack() {
    await this.page.locator(this.inspectorBackBtn).click();
  }
}

export default SearchJobInspectorPage;
