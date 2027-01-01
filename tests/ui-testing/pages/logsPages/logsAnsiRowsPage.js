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

// Page object for how the Logs results list renders ANSI colour codes in a log row.

import { expect } from '@playwright/test';

const b64 = (text) =>
  Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '.');

const ESC = '\u001b';

export class LogsAnsiRowsPage {
  constructor(page) {
    this.page = page;

    this.rows = '[data-test^="o2-table-row-"]';
    this.sourceCell = '[data-test="o2-table-cell-source"]';
    this.logLine = '.log-cell-html';
    this.severityText = '[data-test="log-row-severity-sr"]';
    this.wrapButton = '[data-test="logs-search-result-wrap-table-content-btn"]';
    this.detailDialog = '[data-test="logs-search-result-detail-dialog"]';
    this.detailJson = '[data-test="log-detail-json-content"]';
    this.detailJsonTab = '[data-test="log-detail-json-tab"]';
    this.editor = '[data-test="logs-search-bar-query-editor"] .monaco-editor';
  }

  /** Rows for the stream: the newest carries ANSI codes in `body` and in `colored`, the older one is plain. */
  static buildRows({ baseUs, service }) {
    return [
      {
        _timestamp: baseUs,
        service: `${service}-ansi`,
        body: `${ESC}[32m[Nest]${ESC}[39m  ${ESC}[31mERROR${ESC}[39m   boot failed`,
        colored: `${ESC}[33mwarn-text${ESC}[39m`,
      },
      { _timestamp: baseUs - 60e6, service: `${service}-plain`, body: 'plain body line' },
    ];
  }

  /** Opens the Logs page on the stream with SELECT * in the last hour. */
  async open({ org, stream }) {
    const sql = `SELECT * FROM "${stream}" ORDER BY _timestamp DESC`;
    await this.page.goto(
      `/web/logs?org_identifier=${org}&stream=${stream}&stream_type=logs&period=1h&refresh=0` +
        `&sql_mode=true&quick_mode=false&show_histogram=false&query=${b64(sql)}`,
    );
    await this.page.locator(this.editor).first().waitFor({ timeout: 60000 });
  }

  row(text) {
    return this.page.locator(this.rows).filter({ hasText: text }).first();
  }

  async expectRowsLoaded(serviceFragments) {
    for (const fragment of serviceFragments) {
      await expect(this.row(fragment)).toBeVisible({ timeout: 60000 });
    }
  }

  /** The ANSI row's source cell reads as a log line: colours applied, no code fragments, no JSON. */
  async expectColouredLogLine(row) {
    const cell = row.locator(this.sourceCell);
    await expect(cell).toContainText('[Nest]');
    await expect(cell).toContainText('boot failed');
    await expect(cell).not.toContainText('[32m');
    await expect(cell).not.toContainText('[39m');
    await expect(cell).not.toContainText('"body"');
    await expect(cell.locator(this.logLine)).not.toContainText('service');
    const green = cell.locator('.text-log-ansi-green', { hasText: '[Nest]' });
    const red = cell.locator('.text-log-ansi-red', { hasText: 'ERROR' });
    await expect(green).toBeVisible();
    await expect(red).toBeVisible();
    const colourOf = (locator) => locator.evaluate((el) => getComputedStyle(el).color);
    expect(await colourOf(green)).not.toBe(await colourOf(red));
  }

  /** Runs of spaces survive: the log line keeps its double space and uses a pre white-space mode. */
  async expectSpacesKept(row, whiteSpace) {
    const line = row.locator(this.sourceCell).locator(this.logLine);
    await expect(line).toHaveCSS('white-space', whiteSpace);
    expect(await line.evaluate((el) => el.textContent)).toContain('[Nest]  ERROR   boot failed');
  }

  async toggleWrap() {
    await this.page.locator(this.wrapButton).click();
  }

  /** A record without ANSI codes keeps the JSON view of the whole record. */
  async expectJsonRecord(row, serviceValue) {
    const cell = row.locator(this.sourceCell);
    await expect(cell).toContainText('body');
    await expect(cell).toContainText('service');
    await expect(cell).toContainText(serviceValue);
    await expect(cell.locator('[class*="text-log-ansi"]')).toHaveCount(0);
  }

  async expectInferredSeverity(row, level) {
    await expect(row.locator(this.severityText)).toHaveText(new RegExp(`Severity ${level}, inferred`, 'i'));
  }

  async openDetails(row) {
    await row.locator(this.sourceCell).click();
    await this.page.locator(this.detailDialog).waitFor({ timeout: 15000 });
  }

  /** The expanded record still lists every field, with the raw body. */
  async expectDetailsListEveryField(serviceValue) {
    await this.page.locator(this.detailJsonTab).click();
    const json = this.page.locator(this.detailJson);
    await expect(json).toContainText('service');
    await expect(json).toContainText(serviceValue);
    await expect(json).toContainText('colored');
    await expect(json).toContainText('body');
  }
}
