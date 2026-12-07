const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { ingestRows, waitForSearchable, deleteStreamOrFail } = require('../../utils/auto-run-helpers.js');
const { getOrgIdentifier } = require('../../utils/cloud-auth.js');

const ORG = getOrgIdentifier() || 'default';
const STREAM = 'e2e_17061_' + Math.random().toString(36).slice(2, 8);
const FIELD = 'is_filtered';
// The values list keys rows that lack the field as "\u0000null", which the panel's test id renders as __null__.
const TRUE_BOX = `[data-test="field-values-panel-checkbox-${FIELD}-true"] button[role="checkbox"]`;
const MISSING_BOX = `[data-test="field-values-panel-checkbox-${FIELD}-__null__"] button[role="checkbox"]`;

function fixtureRows() {
  const now = Date.now() * 1000;
  const rows = [];
  for (let i = 0; i < 20; i++) rows.push({ _timestamp: now - 60e6 - i * 1000, level: 'info', [FIELD]: true });
  for (let i = 0; i < 30; i++) rows.push({ _timestamp: now - 90e6 - i * 1000, level: 'info' });
  return rows;
}

const FIXTURE = fixtureRows();

// beforeAll/afterAll run per worker, and every test reads the one stream this file ingests.
test.describe.configure({ mode: 'serial' });

test.describe('Logs boolean field value checkboxes (PR 17061)', () => {
  let pm;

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
    await pm.logsPage.selectStream(STREAM);
    await pm.logsPage.clickRefreshButton();
    await pm.logsPage.clickFieldExpandButton(FIELD);
    await expect(pm.page.locator(TRUE_BOX)).toBeVisible({ timeout: 30000 });
    await expect(pm.page.locator(MISSING_BOX)).toBeVisible({ timeout: 30000 });
  });

  const queryText = async () => (await pm.logsPage.getQueryEditorText()) || '';

  test('ticking true checks the true row, not the blank row, and unticking it clears the filter @bug-17061 @P1 @regression @logsRegression', async () => {
    const trueBox = pm.page.locator(TRUE_BOX);
    const missingBox = pm.page.locator(MISSING_BOX);

    await trueBox.click();
    await expect.poll(queryText, { timeout: 15000 }).toMatch(new RegExp(`${FIELD} is true`, 'i'));
    await expect(trueBox).toHaveAttribute('data-state', 'checked');
    await expect(missingBox).toHaveAttribute('data-state', 'unchecked');
    expect(await queryText()).not.toMatch(/is null/i);

    await trueBox.click();
    await expect.poll(queryText, { timeout: 15000 }).not.toContain(FIELD);
    await expect(trueBox).toHaveAttribute('data-state', 'unchecked');
    await expect(missingBox).toHaveAttribute('data-state', 'unchecked');
    expect(await queryText()).not.toMatch(/is null/i);
  });

  test('excluding true writes is not true and keeps the true row checked @bug-17061 @P1 @regression @logsRegression', async () => {
    const trueBox = pm.page.locator(TRUE_BOX);
    const missingBox = pm.page.locator(MISSING_BOX);

    await pm.page
      .locator(`[data-test="o-field-list-expansion-${FIELD}"] [data-test="field-values-panel-exclude-mode-btn"]`)
      .click();
    await trueBox.click();
    await expect.poll(queryText, { timeout: 15000 }).toMatch(new RegExp(`${FIELD} is not true`, 'i'));
    await expect(trueBox).toHaveAttribute('data-state', 'checked');
    await expect(missingBox).toHaveAttribute('data-state', 'unchecked');
    expect(await queryText()).not.toMatch(/is (not )?null/i);
  });
});
