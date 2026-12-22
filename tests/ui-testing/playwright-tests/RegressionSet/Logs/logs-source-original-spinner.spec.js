const { test, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { ingestRows, waitForSearchable, deleteStreamOrFail } = require('../../utils/auto-run-helpers.js');
const { getAuthHeaders, getOrgIdentifier } = require('../../utils/cloud-auth.js');

const ORG = getOrgIdentifier() || 'default';
const RUN_ID = Math.random().toString(36).slice(2, 8);
const STREAM = `e2e_src_original_${RUN_ID}`;
const MARKER = `original-marker-${RUN_ID}`;
const apiBase = () => (process.env.INGESTION_URL || process.env.ZO_BASE_URL).replace(/\/$/, '');
const b64 = (text) => Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '.');

test.describe.configure({ mode: 'serial' });

test.describe('Source Details Original tab spinner', () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    const at = (Date.now() - 60000) * 1000;
    // Ingest creates the stream; only rows ingested after the setting is on carry _o2_id.
    await ingestRows(request, ORG, STREAM, [{ _timestamp: at, phase: 'seed' }]);
    const settings = await request.put(`${apiBase()}/api/${ORG}/streams/${STREAM}/settings?type=logs`, {
      headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
      data: { store_original_data: true },
    });
    if (!settings.ok()) throw new Error(`enabling store_original_data failed: ${settings.status()}`);
    await ingestRows(request, ORG, STREAM, [{ _timestamp: at + 1, phase: 'orig', marker: MARKER }]);
    await waitForSearchable(request, ORG, STREAM, 2);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    const query = b64("phase = 'orig'");
    await page.goto(
      `/web/logs?org_identifier=${ORG}&stream=${STREAM}&stream_type=logs&period=15m&refresh=0&sql_mode=false&quick_mode=false&show_histogram=false&query=${query}`
    );
    await pm.unflattenedPage.expectFirstRowVisible();
    await pm.unflattenedPage.openLogRowDetail(0);
  });

  test(
    'Original tab shows the stored record and no spinner stays behind',
    { tag: ['@P2', '@regression', '@logsRegression'] },
    async () => {
      await pm.unflattenedPage.unflattenedTab.click();
      await pm.unflattenedPage.expectOriginalContains(MARKER);
      await pm.unflattenedPage.expectNoSpinnerInDetail();
    }
  );
});
