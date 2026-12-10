// editionFeaturesPage.js - Page Object for the Enterprise Upgrade / Edition dialog
// Covers the header edition button (data-test="upgrade-to-enterprise-btn") and the
// EnterpriseUpgradeDialog feature list: every edition lists every feature it offers; a locked row opens
// the in-product locked page, a row the build already allows opens its docs in a new tab (in-product page when it has none).
import { expect } from '@playwright/test';
import { BRAND } from '../../utils/brand.js';
const testLogger = require('../../playwright-tests/utils/test-logger.js');

// A spot check of the registry features (web/src/utils/enterpriseFeatures.ts); every one is locked on an open-source build.
// name = the feature's label; expectedPath = the docs path the locked page's docs button opens.
export const ENTERPRISE_FEATURES = [
  { name: 'Permissions', key: 'rbac', beta: false, ha: true, expectedPath: '/docs/user-guide/account-administration/identity-and-access-management/role-based-access-control/' },
  { name: 'Query Management', key: 'queryManagement', beta: false, ha: false, expectedPath: '/docs/user-guide/account-administration/management/query-management/' },
  { name: 'Sensitive Data Redaction', key: 'regexPatterns', beta: false, ha: false, expectedPath: '/docs/user-guide/account-administration/management/sensitive-data-redaction/' },
  { name: 'Incidents', key: 'incidents', beta: true, ha: true, expectedPath: '/docs/user-guide/analytics/incidents/' },
  { name: BRAND.askAutobot, key: 'aiAssistant', beta: true, ha: true, expectedPath: '/docs/enterprise-setup/sre-agent/' },
  { name: 'Add Anomaly Detection', key: 'anomalyDetection', beta: true, ha: false, expectedPath: '/docs/user-guide/analytics/alerts/anomaly-detection/' },
  { name: 'Log patterns', key: 'logPatterns', beta: false, ha: false, expectedPath: '/docs/user-guide/data-exploration/logs/log-patterns/' },
  { name: 'Service Graph', key: 'enterprise', beta: false, ha: false, expectedPath: '/docs/user-guide/data-exploration/traces/service-graph/' },
];

// Cloud core cards (coreFeatures in useEnterpriseOfferContent.ts) open their docs directly; paths resolved live 2026-12-01.
// Cloud registry rows open in-product pages, so only the core cards are link-checked there.
export const CLOUD_CORE_FEATURES = [
  { name: 'Logs, Metrics, Traces', slug: 'logs_metrics_traces', beta: false, ha: false, expectedPath: '/docs/features/logs/' },
  { name: 'RUM', slug: 'rum', beta: false, ha: false, expectedPath: '/docs/user-guide/data-exploration/rum/overview/' },
  { name: 'Alerts', slug: 'alerts', beta: false, ha: false, expectedPath: '/docs/user-guide/analytics/alerts/' },
  { name: 'Dashboards', slug: 'dashboards', beta: false, ha: false, expectedPath: '/docs/user-guide/analytics/dashboards/dashboards-in-openobserve/' },
  { name: 'Reports', slug: 'reports', beta: false, ha: false, expectedPath: '/docs/user-guide/analytics/reports/' },
  { name: 'VRL Functions', slug: 'vrl_func', beta: false, ha: false, expectedPath: '/docs/user-guide/data-processing/functions/functions-in-openobserve/' },
  { name: 'Pipelines', slug: 'pipelines', beta: false, ha: false, expectedPath: '/docs/user-guide/data-processing/pipelines/' },
  { name: 'High Availability', slug: 'high_avail', beta: false, ha: false, expectedPath: '/docs/administration/deployment/ha-deployment/' },
  { name: 'Multitenancy', slug: 'multitenancy', beta: false, ha: false, expectedPath: '/docs/user-guide/account-administration/identity-and-access-management/organizations/' },
  { name: 'Dynamic Schema', slug: 'dynamic_schema', beta: false, ha: false, expectedPath: '/docs/' },
  { name: 'Multilingual GUI', slug: 'multilang_gui', beta: false, ha: false, expectedPath: '/docs/user-guide/account-administration/profile/language/' },
];

