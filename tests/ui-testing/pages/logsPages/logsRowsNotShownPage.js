// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

// Page object for the "rows not shown" chip and the empty-page text on the Logs results.

import { expect } from '@playwright/test';
import { getAuthHeaders } from '../../playwright-tests/utils/cloud-auth.js';

const b64 = (text) =>
  Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '.');

export class LogsRowsNotShownPage {
  constructor(page) {
    this.page = page;

    this.hiddenRowsChip = '[data-test="logs-result-hidden-rows-chip"]';
    this.emptyPage = '[data-test="logs-search-result-empty-page"]';
    this.title = '[data-test="logs-search-result-title"]';
    this.table = '[data-test="logs-search-result-logs-table"]';
    this.editor = '[data-test="logs-search-bar-query-editor"] .monaco-editor';
  }

  /** Rows for the drop test: every fourth one has keep=no, which the VRL aborts. */
  static buildDropRows({ total, baseUs }) {
    return Array.from({ length: total }, (_, i) => ({
      _timestamp: baseUs + i * 1e6,
      keep: i % 4 === 0 ? 'no' : 'yes',
      message: `rn-${i}`,
    }));
  }

  /** Total rows the server holds for the stream in the last hour. */
  static async countRows(request, org, stream) {
    const now = Date.now() * 1000;
    const response = await request.post(`${process.env.ZO_BASE_URL}/api/${org}/_search?type=logs`, {
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      data: {
        query: {
          sql: `SELECT * FROM "${stream}"`,
          start_time: now - 3600e6,
          end_time: now,
          from: 0,
          size: 0,
          track_total_hits: true,
        },
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
    return Number((await response.json()).hits?.[0]?.zo_sql_num ?? 0);
  }

  /** Opens the Logs page on a stream with the SQL and optional VRL given in the URL. */
  async open({ org, stream, sql, vrl }) {
    const fn = vrl ? `&fn_editor=true&functionContent=${b64(vrl)}` : '';
    await this.page.goto(
      `/web/logs?org_identifier=${org}&stream=${stream}&stream_type=logs&period=1h&refresh=0` +
        `&sql_mode=true&quick_mode=false&show_histogram=false&query=${b64(sql)}${fn}`,
    );
    await this.page.locator(this.editor).first().waitFor({ timeout: 60000 });
  }

  /**
   * Reports `nullRows` of the page as all-NULL in its first partition; the server keeps
   * `_timestamp` in every row, so no real query returns an all-NULL row.
   */
  async reportNullRows({ nullRows, hideHits }) {
    await this.page.route('**/_search_stream?*', async (route) => {
      const request = route.request();
      const body = JSON.parse(request.postData() || '{}');
      const query = body.query || body;
      if (request.url().includes('is_ui_histogram') || !(query.size > 0)) return route.fallback();

      let reported = false;
      const response = await route.fetch();
      const real = await response.text();
      const blocks = real.split('\n\n').map((block) => {
        const at = block.indexOf('data: ');
        if (block.startsWith('event: search_response_metadata') && (hideHits || !reported)) {
          reported = true;
          const data = JSON.parse(block.slice(at + 6));
          const kept = hideHits ? 0 : data.results.total;
          if (hideHits) data.results.total = 0;
          data.results.fetched_rows = kept + nullRows;
          data.results.null_rows = nullRows;
          return `event: search_response_metadata\ndata: ${JSON.stringify(data)}`;
        }
        if (hideHits && block.startsWith('event: search_response_hits')) {
          const data = JSON.parse(block.slice(at + 6));
          data.hits = [];
          return `event: search_response_hits\ndata: ${JSON.stringify(data)}`;
        }
        return block;
      });
      return route.fulfill({ response, body: blocks.join('\n\n') });
    });
  }

  /** The reasons ride in the chip's screen-reader text, so one locator checks the label and them. */
  async expectChip(label, reason) {
    const chip = this.page.locator(this.hiddenRowsChip);
    const exact = new RegExp(`(^|\\D)${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
    await expect(chip).toContainText(exact, { timeout: 60000 });
    await expect(chip).toContainText(reason);
  }

  async expectNoChip() {
    await expect(this.page.locator(this.title)).toHaveAttribute('data-search-state', 'complete', { timeout: 60000 });
    await expect(this.page.locator(`${this.table} [data-test="o2-table-row-0"]`)).toBeVisible({ timeout: 60000 });
    await expect(this.page.locator(this.hiddenRowsChip)).toHaveCount(0);
  }

  async expectEmptyPageText(text) {
    await expect(this.page.locator(this.emptyPage)).toContainText(text, {
      timeout: 60000,
    });
  }
}
