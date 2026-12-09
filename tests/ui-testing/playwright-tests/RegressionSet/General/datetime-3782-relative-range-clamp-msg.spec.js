const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { getAuthHeaders } = require('../../utils/cloud-auth.js');
const { orgId } = require('../../utils/traces-api.js');
const {
  hexId,
  otlpAttr,
  otlpSpan,
  uniqueTraceStream,
  ingestSpansAndWait,
  deleteTraceStream,
} = require('../../../pages/tracesPages/tracesFixtures.js');

const LIMIT_HOURS = 1;
// The picker and the Traces page word a cut the same way, so a repeat collapses into one toast.
const LIMIT_TEXT = /exceeds the 1-hour limit/;
const MINUTE_US = 60 * 1e6;
const RUN = Date.now().toString(36);
const apiBase = () =>
  (process.env.INGESTION_URL || process.env.ZO_BASE_URL || '').replace(/\/+$/, '');

// An OToast carries its variant and message as attributes; a repeat of an open toast adds a count badge instead of a second toast.
const limitToasts = (page) =>
  page.locator('[data-test-variant="warning"]').filter({ hasText: LIMIT_TEXT });
const duplicateBadges = (page) => page.locator('[data-test^="o-toast-count-"]');

async function expectOneLimitToast(page) {
  await expect(limitToasts(page)).toHaveCount(1, { timeout: 20000 });
  await expect(duplicateBadges(page)).toHaveCount(0);
  // A second warning with different wording would not match the limit text, so count them all.
  await expect(page.locator('[data-test-variant="warning"]')).toHaveCount(1);
}

// The stream pickers press Escape, which closes an open toast, so a fast backend's toast can be gone before an after-the-fact assertion.
async function armWarningRecorder(page) {
  await page.evaluate(() => {
    const els = [];
    window.__warnings = [];
    window.__warningBadges = 0;
    const scan = () => {
      document.querySelectorAll('[data-test-variant="warning"]').forEach((el) => {
        let i = els.indexOf(el);
        if (i < 0) i = els.push(el) - 1;
        window.__warnings[i] = el.textContent || '';
      });
      window.__warningBadges = Math.max(
        window.__warningBadges,
        document.querySelectorAll('[data-test^="o-toast-count-"]').length,
      );
    };
    new MutationObserver(scan).observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    scan();
  });
}

async function expectRecordedOneLimitToast(page) {
  await expect
    .poll(() => page.evaluate(() => window.__warnings.filter(Boolean).length), { timeout: 20000 })
    .toBe(1);
  const warnings = await page.evaluate(() => window.__warnings.filter(Boolean));
  expect(warnings[0]).toMatch(LIMIT_TEXT);
  expect(await page.evaluate(() => window.__warningBadges)).toBe(0);
}

async function setTracesMaxQueryRange(request, stream, hours) {
  const response = await request.put(
    `${apiBase()}/api/${orgId()}/streams/${stream}/settings?type=traces`,
    { headers: getAuthHeaders(), data: { max_query_range: hours } },
  );
  expect(response.status(), `Precondition: max_query_range=${hours} must save on ${stream}`).toBe(200);
}

function spansFor(nowNs) {
  return Array.from({ length: 6 }, (_, i) =>
    otlpSpan({
      traceId: hexId(16),
      name: i % 2 ? 'POST /reserve' : 'GET /items',
      nowNs,
      agoMs: 60000 + i * 15000,
      durationNs: 20000000 + i * 1000000,
      attributes: [otlpAttr('http.status_code', 200)],
    }),
  );
}