// Hero panel link buttons (EnterpriseUpgradeDialog.vue openDownloadPage/openDocsLink).
export const HERO_LINKS = {
  download_resources: { slug: 'download_resources', expectedPath: '/downloads/' },
  // ent_install_guide: o2.ws redirect resolves to /docs/administration/deployment/openobserve-enterprise-edition-installation-guide/
  // but that page issues a client-side redirect to /docs/enterprise-setup/ — assert the final user-visible URL.
  ent_install_guide: { slug: 'ent_install_guide', expectedPath: '/docs/enterprise-setup/' },
  // "lincense" typo is the real live URL on openobserve.ai
  license_guide: { slug: 'license_guide', expectedPath: '/docs/user-guide/account-administration/management/lincense/' },
};

// Per-browser opt-out of the Enterprise upsells (web/src/utils/hideEnterpriseFeatures.ts); only honoured on OSS builds.
export const HIDE_FEATURES_KEY = 'o2_hide_enterprise_features';

export class EditionFeaturesPage {
  constructor(page) {
    this.page = page;

    // Header trigger button (same data-test in OSS and ENT, label differs)
    this.editionButton = page.locator('[data-test="upgrade-to-enterprise-btn"]');

    // Dialog
    this.dialog = page.locator('[data-test="enterprise-upgrade-dialog"]');
    this.heroTitle = this.dialog.locator('[data-test="enterprise-upgrade-hero-title"]');
    this.offerBadge = this.dialog.locator('[data-test="enterprise-upgrade-offer-badge"]');
    this.primaryButton = this.dialog.locator('[data-test="enterprise-upgrade-download-btn"]');
    this.learnMoreButton = this.dialog.locator('[data-test="enterprise-upgrade-learn-more-btn"]');
    this.featuresTitle = this.dialog.locator('[data-test="enterprise-upgrade-features-title"]');
    this.featureItems = this.dialog.locator('[data-test="enterprise-upgrade-feature-item"]');
    this.featuresEmpty = this.dialog.locator('[data-test="enterprise-upgrade-features-empty"]');
    this.featuresList = this.dialog.locator(
      '[data-test="enterprise-upgrade-features-list-standard"], [data-test="enterprise-upgrade-features-list-cloud"]',
    );
    this.sectionRail = page.locator('[data-test="section-rail"]');
    this.hideFeaturesSwitch = this.dialog.locator('[data-test="enterprise-upgrade-hide-features"]');
    this.hideFeaturesSwitchControl = this.dialog.locator('[data-test="enterprise-upgrade-hide-features-btn"]');
    this.settingsShowSwitch = page.locator('[data-test="settings-show-enterprise-features"]');
    this.aboutShowButton = page.locator('[data-test="about-show-enterprise-features"]');
    // Lock markers end in -lock or contain -locked; the locked page's own test ids are excluded.
    this.lockMarkers = page.locator(
      '[data-test$="-lock"]:not([data-test^="enterprise-feature-locked"]), [data-test*="-locked"]:not([data-test^="enterprise-feature-locked"])',
    );

    this.aiButton = page.locator('[data-test="menu-link-ai-item"]');
    this.tooltip = page.locator('[role="tooltip"]');
  }

  /** The header AI button names its lock in its accessible name and explains it in its hover tooltip. */
  async expectAiButtonExplains(name, tooltip) {
    await expect(this.aiButton).toHaveAttribute('aria-label', name, { timeout: 15000 });
    await this.aiButton.hover();
    await expect(this.tooltip.filter({ hasText: tooltip })).toBeVisible({ timeout: 10000 });
  }

