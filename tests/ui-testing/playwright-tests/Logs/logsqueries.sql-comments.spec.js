const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { ingestRows, waitForSearchable, deleteStreamOrFail } = require('../utils/auto-run-helpers.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');
const { uniqueSuffix } = require('../utils/unique-suffix.js');

const ORG = getOrgIdentifier() || 'default';
const STREAM = `lpf2u_sqlc_${uniqueSuffix()}`;
const ROWS = Array.from({ length: 10 }, (_, i) => ({
  method: i < 6 ? 'GET' : 'POST',
  level: i < 3 ? 'debug' : 'info',
  code: 200 + i,
}));
const count = (pred) => ROWS.filter(pred).length;

test.describe("SQL Queries with Inline Comments testcases", () => {
  test.describe.configure({ mode: 'serial' });
  let pm;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    await ingestRows(request, ORG, STREAM, ROWS.map((row, i) => ({ _timestamp: nowUs - 60e6 - i * 1e6, ...row })));
    await waitForSearchable(request, ORG, STREAM, ROWS.length);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    await pm.logsPage.openLogsWithSqlQuery(STREAM, `SELECT * FROM "${STREAM}"`, '15m');
  });

  /** Types `sql` into the editor as a user would, runs it, and returns the hit count of a 200 search. */
  const runTyped = async (sql) => {
    await pm.logsPage.setQueryEditorValue(sql);
    await pm.logsPage.waitForQueryEditorValue(sql.split('\n')[0]);
    const hits = await pm.logsPage.runQueryAndReadHitsCount();
    await pm.logsPage.expectNoQueryError('the commented query runs without an error');
    return hits;
  };

  test("should execute SQL query with single-line comment before SELECT without parser error", {
    tag: ['@sqlComments', '@all', '@logs', '@P0']
  }, async () => {
    const hits = await runTyped(
      `-- find the debug entries\nSELECT _timestamp, code, method FROM "${STREAM}" WHERE level = 'debug' ORDER BY _timestamp DESC`,
    );
    expect(hits).toBe(count((r) => r.level === 'debug'));
  });

  test("should execute SQL query with multiple comment lines before SELECT without parser error", {
    tag: ['@sqlComments', '@all', '@logs', '@P1']
  }, async () => {
    const hits = await runTyped(
      `-- find the POST entries\n-- returns all matching records\n-- author: QA team\nSELECT _timestamp, code, method FROM "${STREAM}" WHERE method = 'POST' ORDER BY _timestamp DESC`,
    );
    expect(hits).toBe(count((r) => r.method === 'POST'));
  });

  test("should execute SQL query with inline comment at end of a line without parser error", {
    tag: ['@sqlComments', '@all', '@logs', '@P1']
  }, async () => {
    // The WHERE on the next line must still apply: the comment ends at the newline.
    const hits = await runTyped(
      `SELECT _timestamp, code, method FROM "${STREAM}" -- fetch recent logs\nWHERE method = 'GET' ORDER BY _timestamp DESC`,
    );
    expect(hits).toBe(count((r) => r.method === 'GET'));
  });

  test("should execute SQL query with comment in the middle of multi-line SQL without parser error", {
    tag: ['@sqlComments', '@all', '@logs', '@P1']
  }, async () => {
    const hits = await runTyped(
      `SELECT _timestamp, code, method\n-- select from the test stream\nFROM "${STREAM}"\nWHERE level = 'debug'\nORDER BY _timestamp DESC`,
    );
    expect(hits).toBe(count((r) => r.level === 'debug'));
  });

  test("should execute SQL query with comment and WHERE clause using str_match without parser error", {
    tag: ['@sqlComments', '@all', '@logs', '@P1']
  }, async () => {
    const hits = await runTyped(
      `-- find entries matching method pattern\nSELECT _timestamp, code, method FROM "${STREAM}"\nWHERE str_match_ignore_case(method, 'pos')\nORDER BY _timestamp DESC`,
    );
    expect(hits).toBe(count((r) => r.method === 'POST'));
  });
});
