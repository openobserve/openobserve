const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { sendRequest, getHeaders, getIngestionUrl } = require('../../utils/data-ingestion.js');
const { getOrgIdentifier } = require('../../utils/cloud-auth.js');

const TEXT_FIELD = 'domain';
const TEXT_VALUE = 'slackb.com';
const NUMBER_FIELD = 'status_code';
const NUMBER_VALUE = 200;

test.describe("Logs results cell copy", () => {
  let pm;
  let stream;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);

    // Every row carries the same values, so row 0 is known whatever order the table sorts in.
    stream = 'e2e_cell_copy_' + Math.random().toString(36).slice(2, 7);
    const orgId = getOrgIdentifier() || 'default';
    await sendRequest(page, getIngestionUrl(orgId, stream), [
      { level: 'info', [TEXT_FIELD]: TEXT_VALUE, [NUMBER_FIELD]: NUMBER_VALUE },
      { level: 'info', [TEXT_FIELD]: TEXT_VALUE, [NUMBER_FIELD]: NUMBER_VALUE },
    ], getHeaders());
    await pm.logsPage.waitForStreamRowCount(orgId, stream, 2);

    await pm.logsPage.selectStream(stream);
    await pm.logsPage.clickRefreshButton();
    for (const field of [TEXT_FIELD, NUMBER_FIELD]) {
      await pm.logsPage.clickAddFieldToTableButton(field);
      await pm.logsPage.expectFieldInTableHeader(field);
    }
  });

  test.afterEach(async ({ page }) => {
    await new PageManager(page).logsPage.deleteStream(stream).catch((e) =>
      testLogger.warn(`Failed to delete stream ${stream}: ${e.message}`)
    );
  });

  test("the cell Copy button copies a text value without quotes @P1 @regression @logsRegression", async () => {
    const text = await pm.logsPage.copyCellValueFromHoverActions(TEXT_FIELD);
    expect(text, 'a text cell must copy as shown, not wrapped in double quotes').toBe(TEXT_VALUE);

    const number = await pm.logsPage.copyCellValueFromHoverActions(NUMBER_FIELD);
    expect(number).toBe(String(NUMBER_VALUE));
  });

  test("the right-click Copy copies a text value without quotes @P1 @regression @logsRegression", async () => {
    const text = await pm.logsPage.copyCellValueFromContextMenu(TEXT_FIELD);
    expect(text, 'a text cell must copy as shown, not wrapped in double quotes').toBe(TEXT_VALUE);
  });
});
