const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

// #17233: every lock opens that feature's own page; the catalog highlights where the visitor came from.
const INCIDENTS_PITCH = 'Turn firing alerts into tracked incidents automatically.';
const SERVICE_GRAPH_PITCH = 'See how your services call each other and catch failures before they spread.';

test.describe("OSS locked feature pages Regression", () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    const edition = await pm.editionFeaturesPage.detectEdition();
    test.skip(edition !== 'opensource', `Runs only on an OSS build (detected: ${edition})`);
  });

  test("a locked Reliability row opens the feature's own page @feature-17233 @P2 @regression @oss", async () => {
    await pm.editionFeaturesPage.clickLockedNavRow('reliability', 'incidentList');
    await pm.editionFeaturesPage.expectLockedPage('incidents', INCIDENTS_PITCH);
  });

  test("a locked Traces row opens the feature's own page @feature-17233 @P2 @regression @oss", async () => {
    await pm.editionFeaturesPage.clickLockedNavRow('traces', 'traces-service-graph');
    await pm.editionFeaturesPage.expectLockedPage('enterprise', SERVICE_GRAPH_PITCH);
  });

  test("the page shows the three benefits and a download link tagged with the feature @feature-17233 @P2 @regression @oss", async ({ page }) => {
    const ef = pm.editionFeaturesPage;
    await pm.routeGuardPage.gotoAppRoute('alert-sources');
    await ef.expectLockedPage('incidents', INCIDENTS_PITCH);
    await expect(ef.lockedTestId('benefit')).toHaveCount(3);
    await ef.captureWindowOpen();
    await ef.lockedTestId('download').click();
    const opened = await ef.openedUrls();
    expect(opened[0]).toContain('https://o2.ws/download_resources');
    expect(opened[0]).toContain('utm_source=oss_app');
    expect(opened[0]).toContain('utm_content=incidents');
    await expect(page).toHaveURL(/enterprise-locked/);
  });

  test("an unknown feature key falls back to the catalog @feature-17233 @P3 @regression @oss", async ({ page }) => {
    await pm.routeGuardPage.gotoAppRoute('enterprise-locked?feature=notAFeature');
    await expect(page).toHaveURL(/enterprise-features/, { timeout: 15000 });
  });

  test("See all Enterprise features opens the catalog with the origin card highlighted @feature-17233 @P2 @regression @oss", async () => {
    const ef = pm.editionFeaturesPage;
    await pm.routeGuardPage.gotoAppRoute('alert-sources');
    await ef.expectLockedPage('incidents', INCIDENTS_PITCH);
    await ef.lockedTestId('see-all').click();
    await ef.expectCatalogHighlight('incidents');
  });

  test("a catalog card opens that feature's own page @feature-17233 @P2 @regression @oss", async () => {
    const ef = pm.editionFeaturesPage;
    await pm.routeGuardPage.gotoAppRoute('enterprise-features');
    await ef.catalogCard('workflows').click();
    await expect(ef.lockedPage()).toBeVisible({ timeout: 15000 });
    await expect(ef.page).toHaveURL(/enterprise-locked\?feature=workflows/);
  });

  // Each section keeps its rail when a locked entry is opened: /<section>/locked, not the bare /enterprise-locked.
  const EMBEDDED_LOCKS = [
    { section: 'settings', start: 'settings/general', railItem: 'regex-patterns-tab', feature: 'regexPatterns' },
    { section: 'ai', start: 'ai/llm-insights', railItem: 'ai-secondary-nav-queues', feature: 'queues' },
    { section: 'iam', start: 'iam/users', railItem: 'iam-groups-tab', feature: 'rbac' },
  ];

  for (const { section, start, railItem, feature } of EMBEDDED_LOCKS) {
    test(`a locked ${section} rail item opens its page inside ${section} with the rail kept @feature-17233 @P2 @regression @oss`, async () => {
      const ef = pm.editionFeaturesPage;
      await pm.routeGuardPage.gotoAppRoute(start);
      await ef.clickLockedRailItem(railItem);
      await ef.expectEmbeddedLockedPage(section, feature);
      await expect(ef.lockedTestId('headline')).not.toBeEmpty();
    });
  }

  test("the upgrade dialog has a single scroll container @feature-17233 @P3 @regression @oss", async () => {
    const ef = pm.editionFeaturesPage;
    await ef.openDialog();
    await expect(ef.featuresList.first()).toBeVisible();
    expect(await ef.countDialogScrollers()).toBeLessThanOrEqual(1);
  });

  // The opt-out is a per-browser localStorage flag; clear it so no test leaks it into the next.
  test.describe("hide Enterprise features opt-out", () => {
    test.afterEach(async () => {
      await pm.editionFeaturesPage.clearHideFlag().catch(() => {});
    });

    test("with the opt-out off the Upgrade button and lock markers show @feature-17233 @P2 @regression @oss", async () => {
      const ef = pm.editionFeaturesPage;
      expect(await ef.hideFlag()).toBeNull();
      await expect(ef.editionButton).toBeVisible();
      await ef.expectNavLock('traces', 'traces-service-graph', true);
      await pm.routeGuardPage.gotoAppRoute('settings/general');
      await ef.expectRailLock('regex-patterns-tab', true);
    });

    test("turning on the dialog switch closes it, drops the locks but keeps the button, and survives a reload @feature-17233 @P2 @regression @oss", async ({ page }) => {
      const ef = pm.editionFeaturesPage;
      await ef.hideFromDialog();
      expect(await ef.hideFlag()).toBe('true');
      await expect(ef.editionButton).toBeVisible();
      await ef.expectNavLock('traces', 'traces-service-graph', false);

      await page.reload();
      await ef.expectAppReady();
      await expect(ef.editionButton).toBeVisible();
      await ef.expectNavLock('traces', 'traces-service-graph', false);
      await pm.routeGuardPage.gotoAppRoute('settings/general');
      await ef.expectRailLock('regex-patterns-tab', false);
    });

    test("the dialog switch shows on after hiding, and turning it off restores the locks @feature-17233 @P2 @regression @oss", async () => {
      const ef = pm.editionFeaturesPage;
      await ef.hideFromDialog();
      await ef.openDialogExpectHideSwitch(true);
      await ef.showFromDialog();
      expect(await ef.hideFlag()).toBeNull();
      await expect(ef.editionButton).toBeVisible();
      await ef.page.keyboard.press('Escape');
      await expect(ef.dialog).toBeHidden({ timeout: 10000 });
      await ef.expectNavLock('traces', 'traces-service-graph', true);
      await pm.routeGuardPage.gotoAppRoute('settings/general');
      await ef.expectRailLock('regex-patterns-tab', true);
      await ef.openDialogExpectHideSwitch(false);
    });

    test("a locked feature opened by URL still shows its in-product page while hidden @feature-17233 @P2 @regression @oss", async () => {
      const ef = pm.editionFeaturesPage;
      await ef.setHideFlag();
      await pm.routeGuardPage.gotoAppRoute('enterprise-locked?feature=incidents');
      await ef.expectLockedPage('incidents', INCIDENTS_PITCH);
      await expect(ef.editionButton).toBeVisible();
    });

    test("Settings > General turns the features back on @feature-17233 @P2 @regression @oss", async () => {
      const ef = pm.editionFeaturesPage;
      await ef.setHideFlag();
      await pm.routeGuardPage.gotoAppRoute('settings/general');
      await ef.expectAppReady();
      await expect(ef.editionButton).toBeVisible();
      await expect(ef.settingsShowSwitch).toBeVisible({ timeout: 15000 });
      await ef.settingsShowSwitch.click();
      await expect(ef.editionButton).toBeVisible({ timeout: 10000 });
      expect(await ef.hideFlag()).toBeNull();
      await ef.expectRailLock('regex-patterns-tab', true);
      await ef.expectNavLock('traces', 'traces-service-graph', true);
    });

    test("the About page link turns the features back on @feature-17233 @P3 @regression @oss", async () => {
      const ef = pm.editionFeaturesPage;
      await ef.setHideFlag();
      await pm.routeGuardPage.gotoAppRoute('about');
      await expect(ef.aboutShowButton).toBeVisible({ timeout: 15000 });
      await ef.aboutShowButton.click();
      await expect(ef.editionButton).toBeVisible({ timeout: 10000 });
      await expect(ef.aboutShowButton).toHaveCount(0);
      expect(await ef.hideFlag()).toBeNull();
      await ef.expectNavLock('traces', 'traces-service-graph', true);
    });
  });
});
