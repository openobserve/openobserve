const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { isCloudEnvironment } = require('../../pages/cloudPages/cloud-env.js');

test.describe("Settings Query Management Redirect testcases", () => {
  test.describe.configure({ mode: 'parallel' });
  let pm;
  const orgId = process.env['ORGNAME'] || 'default';

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    testLogger.info('Test setup completed');
  });

  test("redirects Query Management back to General Settings outside the meta org (enterprise)", {
    tag: ['@query-management-redirect', '@all', '@enterprise', '@P1']
  }, async ({ page }) => {
    // PR #14803 (#12791): query_management is meta-org-only; on a non-meta org the guard redirects to General.
    await pm.queryManagementPage.navigateToQueryManagement(orgId);
    await pm.queryManagementPage.expectGeneralPageTitleVisible();
  });

  test("expands and collapses a user's queries in place on every click (enterprise)", {
    tag: ['@query-management-drill-through', '@all', '@enterprise', '@P2']
  }, async ({ page }) => {
    test.skip(isCloudEnvironment(), 'Running Queries lives in _meta, which cloud test users cannot enter');
    // o2-enterprise#2876 broke repeat clicks on a user; each click must still toggle its queries in place.
    const email = 'drill.user@example.com';
    const now = Date.now() * 1000;
    const runningQuery = (traceId, userId) => ({
      trace_id: traceId,
      user_id: userId,
      org_id: '_meta',
      search_type: 'dashboards',
      created_at: now - 5000000,
      started_at: now - 5000000,
      status: 'running',
      work_group: 'default',
      stream_type: 'logs',
      query: { start_time: now - 60000000, end_time: now, sql: 'SELECT 1' },
      scan_stats: { files: 1, records: 1, original_size: 1, compressed_size: 1 },
      search_event_context: { folder_name: 'f', dashboard_name: 'd' },
    });
    await pm.queryManagementPage.stubRunningQueries('_meta', [
      runningQuery('trace-a', email),
      runningQuery('trace-b', email),
      runningQuery('trace-c', 'other.user@example.com'),
    ]);

    await pm.queryManagementPage.navigateToRunningQueries('_meta');

    for (const round of [1, 2, 3]) {
      testLogger.info(`Expand round ${round}`);
      await pm.queryManagementPage.toggleUserQueries(email);
      await pm.queryManagementPage.expectUserQueriesExpanded(2);

      await pm.queryManagementPage.toggleUserQueries(email);
      await pm.queryManagementPage.expectUserQueriesCollapsed();
    }
  });
});