  /** An edition-locked left-nav row carries its lock reason for screen readers and on hover. */
  async expectLockedNavRowExplains(group, item, text) {
    await this.page.locator(`[data-test="nav-group-${group}"]`).hover();
    const row = this.page.locator(`[data-test="nav-group-item-${item}-locked"]`).first();
    await expect(row).toBeVisible({ timeout: 10000 });
    await expect(row).toHaveAccessibleName(new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await row.hover();
    await expect(this.tooltip.filter({ hasText: text })).toBeVisible({ timeout: 10000 });
  }

  getFeatureItem(name, cloudLayout = false) {
    if (cloudLayout) {
      // Cloud cards have no feature-name hook; anchor the title so "Alerts" never matches a note.
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const title = this.page.locator('div.font-semibold').filter({ hasText: new RegExp(`^\\s*${escaped}\\s*(BETA)?\\s*$`, 'i') });
      return this.featureItems.filter({ has: title });
    }
    return this.featureItems.filter({
      has: this.page.locator('[data-test="enterprise-upgrade-feature-name"]', { hasText: name }),
    });
  }

  async expectEditionButtonLabel(expectedLabel) {
    await expect(this.editionButton).toBeVisible({ timeout: 15000 });
    await expect(this.editionButton).toContainText(expectedLabel);
  }

  // Detects the active edition from the rendered header button label. The dialog
  // variant is driven by frontend build-time flags (VITE_OPENOBSERVE_ENTERPRISE /
  // VITE_OPENOBSERVE_CLOUD via @/aws-exports), which can diverge from the backend
  // binary's build_type (e.g. an OSS frontend bundle served by an enterprise
  // backend). The button label is the most direct signal of what the user sees.
  async detectEdition() {
    const label = await this.editionButton.innerText({ timeout: 15000 });
    const trimmed = label.trim();
    if (trimmed.includes('Edition: Enterprise')) return 'enterprise';
    if (trimmed.includes('Get OpenObserve Enterprise')) return 'opensource';
    if (trimmed.includes('OpenObserve Features')) return 'cloud';
    throw new Error(`Unrecognized edition button label: "${trimmed}" (raw: ${JSON.stringify(label)})`);
  }

  async openDialog() {
    await this.editionButton.click();
    await expect(this.dialog).toBeVisible({ timeout: 10000 });
  }

  async expectHero({ heroTitle, badgePattern, primaryButtonText, featuresTitle, hasLearnMore }) {
    await expect(this.heroTitle).toHaveText(heroTitle);
    await expect(this.offerBadge).toContainText(badgePattern);
    await expect(this.primaryButton).toContainText(primaryButtonText);
    await expect(this.featuresTitle).toHaveText(featuresTitle);
    if (hasLearnMore) {
      await expect(this.learnMoreButton).toContainText('Learn More');
    }
  }

  async expectCloudLayout(featuresTitle) {
    await expect(this.dialog.locator('[data-test="enterprise-upgrade-features-list-cloud"]')).toBeVisible();
    await expect(this.heroTitle, 'Cloud dialog must not render the hero panel').toHaveCount(0);
    await expect(this.featuresTitle).toHaveText(featuresTitle);
  }

  /** `locked` true: the row opens the in-product page, so no external link icon; omit it to skip that check. */
  async expectFeatureCard({ name, beta, ha }, { locked } = {}) {
    const item = this.getFeatureItem(name);
    await expect(item, `Feature card "${name}" should be visible`).toBeVisible();
    if (locked) {
      await expect(item.locator('[data-test="enterprise-upgrade-feature-external-link"]'), `"${name}" is locked, so it shows no external link icon`).toHaveCount(0);
    }
    if (beta) {
      await expect(item.locator('[data-test="enterprise-upgrade-feature-beta-badge"]'), `"${name}" should show BETA badge`).toBeVisible();
    }
    if (ha) {
      await expect(item.locator('[data-test="enterprise-upgrade-feature-ha-badge"]'), `"${name}" should show HA badge`).toBeVisible();
    }
  }

  // Opens the popup for a link locator and returns the new page.
  //
  // The click and the popup wait are deliberately NOT raced inside one Promise.all
  // any more. They used to be, and the popup wait (15s) is shorter than the click's
  // own action timeout (45s in CI) — so a click that was merely slow to become
  // actionable lost the race and surfaced as a misleading
  // "waitForEvent: Timeout 15000ms exceeded while waiting for event 'page'", hiding
  // the real reason and offering no second chance. Settle the target first, then
  // click, then wait for the popup; a click that opens nothing is retried once and,
  // failing that, reported as exactly what it is.
  async openPopup(locator, attempts = 2) {
    await locator.scrollIntoViewIfNeeded();
    await expect(locator, 'link element should be visible before clicking').toBeVisible();

    for (let attempt = 1; attempt <= attempts; attempt++) {
      // Arm the listener before clicking — window.open fires during the click.
      const popupPromise = this.page
        .context()
        .waitForEvent('page', { timeout: 15000 })
        .catch(() => null);
      await locator.click();
      const popup = await popupPromise;
      if (popup) return popup;
      testLogger.warn('Click did not open a popup window', { attempt, attempts });
    }

    throw new Error(
      `Clicking the link opened no popup window after ${attempts} attempts — window.open never fired`,
    );
  }

  // Clicks a locator that triggers window.open and returns the popup's final URL
  // after the o2.ws short link redirects to openobserve.ai.
  async clickAndCapturePopupUrl(locator) {
    const popup = await this.openPopup(locator);
    try {
      // Resolve as soon as the o2.ws short link commits to an openobserve.ai URL.
      // Use waitUntil:'commit' (not the default 'load') — the marketing/docs pages
      // are heavy and frequently never fire the 'load' event within the timeout in
      // CI, which previously burned the full 30s on every link and blew past the
      // test timeout (24 links × ~45s).
      await popup.waitForURL(/openobserve\.ai/, { timeout: 20000, waitUntil: 'commit' });
      // A couple of pages (sre_agent, ent_install_guide) issue an in-page JS
      // redirect. Let the URL settle so we sample the final destination, but cap it
      // tightly — do NOT wait for networkidle (a live marketing site with chat /
      // analytics widgets never goes idle, so that always burned its full timeout).
      let lastUrl = popup.url();
      for (let i = 0; i < 6; i++) {
        await popup.waitForTimeout(500);
        const currentUrl = popup.url();
        if (currentUrl === lastUrl) break;
        lastUrl = currentUrl;
      }
      return popup.url();
    } catch (e) {
      testLogger.error('Popup never reached openobserve.ai — returning current URL', {
        currentUrl: popup.url(),
        error: e.message,
      });
      return popup.url();
    } finally {
      await popup.close().catch(() => {});
    }
  }

  async captureFeatureLinkUrl(name, cloudLayout = false) {
    return this.clickAndCapturePopupUrl(this.getFeatureItem(name, cloudLayout));
  }

  /** Checks the dialog and every feature card's docs; `reload` returns the app to its start page between cards. Soft assertions, so one broken link reports alongside the rest. */
  async validateEditionDialog(
    { buttonLabel, features, featuresLocked = false, cloudLayout = false, featuresTitle, hero, heroLinkButtons },
    reload,
  ) {
    testLogger.step(`Verifying header button label: ${buttonLabel}`);
    await this.expectEditionButtonLabel(buttonLabel);

    testLogger.step('Opening enterprise features dialog');
    await this.openDialog();
    if (cloudLayout) {
      await this.expectCloudLayout(featuresTitle);
    } else {
      await this.expectHero(hero);
      await this.expectAllFeaturesListed();
    }

    testLogger.step(`Validating ${features.length} feature cards`);
    for (const feature of features) {
      if (cloudLayout) {
        await expect(this.getFeatureItem(feature.name, true), `Feature card "${feature.name}" should be visible`).toBeVisible();
      } else {
        await this.expectFeatureCard(feature, { locked: featuresLocked });
      }
    }

    if (cloudLayout) {
      testLogger.step('Verifying documentation link navigation for every core feature');
      for (const feature of features) {
        const finalUrl = await this.captureFeatureLinkUrl(feature.name, true);
        testLogger.info('Feature link resolved', { feature: feature.name, slug: feature.slug, finalUrl });
        expect.soft(finalUrl, `"${feature.name}" (o2.ws/${feature.slug}) should land on openobserve.ai`).toContain('openobserve.ai');
        expect.soft(finalUrl, `"${feature.name}" (o2.ws/${feature.slug}) should land on ${feature.expectedPath}`).toContain(feature.expectedPath);
      }
      return;
    }

    // A locked card closes the dialog and opens the in-product page, whose docs button opens the expected page.
    // A card the build already allows opens that docs page directly (or the in-product page when it has no docs).
    testLogger.step('Verifying every feature card opens its docs or in-product page');
    for (const [index, feature] of features.entries()) {
      if (index > 0) {
        await reload();
        await this.openDialog();
      }
      let docsUrl;
      if (featuresLocked) {
        await this.openFeatureRow(feature.name, feature.key);
        docsUrl = await this.docsButtonUrl();
      } else {
        const opened = await this.openAllowedRow(feature.name, feature.key);
        docsUrl = opened.kind === 'docs' ? opened.url : await this.docsButtonUrl();
      }
      testLogger.info('Feature docs link resolved', { feature: feature.name, key: feature.key, docsUrl });
      expect.soft(docsUrl, `"${feature.name}" (${feature.key}) docs should open ${feature.expectedPath}`).toContain(feature.expectedPath);
    }

    // The hero buttons live in the dialog, so reopen it after the in-product pages.
    await reload();
    await this.openDialog();
    for (const heroLink of heroLinkButtons) {
      testLogger.step(`Verifying hero button link: ${heroLink.label}`);
      const finalUrl = await this.clickAndCapturePopupUrl(heroLink.locator(this));
      testLogger.info('Hero button link resolved', { button: heroLink.label, finalUrl });
      expect.soft(finalUrl, `"${heroLink.label}" should land on openobserve.ai`).toContain('openobserve.ai');
      expect.soft(finalUrl, `"${heroLink.label}" should land on ${heroLink.expectedPath}`).toContain(heroLink.expectedPath);
    }
  }

  /** The per-feature page every lock opens: `/enterprise-locked?feature=<key>`, or `/<section>/locked?feature=<key>` inside a section rail. */
  lockedPage() {
    return this.page.locator('[data-test="enterprise-feature-locked"]');
  }

  lockedTestId(descriptor) {
    return this.page.locator(`[data-test="enterprise-feature-locked-${descriptor}"]`);
  }

  async expectLockedPage(featureKey, pitch) {
    await expect(this.page).toHaveURL(new RegExp(`/(enterprise-|settings/|ai/|iam/)?locked\\?feature=${featureKey}(&|$)`), { timeout: 15000 });
    await expect(this.lockedPage()).toBeVisible({ timeout: 15000 });
    await expect(this.lockedTestId('headline')).toContainText(pitch);
  }

  /** The catalog (`/enterprise-features`), optionally opened from a feature. */
  catalogCard(featureKey) {
    return this.page.locator(`[data-test="enterprise-features-item-${featureKey}"]`);
  }

  async expectCatalogHighlight(featureKey) {
    await expect(this.page).toHaveURL(new RegExp(`/enterprise-features\\?.*from=${featureKey}`), { timeout: 15000 });
    await expect(this.page.locator('[data-test="enterprise-features-from-strip"]')).toBeVisible({ timeout: 15000 });
    await expect(this.catalogCard(featureKey)).toBeInViewport();
    await expect(this.catalogCard(featureKey).locator('[data-test="enterprise-features-you-are-here"]')).toBeVisible();
  }

  /** Clicking a locked row in a left-nav group flyout opens that feature's own page. */
  async clickLockedNavRow(group, item) {
    await this.page.locator(`[data-test="nav-group-${group}"]`).hover();
    const row = this.page.locator(`[data-test="nav-group-item-${item}-locked"]`).first();
    await expect(row).toBeVisible({ timeout: 10000 });
    await row.click();
  }

  /** Clicking a locked item in an embedded section's rail (Settings, AI, IAM); `dataTest` is the item's id without the `-locked` suffix. */
  async clickLockedRailItem(dataTest) {
    const item = this.sectionRail.locator(`[data-test="${dataTest}-locked"]`);
    await expect(item).toBeVisible({ timeout: 15000 });
    await item.click();
  }

  /** The locked page opened inside `/<section>/locked`, with the section's rail still in view. */
  async expectEmbeddedLockedPage(section, featureKey) {
    await expect(this.page).toHaveURL(new RegExp(`/${section}/locked\\?.*feature=${featureKey}(&|$)`), { timeout: 15000 });
    await expect(this.lockedPage()).toBeVisible({ timeout: 15000 });
    await expect(this.sectionRail).toBeVisible();
  }

  /** Counts the vertically scrollable boxes from the dialog's feature list up to the page: more than one is a double scrollbar. */
  async countDialogScrollers() {
    return this.featuresList.first().evaluate((list) => {
      let count = 0;
      for (let el = list; el && el !== document.body; el = el.parentElement) {
        const overflowY = getComputedStyle(el).overflowY;
        const scrolls = overflowY === 'auto' || overflowY === 'scroll';
        if (scrolls && el.scrollHeight > el.clientHeight + 1) count += 1;
      }
      return count;
    });
  }

  /** Every edition lists every feature it offers, so the empty state never shows for the sampled features. */
  async expectAllFeaturesListed() {
    await expect(this.featuresEmpty).toHaveCount(0);
    for (const feature of ENTERPRISE_FEATURES) {
      await expect(this.getFeatureItem(feature.name), `"${feature.name}" should be listed`).toHaveCount(1);
    }
  }

  /** Replaces window.open so a link click can be read without leaving the app. */
  async captureWindowOpen() {
    await this.page.evaluate(() => {
      window.__openedUrls = [];
      window.open = (url) => {
        window.__openedUrls.push(String(url));
        return null;
      };
    });
  }

  async openedUrls() {
    return this.page.evaluate(() => window.__openedUrls || []);
  }

  /** Clicks a dialog row; it must close the dialog and open that feature's in-product locked page. */
  async openFeatureRow(name, featureKey) {
    await this.getFeatureItem(name).click();
    await expect(this.page).toHaveURL(new RegExp(`locked\\?.*feature=${featureKey}(&|$)`), { timeout: 15000 });
    await expect(this.lockedPage()).toBeVisible({ timeout: 15000 });
    await expect(this.dialog).toBeHidden();
  }

  /** Clicks a row the build already allows: it opens its docs in a new tab when it has any, else the in-product page. */
  async openAllowedRow(name, featureKey) {
    const row = this.getFeatureItem(name);
    const hasDocs = (await row.locator('[data-test="enterprise-upgrade-feature-external-link"]').count()) > 0;
    await this.captureWindowOpen();
    await row.click();
    if (hasDocs) {
      const opened = await this.openedUrls();
      return { kind: 'docs', url: opened[0] || '' };
    }
    await expect(this.page).toHaveURL(new RegExp(`locked\\?.*feature=${featureKey}(&|$)`), { timeout: 15000 });
    return { kind: 'page', url: '' };
  }

  /** The locked page's "Read the docs" button; returns the URL it opens, read without leaving the app. */
  async docsButtonUrl() {
    await this.captureWindowOpen();
    await this.lockedTestId('docs').click();
    const opened = await this.openedUrls();
    return opened[0] || '';
  }

  async hideFlag() {
    return this.page.evaluate((key) => localStorage.getItem(key), HIDE_FEATURES_KEY);
  }

  async setHideFlag() {
    await this.page.evaluate((key) => localStorage.setItem(key, 'true'), HIDE_FEATURES_KEY);
  }

  async clearHideFlag() {
    await this.page.evaluate((key) => localStorage.removeItem(key), HIDE_FEATURES_KEY);
  }

  /** Waits for the left nav so a later "gone" check cannot pass before the app has rendered. */
  async expectAppReady() {
    await expect(this.page.locator('[data-test="nav-group-traces"]')).toBeVisible({ timeout: 30000 });
  }

  async hideFromDialog() {
    await this.openDialog();
    await this.hideFeaturesSwitch.click();
    await expect(this.dialog).toBeHidden({ timeout: 10000 });
  }

  /** Reopens the dialog and asserts the opt-out switch shows `on`; leaves the dialog open. */
  async openDialogExpectHideSwitch(on) {
    await this.openDialog();
    await expect(this.hideFeaturesSwitchControl).toBeVisible({ timeout: 10000 });
    if (on) {
      await expect(this.hideFeaturesSwitchControl).toBeChecked();
    } else {
      await expect(this.hideFeaturesSwitchControl).not.toBeChecked();
    }
  }

  /** Turns the opt-out off from the already open dialog, which stays open. */
  async showFromDialog() {
    await this.hideFeaturesSwitch.click();
    await expect(this.hideFeaturesSwitchControl).not.toBeChecked();
    await expect(this.dialog).toBeVisible();
  }

  /** A locked nav row and a locked rail item are the sampled lock markers; `visible` false expects both gone. */
  async expectNavLock(group, item, visible) {
    await this.expectAppReady();
    await this.page.locator(`[data-test="nav-group-${group}"]`).hover();
    const row = this.page.locator(`[data-test="nav-group-item-${item}-locked"]`);
    if (visible) {
      await expect(row.first()).toBeVisible({ timeout: 10000 });
    } else {
      await expect(row).toHaveCount(0);
      await expect(this.lockMarkers).toHaveCount(0);
    }
  }

  async expectRailLock(dataTest, visible) {
    const item = this.sectionRail.locator(`[data-test="${dataTest}-locked"]`);
    if (visible) {
      await expect(item).toBeVisible({ timeout: 15000 });
    } else {
      await expect(this.sectionRail).toBeVisible({ timeout: 15000 });
      await expect(item).toHaveCount(0);
    }
  }
}
