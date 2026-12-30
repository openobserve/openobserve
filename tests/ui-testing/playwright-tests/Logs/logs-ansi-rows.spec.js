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
const { ingestRows, deleteStreamOrFail, waitForSearchable } = require('../utils/auto-run-helpers.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');
const PageManager = require('../../pages/page-manager.js');
const { LogsAnsiRowsPage } = require('../../pages/logsPages/logsAnsiRowsPage.js');

const ORG = getOrgIdentifier() || 'default';
const SUFFIX = Math.random().toString(36).slice(2, 7);
const STREAM = `e2e_ansi_rows_${SUFFIX}`;
const SERVICE = `svc${SUFFIX}`;
const ANSI_SERVICE = `${SERVICE}-ansi`;
const PLAIN_SERVICE = `${SERVICE}-plain`;

test.describe.configure({ mode: 'serial' });

test.describe('Logs rows render ANSI colour codes', { tag: ['@all', '@logs', '@logsAnsiRows'] }, () => {
  test.beforeAll(async ({ request }) => {
    const rows = LogsAnsiRowsPage.buildRows({ baseUs: (Date.now() - 10 * 60 * 1000) * 1000, service: SERVICE });
    await ingestRows(request, ORG, STREAM, rows);
    await waitForSearchable(request, ORG, STREAM, rows.length);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
  });

  test.beforeEach(async ({ page }) => {
    await navigateToBase(page);
    const ansi = new LogsAnsiRowsPage(page);
    await ansi.open({ org: ORG, stream: STREAM });
    await ansi.expectRowsLoaded([PLAIN_SERVICE, 'ERROR']);
  });

  test('a body with ANSI codes shows as a coloured log line with spaces kept', async ({ page }) => {
    const ansi = new LogsAnsiRowsPage(page);
    const row = ansi.row('ERROR');
    await ansi.expectColouredLogLine(row);
    await ansi.expectSpacesKept(row, 'pre');
    await ansi.toggleWrap();
    await ansi.expectSpacesKept(row, 'pre-wrap');
  });

  test('a record without ANSI codes keeps the JSON view', async ({ page }) => {
    const ansi = new LogsAnsiRowsPage(page);
    await ansi.expectJsonRecord(ansi.row(PLAIN_SERVICE), PLAIN_SERVICE);
  });

  test('severity is read through the ANSI codes of the body', async ({ page }) => {
    const ansi = new LogsAnsiRowsPage(page);
    await ansi.expectInferredSeverity(ansi.row('ERROR'), 'error');
  });

  test('expanding the row still lists every field', async ({ page }) => {
    const ansi = new LogsAnsiRowsPage(page);
    await ansi.openDetails(ansi.row('ERROR'));
    await ansi.expectDetailsListEveryField(ANSI_SERVICE);
  });

  test('copying an ANSI field gives plain text and the source column copies the record', async ({ page }) => {
    const pm = new PageManager(page);
    const record = await pm.logsPage.copyCellValueFromHoverActions('source', 0);
    expect(record).toContain(ANSI_SERVICE);
    expect(record).toContain('"body"');

    await pm.logsPage.clickAddFieldToTableButton('colored');
    await pm.logsPage.expectFieldInTableHeader('colored');

    expect(await pm.logsPage.copyCellValueFromHoverActions('colored', 0)).toBe('warn-text');
    expect(await pm.logsPage.copyCellValueFromContextMenu('colored', 0)).toBe('warn-text');
  });
});
