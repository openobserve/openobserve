// tracesQueryFailure-ent.spec.js
// Troubleshoot this query on a failed Traces run; the AI assistant exists only on an ENT server with an agent target.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const {
  hexId,
  otlpSpan,
  uniqueTraceStream,
  ingestSpansAndWait,
  deleteTraceStream,
  corsHeaders,
} = require('../../pages/tracesPages/tracesFixtures.js');

test.describe('Traces query failure display', () => {
  const stream = uniqueTraceStream('qfail_ai');
  let pm;

  test.beforeAll(async ({ playwright }) => {
    test.setTimeout(180000);
    const nowNs = BigInt(Date.now()) * 1000000n;
    const request = await playwright.request.newContext();
    const span = otlpSpan({ traceId: hexId(16), name: 'POST /reserve', nowNs, agoMs: 60000, durationNs: 20000000 });
    await ingestSpansAndWait(request, stream, { 'svc-cart': [span] });
    await request.dispose();
  });

  test.afterAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    await deleteTraceStream(request, stream);
    await request.dispose();
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    pm = new PageManager(page);
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test('P2: AC-14 Troubleshoot this query sends the error and its detail to the assistant', {
    tag: ['@tracesQueryFailure', '@traces', '@P2', '@all'],
  }, async ({ page }) => {
    const SUM_SQL = `SELECT service_name, sum(operation_name) AS n FROM "${stream}" GROUP BY service_name`;
    let aiBody = null;
    await page.route(/\/ai\/chat_stream/, async (route) => {
      aiBody = route.request().postData() ?? '';
      await route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream', ...corsHeaders(route.request()) }, body: 'data: [[DONE]]\n\n' });
    });
    await navigateToBase(page);
    await pm.tracesPage.openSpansTab(stream);
    await pm.tracesPage.runSqlQuery(SUM_SQL);
    await expect(pm.tracesPage.getSqlErrorState()).toBeVisible({ timeout: 20000 });
    await pm.tracesPage.getQueryErrorTroubleshootDoor().click();

    await expect.poll(() => aiBody, { timeout: 20000 }).not.toBeNull();
    expect(aiBody).toContain('sum(operation_name)');
    expect(aiBody).not.toContain('ran successfully but returned no results');
  });
});
