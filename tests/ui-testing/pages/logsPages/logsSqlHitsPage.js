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

import { expect } from '@playwright/test';

import { classifySearch, decodeSearchSql } from '../../playwright-tests/utils/auto-run-helpers.js';

/** The hits of every `search_response_hits` event in a `_search_stream` body. */
export function parseStreamHits(text) {
  const hits = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const event = /^event: (.+)$/m.exec(block);
    const data = /^data: (.*)$/m.exec(block);
    if (event?.[1].trim() !== 'search_response_hits' || !data) continue;
    hits.push(...(JSON.parse(data[1])?.results?.hits ?? []));
  }
  return hits;
}

/** True when `hit` carries no value in any of `columns`; a missing key, null and "" all count as empty. */
export function isEmptyHit(hit, columns) {
  return columns.every((column) => hit[column] === null || hit[column] === undefined || hit[column] === '');
}

export class LogsSqlHitsPage {
  constructor(page, logsPage) {
    this.page = page;
    this.logsPage = logsPage;
    this.resultRows = '[data-test="logs-search-result-logs-table"] tbody tr[data-test^="o2-table-row-"]';
  }

  /** Opens Logs in SQL mode on `stream`, runs `sql`, and resolves to the hits of the search it sent. */
  async runSql(stream, sql, sqlPattern) {
    const sent = this.page.waitForResponse(
      (res) => {
        const request = res.request();
        if (classifySearch(request) !== 'hits') return false;
        let body;
        try {
          body = request.postDataJSON();
        } catch {
          return false;
        }
        return sqlPattern.test(decodeSearchSql(body));
      },
      { timeout: 60000 },
    );
    await this.logsPage.openLogsWithParams(stream, {
      period: '15m',
      sql_mode: 'true',
      quick_mode: 'false',
      query: Buffer.from(sql, 'utf8').toString('base64'),
    });
    await this.logsPage.runQueryAndWaitForResults();
    const response = await sent;
    const text = await response.text();
    expect(response.status(), `the search for ${sql} answered`).toBe(200);
    expect(text, `the search for ${sql} streamed no error`).not.toMatch(/^event: error/m);
    return parseStreamHits(text);
  }

  async expectResultRowCount(count) {
    await expect(this.page.locator(this.resultRows), `the result table holds ${count} rows`).toHaveCount(count, {
      timeout: 30000,
    });
  }
}
