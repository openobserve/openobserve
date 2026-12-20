// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

const LONG_ORG_NAME = 'Long organization name kept beside its org ID in the switcher';

test.describe('Org switcher keeps the org ID beside a long org name (o2-enterprise#1898)', {
  tag: ['@orgSwitcher', '@regression', '@all'],
}, () => {
  test('a 60-character org name truncates and its org ID stays readable', { tag: ['@bug-ent1898', '@P2'] }, async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    const pm = new PageManager(page);
    // Ensured before the app loads, so the switcher's org list already holds it.
    const identifier = await pm.createOrgPage.ensureOrg(LONG_ORG_NAME);
    expect(identifier, 'long-named org identifier').toMatch(/^[\w-]+$/);

    await navigateToBase(page);
    const home = pm.homePage;
    const row = home.getOrgMenuItemByIdentifier(identifier);
    await expect(async () => {
      if (!(await home.orgMenuList.isVisible())) await home.orgSelector.click();
      await home.orgSearchInput.fill(identifier, { force: true });
      await row.waitFor({ state: 'visible', timeout: 5000 });
    }).toPass({ timeout: 30000 });

    const [nameText, idText] = await row.locator('[role="gridcell"] [data-test="o-truncated-text"]').all();
    const width = (locator) => locator.evaluate((el) => el.getBoundingClientRect().width);
    const isCut = (locator) => locator.evaluate((el) => el.scrollWidth > el.clientWidth);
    expect(await isCut(nameText), 'the long name truncates').toBe(true);
    expect(await width(idText), 'org ID keeps a readable width (px)').toBeGreaterThanOrEqual(64);

    await row.hover();
    await expect(row.locator('[data-test="organization-menu-item-copy-id"]')).toBeVisible();
  });
});