test.describe('Relative range cut by a stream query limit says why (#3782)', () => {
  // The limited streams are created once and shared, so the tests run in order on one worker.
  test.describe.configure({ mode: 'serial' });
  const logsFree = `e2e_clamp_free_${RUN}`;
  const logsLimited = `e2e_clamp_lim_${RUN}`;
  const tracesFree = uniqueTraceStream('clamp_free');
  const tracesLimited = uniqueTraceStream('clamp_lim');
  let pm;

  test.beforeAll(async ({ browser, playwright }) => {
    test.setTimeout(240000);
    const org = process.env.ORGNAME || 'default';
    const nowUs = Math.floor(Date.now() / 60000) * MINUTE_US;
    const rows = Array.from({ length: 6 }, (_, k) => ({ _timestamp: nowUs - (2 + k) * MINUTE_US, seq: k }));
    const page = await browser.newPage();
    try {
      const seed = new PageManager(page);
      for (const stream of [logsFree, logsLimited]) {
        await seed.logsPage.ingestLogs(org, stream, rows);
        await seed.logsPage.waitForStreamRowCount(org, stream, rows.length);
      }
      await seed.logsPage.setStreamMaxQueryRangeViaApi(logsLimited, LIMIT_HOURS);
    } finally {
      await page.close();
    }

    const request = await playwright.request.newContext();
    const nowNs = BigInt(Date.now()) * 1000000n;
    await ingestSpansAndWait(request, tracesFree, { 'svc-free': spansFor(nowNs) });
    await ingestSpansAndWait(request, tracesLimited, { 'svc-limited': spansFor(nowNs) });
    await setTracesMaxQueryRange(request, tracesLimited, LIMIT_HOURS);
    await request.dispose();
  });

  test.afterAll(async ({ browser, playwright }) => {
    const request = await playwright.request.newContext();
    await setTracesMaxQueryRange(request, tracesLimited, 0).catch(() => {});
    await deleteTraceStream(request, tracesFree).catch(() => {});
    await deleteTraceStream(request, tracesLimited).catch(() => {});
    await request.dispose();

    const page = await browser.newPage();
    try {
      const cleanup = new PageManager(page);
      await cleanup.logsPage.setStreamMaxQueryRangeViaApi(logsLimited, 0).catch(() => {});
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
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test.describe('Logs', () => {
    test('P1: opening a stream limited to 1 hour on Past 6 Hours warns once and shows Past 1 Hour', {
      tag: ['@bug-3782', '@P1', '@regression', '@datetime-picker', '@logs'],
    }, async ({ page }) => {
      await pm.logsPage.openLogsWithParams(logsLimited, { period: '6h' });

      await expectOneLimitToast(page);
      await expect(pm.dateTimePickerPage.triggerBtn).toContainText('Past 1 Hour', { timeout: 20000 });
    });

    test('P1: switching to a limited stream while on Past 6 Hours warns once and shows Past 1 Hour', {
      tag: ['@bug-3782', '@P1', '@regression', '@datetime-picker', '@logs'],
    }, async ({ page }) => {
      await pm.logsPage.openLogsWithParams(logsFree, { period: '6h' });
      await expect(pm.dateTimePickerPage.triggerBtn).toContainText('Past 6 Hours', { timeout: 20000 });
      await expect(limitToasts(page)).toHaveCount(0);

      await armWarningRecorder(page);
      await pm.logsPage.selectStream(logsLimited, 5, 0, true);

      await expectRecordedOneLimitToast(page);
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
      await expect(limitToasts(page)).toHaveCount(0);
    });
  });

  test.describe('Traces', () => {
    test('P1: opening a stream limited to 1 hour on Past 6 Hours warns once and shows Past 1 Hour', {
      tag: ['@bug-3782', '@P1', '@regression', '@datetime-picker', '@traces'],
    }, async ({ page }) => {
      await pm.tracesPage.openSpansTab(tracesLimited, '6h');

      await expectOneLimitToast(page);
      await expect(pm.tracesPage.getDateTimeButton()).toContainText('Past 1 Hour', { timeout: 20000 });
    });

    test('P1: switching to a limited stream while on Past 6 Hours warns once and shows Past 1 Hour', {
      tag: ['@bug-3782', '@P1', '@regression', '@datetime-picker', '@traces'],
    }, async ({ page }) => {
      await pm.tracesPage.openSpansTab(tracesFree, '6h');
      await expect(pm.tracesPage.getDateTimeButton()).toContainText('Past 6 Hours');
      await expect(limitToasts(page)).toHaveCount(0);

      await armWarningRecorder(page);
      await pm.tracesPage.selectTraceStream(tracesLimited);

      await expectRecordedOneLimitToast(page);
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
      await expect(limitToasts(page)).toHaveCount(0);
    });
  });
});
