const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { ingestTestData } = require('../../utils/data-ingestion.js');
const { getOrgIdentifier } = require('../../utils/cloud-auth.js');

const ORG = getOrgIdentifier() || 'default';
const STREAM = 'e2e_automate';

const logsUrl = (stream) =>
  `/web/logs?org_identifier=${ORG}${stream ? `&stream=${stream}&stream_type=logs` : ''}` +
  '&period=15m&refresh=0&sql_mode=false&quick_mode=false&show_histogram=false';

// The placeholder types its examples once and rests on the last; a later change has to start a new pass.
test.describe('Logs query placeholder types its examples again', () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    await ingestTestData(page);
    pm = new PageManager(page);
    await pm.logsPage.recordQueryPlaceholder();
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test('after a stream is picked once the no-stream hint has rested', {
    tag: ['@P1', '@regression', '@logsRegression', '@logsQueryPlaceholder'],
  }, async ({ page }) => {
    await page.goto(logsUrl());
    const before = await pm.logsPage.takeQueryPlaceholderExamples();
    testLogger.info('Placeholder before a stream is picked', { before });

    await pm.logsPage.selectStream(STREAM, 5, 0, true);
    const after = await pm.logsPage.takeQueryPlaceholderExamples();
    testLogger.info('Placeholder after the stream is picked', { after });

    expect(after.length, 'the picked stream\'s examples must be typed, not only its last one shown').toBeGreaterThanOrEqual(2);
  });

  test('after a query is written and erased once the examples have rested', {
    tag: ['@P1', '@regression', '@logsRegression', '@logsQueryPlaceholder'],
  }, async ({ page }) => {
    await page.goto(logsUrl(STREAM));
    await pm.logsPage.waitForStreamFieldsLoaded('kubernetes_pod_name');
    const first = await pm.logsPage.takeQueryPlaceholderExamples();
    expect(first.length, 'Precondition: the examples are typed on page load').toBeGreaterThanOrEqual(2);

    await pm.logsPage.clickQueryEditor();
    await pm.logsPage.typeInQueryEditor('abc');
    await pm.logsPage.clearQueryEditor();
    await pm.logsPage.leaveQueryEditor();
    const again = await pm.logsPage.takeQueryPlaceholderExamples();
    testLogger.info('Placeholder after the query was erased', { again });

    expect(again.length, 'the examples must be typed again, not frozen on the last one').toBeGreaterThanOrEqual(2);
  });
});
