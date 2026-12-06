const { expect } = require('@playwright/test');

class LogsActionsPage {
  constructor(page) {
    this.page = page;
    this.backToLogsBtn = '[data-test="log-search-index-list-back-to-logs-btn"]';
    this.streamSelectTrigger = '[data-test="log-search-index-list-select-stream-trigger"]';
    this.customRangeDownloadItem = '[data-test="logs-search-bar-download-custom-range-btn"]';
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

  logsUrlParams() {
    const params = new URL(this.page.url()).searchParams;
    return { streamType: params.get('stream_type'), stream: params.get('stream') };
  }
}

module.exports = { LogsActionsPage };
