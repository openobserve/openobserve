const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { LogsFieldValuesPage } = require('../../../pages/logsPages/logsFieldValuesPage.js');
const { ingestRows, waitForSearchable, deleteStreamOrFail, fieldPresenceRows } = require('../../utils/auto-run-helpers.js');
const { getOrgIdentifier } = require('../../utils/cloud-auth.js');

const ORG = getOrgIdentifier() || 'default';
const STREAM = 'e2e_17061_' + Math.random().toString(36).slice(2, 8);
const FIELD = 'is_filtered';
const MISSING = null;

const FIXTURE = fieldPresenceRows(FIELD, true, 20, 30);

// beforeAll/afterAll run per worker, and every test reads the one stream this file ingests.
test.describe.configure({ mode: 'serial' });

test.describe('Logs boolean field value checkboxes (PR 17061)', () => {
  let pm;
  let fieldValues;

  test.beforeAll(async ({ request }) => {
    await ingestRows(request, ORG, STREAM, FIXTURE);
    await waitForSearchable(request, ORG, STREAM, FIXTURE.length);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
    testLogger.info('Deleted the stream this file created', { stream: STREAM });
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    fieldValues = new LogsFieldValuesPage(page);
    await pm.logsPage.selectStream(STREAM);
    await pm.logsPage.clickRefreshButton();
    await pm.logsPage.clickFieldExpandButton(FIELD);
    await fieldValues.expectValueCheckboxVisible(FIELD, 'true');
    await fieldValues.expectValueCheckboxVisible(FIELD, MISSING);
  });

  test('ticking true checks the true row, not the blank row, and unticking it clears the filter @bug-17061 @P1 @regression @logsRegression', async () => {
    await fieldValues.toggleValue(FIELD, 'true');
    await expect.poll(() => pm.logsPage.getQueryEditorTextCollapsed(), { timeout: 15000 }).toMatch(new RegExp(`${FIELD} is true`, 'i'));
    await fieldValues.expectValueChecked(FIELD, 'true', true);
    await fieldValues.expectValueChecked(FIELD, MISSING, false);
    expect(await pm.logsPage.getQueryEditorTextCollapsed()).not.toMatch(/is null/i);

    await fieldValues.toggleValue(FIELD, 'true');
    await expect.poll(() => pm.logsPage.getQueryEditorTextCollapsed(), { timeout: 15000 }).not.toContain(FIELD);
    await fieldValues.expectValueChecked(FIELD, 'true', false);
    await fieldValues.expectValueChecked(FIELD, MISSING, false);
    expect(await pm.logsPage.getQueryEditorTextCollapsed()).not.toMatch(/is null/i);
  });

  test('excluding true writes is not true and keeps the true row checked @bug-17061 @P1 @regression @logsRegression', async () => {
    await fieldValues.switchToExcludeMode(FIELD);
    await fieldValues.toggleValue(FIELD, 'true');
    await expect.poll(() => pm.logsPage.getQueryEditorTextCollapsed(), { timeout: 15000 }).toMatch(new RegExp(`${FIELD} is not true`, 'i'));
    await fieldValues.expectValueChecked(FIELD, 'true', true);
    await fieldValues.expectValueChecked(FIELD, MISSING, false);
    expect(await pm.logsPage.getQueryEditorTextCollapsed()).not.toMatch(/is (not )?null/i);
  });
});
