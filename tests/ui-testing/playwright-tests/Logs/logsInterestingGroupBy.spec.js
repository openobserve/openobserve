const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const logData = require("../../fixtures/log.json");

const STREAM = "e2e_automate";
const FIELD = "kubernetes_namespace_name";
const GROUPED_QUERY = `SELECT level, COUNT(*) AS "cnt" FROM "${STREAM}" GROUP BY level`;
const UNGROUPED_QUERY = `SELECT level FROM "${STREAM}"`;

test.describe("Logs interesting fields keep GROUP BY in step", () => {
  test.describe.configure({ mode: 'parallel' });
  let pm;

  test.beforeEach(async ({ page }) => {
    await navigateToBase(page);
    pm = new PageManager(page);
    await page.goto(`${logData.logsUrl}?org_identifier=${process.env["ORGNAME"]}`);
    await page.waitForLoadState('domcontentloaded');
    await pm.logsPage.selectStream(STREAM);
    await pm.logsPage.enableQuickModeIfDisabled();
    await pm.logsPage.clickAllFieldsButton();
  });

  test("marking a field interesting adds it to SELECT and GROUP BY and the query runs", {
    tag: ['@interestingGroupBy', '@all', '@logs']
  }, async () => {
    await pm.logsPage.enterGroupedQuery(GROUPED_QUERY);
    await pm.logsPage.fillIndexFieldSearchInput(FIELD);
    await pm.logsPage.ensureFieldIsInteresting(FIELD);
    await pm.logsPage.expectQueryEditorMatches(
      new RegExp(`SELECT\\s[^]*\\b${FIELD}\\b[^]*\\sFROM\\s[^]*GROUP BY\\s[^]*\\b${FIELD}\\b`, 'i')
    );
    await pm.logsPage.expectGroupByQueryRuns();
  });

  test("unmarking the field removes it from SELECT and GROUP BY", {
    tag: ['@interestingGroupBy', '@all', '@logs']
  }, async () => {
    await pm.logsPage.enterGroupedQuery(GROUPED_QUERY);
    await pm.logsPage.fillIndexFieldSearchInput(FIELD);
    await pm.logsPage.ensureFieldIsInteresting(FIELD);
    await pm.logsPage.expectQueryEditorContainsText(`GROUP BY level, ${FIELD}`);
    await pm.logsPage.clickInterestingFieldButton(FIELD);
    await pm.logsPage.expectQueryEditorNotContainsText(FIELD);
    await pm.logsPage.expectQueryEditorContainsText('GROUP BY level');
    await pm.logsPage.expectGroupByQueryRuns();
  });

  test("a query without GROUP BY stays ungrouped when a field is marked interesting", {
    tag: ['@interestingGroupBy', '@all', '@logs']
  }, async () => {
    await pm.logsPage.enterGroupedQuery(UNGROUPED_QUERY);
    await pm.logsPage.fillIndexFieldSearchInput(FIELD);
    await pm.logsPage.ensureFieldIsInteresting(FIELD);
    await pm.logsPage.expectQueryEditorMatches(new RegExp(`SELECT\\s[^]*\\b${FIELD}\\b[^]*\\sFROM`, 'i'));
    await pm.logsPage.expectQueryEditorNotContainsText('GROUP BY');
  });
});
