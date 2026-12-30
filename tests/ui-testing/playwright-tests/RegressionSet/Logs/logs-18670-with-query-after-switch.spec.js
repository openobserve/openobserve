const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { ingestRows, waitForSearchable, deleteStreamIfPresent } = require('../../utils/auto-run-helpers.js');
const { getOrgIdentifier } = require('../../utils/cloud-auth.js');

const ORG = getOrgIdentifier() || 'default';
const RID = Math.random().toString(36).slice(2, 7);
const FIRST = `e2e_18670_a_${RID}`;
const OTHER = `e2e_18670_b_${RID}`;
const MARKER = `with-18670-${RID}`;
const WITH_QUERY = `WITH e AS (SELECT message FROM "${FIRST}") SELECT message FROM e`;

// openobserve#18670: after typed SQL switched the stream, a WITH query deselected it and Run was blocked.
test.describe('WITH query after a stream switch typed in SQL (#18670)', () => {
  test.afterAll(async ({ request }) => {
    await deleteStreamIfPresent(request, ORG, FIRST);
    await deleteStreamIfPresent(request, ORG, OTHER);
  });

  test('a pasted WITH query selects its stream again and runs', {
    tag: ['@bug-18670', '@P1', '@regression', '@logsRegression'],
  }, async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const pm = new PageManager(page);
    for (const [stream, message] of [[FIRST, MARKER], [OTHER, `other-${RID}`]]) {
      await ingestRows(page.request, ORG, stream, [{ level: 'info', message }]);
      await waitForSearchable(page.request, ORG, stream, 1);
    }

    await page.goto(`/web/logs?org_identifier=${ORG}&stream=${FIRST}&stream_type=logs&period=15m&refresh=0`);
    await pm.logsPage.waitForStreamFieldsLoaded('message');
    await pm.logsPage.ensureQueryEditorMode();

    await pm.logsPage.pasteQueryEditor(`SELECT * FROM "${OTHER}"`);
    await pm.logsPage.clickRefreshButton();
    await pm.logsPage.expectResultRowWithText(`other-${RID}`);

    await pm.logsPage.pasteQueryEditor(WITH_QUERY);
    await pm.logsPage.clickRefreshButton();

    await pm.logsPage.expectResultRowWithText(MARKER);
    expect(new URL(page.url()).searchParams.get('stream')).toBe(FIRST);
    expect(await pm.logsPage.getQueryEditorText()).toBe(WITH_QUERY);
  });
});
