const { expect } = require('@playwright/test');
const { getAuthHeaders, getOrgIdentifier } = require('../../playwright-tests/utils/cloud-auth.js');
const { ingestBase } = require('../../playwright-tests/utils/ingest-url.js');

const apiBase = () => (process.env.INGESTION_URL || process.env.ZO_BASE_URL).replace(/\/$/, '');
const org = () => getOrgIdentifier() || 'default';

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

  /** The SQL of a search body, decoded when it was sent as url-safe base64. */
  static decodeSearchSql(body) {
    const sql = body?.query?.sql ?? '';
    if (body?.encoding !== 'base64') return sql;
    return Buffer.from(sql.replace(/-/g, '+').replace(/_/g, '/').replace(/\./g, '='), 'base64').toString('utf8');
  }

  /** The `column` value of every data row in a downloaded CSV; a naive split, so no field may hold a comma. */
  static columnOfCsv(text, column) {
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
    const header = lines[0].split(',').map((h) => h.replace(/"/g, ''));
    const col = header.indexOf(column);
    expect(col, `the CSV has a ${column} column: ${lines[0]}`).toBeGreaterThanOrEqual(0);
    return lines.slice(1).map((l) => l.split(',')[col].replace(/"/g, ''));
  }

  /** Ingests gauge samples `[{ ts, value, ...labels }]` into the metric `name`. */
  static async ingestMetricSamples(request, name, samples) {
    const res = await request.post(`${ingestBase(apiBase())}/api/${org()}/ingest/metrics/_json`, {
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      data: samples.map(({ ts, value, ...labels }) => ({
        __name__: name,
        __type__: 'gauge',
        _timestamp: ts,
        value,
        ...labels,
      })),
    });
    if (!res.ok()) throw new Error(`metrics ingest failed: ${res.status()} ${await res.text()}`);
  }

  logsUrlParams() {
    const params = new URL(this.page.url()).searchParams;
    return { streamType: params.get('stream_type'), stream: params.get('stream') };
  }
}

module.exports = { LogsActionsPage };
