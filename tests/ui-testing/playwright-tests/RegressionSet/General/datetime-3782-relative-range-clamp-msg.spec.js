const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { QueryLimitToastPage } = require('../../../pages/generalPages/queryLimitToastPage.js');
const {
  uniqueTraceStream,
  ingestSpansAndWait,
  deleteTraceStream,
} = require('../../../pages/tracesPages/tracesFixtures.js');

const LIMIT_HOURS = 1;
const MINUTE_US = 60 * 1e6;
const RUN = Date.now().toString(36);

test.describe('Relative range cut by a stream query limit says why (#3782)', () => {
  // The limited streams are created once and shared, so the tests run in order on one worker.
  test.describe.configure({ mode: 'serial' });
  const logsFree = `e2e_clamp_free_${RUN}`;
  const logsLimited = `e2e_clamp_lim_${RUN}`;
  const tracesFree = uniqueTraceStream('clamp_free');
  const tracesLimited = uniqueTraceStream('clamp_lim');
  let pm;
  let toast;

  test.beforeAll(async ({ browser, playwright }) => {
    test.setTimeout(240000);
    const org = process.env.ORGNAME || 'default';
    const nowUs = Math.floor(Date.now() / 60000) * MINUTE_US;
    const rows = Array.from({ length: 6 }, (_, k) => ({ _timestamp: nowUs - (2 + k) * MINUTE_US, seq: k }));
    const request = await playwright.request.newContext();
    const nowNs = BigInt(Date.now()) * 1000000n;
    await ingestSpansAndWait(request, tracesFree, { 'svc-free': QueryLimitToastPage.spansFor(nowNs) });
    await ingestSpansAndWait(request, tracesLimited, { 'svc-limited': QueryLimitToastPage.spansFor(nowNs) });
    await request.dispose();

    const page = await browser.newPage();
    try {
      const seed = new PageManager(page);
      for (const stream of [logsFree, logsLimited]) {
        await seed.logsPage.ingestLogs(org, stream, rows);
        await seed.logsPage.waitForStreamRowCount(org, stream, rows.length);
      }
      await seed.logsPage.setStreamMaxQueryRangeViaApi(logsLimited, LIMIT_HOURS);
      await seed.logsPage.setStreamMaxQueryRangeViaApi(tracesLimited, LIMIT_HOURS, 'traces');
    } finally {
      await page.close();
    }
  });

  test.afterAll(async ({ browser, playwright }) => {
    const request = await playwright.request.newContext();
    await deleteTraceStream(request, tracesFree).catch(() => {});
    await deleteTraceStream(request, tracesLimited).catch(() => {});
    await request.dispose();

    const page = await browser.newPage();
    try {
      const cleanup = new PageManager(page);
      await cleanup.logsPage.setStreamMaxQueryRangeViaApi(logsLimited, 0).catch(() => {});
      await cleanup.logsPage.setStreamMaxQueryRangeViaApi(tracesLimited, 0, 'traces').catch(() => {});
      await cleanup.logsPage.deleteStream(logsFree);
      await cleanup.logsPage.deleteStream(logsLimited);
    } finally {
      await page.close();
    }
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    toast = new QueryLimitToastPage(page);
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test.describe('Logs', () => {
    test('P1: opening a stream limited to 1 hour on Past 6 Hours warns once and shows Past 1 Hour', {
      tag: ['@bug-3782', '@P1', '@regression', '@datetime-picker', '@logs'],
    }, async ({ page }) => {
      await pm.logsPage.openLogsWithParams(logsLimited, { period: '6h' });

      await toast.expectOneLimitToast();
      await expect(pm.dateTimePickerPage.triggerBtn).toContainText('Past 1 Hour', { timeout: 20000 });
    });

    test('P1: switching to a limited stream while on Past 6 Hours warns once and shows Past 1 Hour', {
      tag: ['@bug-3782', '@P1', '@regression', '@datetime-picker', '@logs'],
    }, async ({ page }) => {
      await pm.logsPage.openLogsWithParams(logsFree, { period: '6h' });
      await expect(pm.dateTimePickerPage.triggerBtn).toContainText('Past 6 Hours', { timeout: 20000 });
      await toast.expectNoLimitToast();

      await toast.armWarningRecorder();
      await pm.logsPage.selectStream(logsLimited, 5, 0, true);

      await toast.expectRecordedOneLimitToast();
      await expect(pm.dateTimePickerPage.triggerBtn).toContainText('Past 1 Hour', { timeout: 20000 });
    });

    test('P2: a relative range within the limit keeps its label and shows no limit toast', {
      tag: ['@bug-3782', '@P2', '@regression', '@datetime-picker', '@logs'],
    }, async ({ page }) => {
      await pm.logsPage.openLogsWithParams(logsLimited, { period: '15m' });

      // A preset past the limit rendering disabled shows the stream's limit has been applied.
      await pm.dateTimePickerPage.openPicker();
      await pm.dateTimePickerPage.expectPresetDisabled('2-h');
      await pm.dateTimePickerPage.closePickerWithEscape();

      await expect(pm.dateTimePickerPage.triggerBtn).toContainText('Past 15 Minutes');
      await toast.expectNoLimitToast();
    });
  });

  test.describe('Traces', () => {
    test('P1: opening a stream limited to 1 hour on Past 6 Hours warns once and shows Past 1 Hour', {
      tag: ['@bug-3782', '@P1', '@regression', '@datetime-picker', '@traces'],
    }, async ({ page }) => {
      await pm.tracesPage.openSpansTab(tracesLimited, '6h');

      await toast.expectOneLimitToast();
      await expect(pm.tracesPage.getDateTimeButton()).toContainText('Past 1 Hour', { timeout: 20000 });
    });

    test('P1: switching to a limited stream while on Past 6 Hours warns once and shows Past 1 Hour', {
      tag: ['@bug-3782', '@P1', '@regression', '@datetime-picker', '@traces'],
    }, async ({ page }) => {
      await pm.tracesPage.openSpansTab(tracesFree, '6h');
      await expect(pm.tracesPage.getDateTimeButton()).toContainText('Past 6 Hours');
      await toast.expectNoLimitToast();

      await toast.armWarningRecorder();
      await pm.tracesPage.selectTraceStream(tracesLimited);

      await toast.expectRecordedOneLimitToast();
      await expect(pm.tracesPage.getDateTimeButton()).toContainText('Past 1 Hour', { timeout: 20000 });
    });

    test('P2: a relative range within the limit keeps its label and shows no limit toast', {
      tag: ['@bug-3782', '@P2', '@regression', '@datetime-picker', '@traces'],
    }, async ({ page }) => {
      await pm.tracesPage.openSpansTab(tracesLimited, '15m');

      // A preset past the limit rendering disabled shows the stream's limit has been applied.
      await pm.dateTimePickerPage.openPicker();
      await pm.dateTimePickerPage.expectPresetDisabled('2-h');
      await pm.dateTimePickerPage.closePickerWithEscape();

      await expect(pm.tracesPage.getDateTimeButton()).toContainText('Past 15 Minutes');
      await toast.expectNoLimitToast();
    });
  });
});
