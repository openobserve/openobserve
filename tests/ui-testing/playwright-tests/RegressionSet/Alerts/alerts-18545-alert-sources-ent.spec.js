// #18545: External Alert Sources joins the Alerts tabs, with copy on phones and a neutral Disable.
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const { isEnterpriseBuild } = require('../../utils/ai-obs-seed-api.js');
const { AlertSourcesPage } = require('../../../pages/alertsPages/alertSourcesPage.js');

test.describe('External alert sources section (#18545)', { tag: ['@alerts', '@incidents', '@regression', '@P2'] }, () => {
  let enterprise = false;
  let sources;

  test.beforeAll(async () => {
    enterprise = await isEnterpriseBuild();
  });

  test.beforeEach(async ({ page }, testInfo) => {
    test.skip(!enterprise, 'External alert sources are enterprise-only');
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    sources = new AlertSourcesPage(page);
  });

  test('is the last Alerts section tab under the shared heading', async () => {
    await sources.goto();
    await sources.expectSectionTabs();
  });

  test('a phone row menu copies the URL and the token', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.setViewportSize({ width: 390, height: 844 });
    await sources.goto();
    await sources.openRowMenu();
    await sources.expectRowMenu([/Edit/, /Copy URL/, /Copy token/, /Rotate/, /Disable/, /Delete|can't be deleted/]);
    const url = await sources.copyFromRowMenu('Copy URL');
    expect(url).toContain('/incidents/events/');

    await sources.openRowMenu();
    const token = await sources.copyFromRowMenu('Copy token');
    expect(token).not.toBe('');
    expect(token).not.toBe(url);
    expect(token).toBe(url.split('/').pop());
  });

  test('the Add dialog leaves step numbering to the stepper', async () => {
    await sources.goto();
    await sources.openAddDialog();
    await sources.expectUnnumberedStepTitles();
  });

  test('Disable is drawn neutral and Delete stays red', async () => {
    await sources.goto();
    const neutral = await sources.rowActionColor('edit');
    expect(await sources.rowActionColor('toggle-enabled')).toBe(neutral);
    expect(await sources.rowActionColor('delete')).not.toBe(neutral);
  });
});
