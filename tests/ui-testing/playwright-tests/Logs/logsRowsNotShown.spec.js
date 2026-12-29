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

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const { ingestRows, deleteStreamOrFail } = require('../utils/auto-run-helpers.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');
const { LogsRowsNotShownPage } = require('../../pages/logsPages/logsRowsNotShownPage.js');

const ORG = getOrgIdentifier() || 'default';
const SUFFIX = Math.random().toString(36).slice(2, 7);
const DROP_STREAM = `e2e_rows_dropped_${SUFFIX}`;
const BASE_US = (Date.now() - 10 * 60 * 1000) * 1000;
const PAGE_SIZE = 50;
const DROP_TOTAL = 120;

test.describe.configure({ mode: 'serial' });

test.describe('Logs says how many rows of a page are not shown', () => {
  test.beforeAll(async ({ request }) => {
    await ingestRows(
      request,
      ORG,
      DROP_STREAM,
      LogsRowsNotShownPage.buildDropRows({
        total: DROP_TOTAL,
        baseUs: BASE_US,
      }),
    );
    await expect
      .poll(() => LogsRowsNotShownPage.countRows(request, ORG, DROP_STREAM), {
        timeout: 120000,
      })
      .toBe(DROP_TOTAL);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, DROP_STREAM);
  });

  test.beforeEach(async ({ page }) => {
    await navigateToBase(page);
  });

  test('A VRL that drops rows adds a chip with the count and the reason', async ({ page }) => {
    const rows = new LogsRowsNotShownPage(page);
    await rows.open({
      org: ORG,
      stream: DROP_STREAM,
      sql: `SELECT * FROM "${DROP_STREAM}" ORDER BY _timestamp DESC`,
      vrl: 'if .keep == "no" { abort }',
    });

    // Page 1 holds the newest 50 rows, of which every fourth one is dropped.
    const droppedOnPage1 = Array.from({ length: PAGE_SIZE }, (_, k) => DROP_TOTAL - 1 - k).filter(
      (i) => i % 4 === 0,
    ).length;
    await rows.expectChip(
      `${droppedOnPage1} rows not shown`,
      `${droppedOnPage1} rows were dropped by the VRL function`,
    );
  });

  test('A page of only all-NULL rows says so', async ({ page }) => {
    const rows = new LogsRowsNotShownPage(page);
    await rows.reportNullRows({ nullRows: PAGE_SIZE, hideHits: true });
    await rows.open({
      org: ORG,
      stream: DROP_STREAM,
      sql: `SELECT * FROM "${DROP_STREAM}" ORDER BY _timestamp DESC`,
    });
    await rows.expectEmptyPageText('Every row on this page had only NULL values.');
  });

  test('A page with some all-NULL rows counts them in the chip', async ({ page }) => {
    const rows = new LogsRowsNotShownPage(page);
    await rows.reportNullRows({ nullRows: 10, hideHits: false });
    await rows.open({
      org: ORG,
      stream: DROP_STREAM,
      sql: `SELECT * FROM "${DROP_STREAM}" ORDER BY _timestamp DESC`,
    });
    await rows.expectChip('10 rows not shown', '10 rows had only NULL values');
  });

  test('A query without a VRL or NULL rows shows no chip', async ({ page }) => {
    const rows = new LogsRowsNotShownPage(page);
    await rows.open({
      org: ORG,
      stream: DROP_STREAM,
      sql: `SELECT * FROM "${DROP_STREAM}" ORDER BY _timestamp DESC`,
    });
    await rows.expectNoChip();
  });
});
