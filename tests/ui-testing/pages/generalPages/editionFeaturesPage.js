// editionFeaturesPage.js - Page Object for the Enterprise Upgrade / Edition dialog
// Covers the header edition button (data-test="upgrade-to-enterprise-btn") and the
// EnterpriseUpgradeDialog feature list with o2.ws documentation short links.
import { expect } from '@playwright/test';
import { BRAND } from '../../utils/brand.js';
const testLogger = require('../../playwright-tests/utils/test-logger.js');

// Enterprise features rendered in the dialog for OSS and ENT builds (non-cloud layout).
// Source of truth: web/src/components/EnterpriseUpgradeDialog.vue (FEATURE_LINKS + enterpriseFeatures).
// expectedPath = fragment that must appear in the final openobserve.ai URL after the
// o2.ws redirect (resolved live on 2026-06-10).
// NOTE: workload_mgmt, query_opt, ai_assistant and telemetry_corr currently fall back
// to the /docs/ homepage — no dedicated short link is configured for them yet.
export const ENTERPRISE_FEATURES = [
  { name: 'Single Sign On', slug: 'sso', beta: false, ha: true, expectedPath: '/docs/user-guide/account-administration/identity-and-access-management/sso/' },
  { name: 'Role Based Access Control', slug: 'rbac', beta: false, ha: true, expectedPath: '/docs/user-guide/account-administration/identity-and-access-management/role-based-access-control/' },
  { name: 'Federated Search / Supercluster', slug: 'fed_search', beta: false, ha: true, expectedPath: '/docs/user-guide/data-exploration/federated-search/' },
  { name: 'Query Management', slug: 'query_mgmt', beta: false, ha: false, expectedPath: '/docs/user-guide/account-administration/management/query-management/' },
  { name: 'Audit Trail', slug: 'audit_trail', beta: false, ha: false, expectedPath: '/docs/user-guide/account-administration/management/audit-trail/' },
  { name: 'Sensitive Data Redaction', slug: 'data_redact', beta: false, ha: false, expectedPath: '/docs/user-guide/account-administration/management/sensitive-data-redaction/' },
  { name: 'Pipeline Remote Destinations', slug: 'pipeline_remote', beta: false, ha: false, expectedPath: '/docs/user-guide/data-processing/pipelines/remote-destination/' },
  { name: 'Incident Management', slug: 'incident_mgmt', beta: true, ha: true, expectedPath: '/docs/user-guide/analytics/incidents/' },
  // sre_agent: o2.ws redirect resolves to /docs/administration/deployment/sre-agent-setup-guide/
  // but that page issues a client-side redirect to /docs/enterprise-setup/sre-agent/ — assert
  // the final user-visible URL.
  { name: `${BRAND.autoInvestigate} (${BRAND.aiSre})`, slug: 'sre_agent', beta: true, ha: true, expectedPath: '/docs/enterprise-setup/sre-agent/' },
  { name: BRAND.autobot, slug: 'ai_assistant', beta: true, ha: true, expectedPath: '/docs/' },
  { name: 'Anomaly Detection', slug: 'anomaly_detect', beta: true, ha: false, expectedPath: '/docs/user-guide/analytics/alerts/anomaly-detection/' },
  { name: 'Metrics Auto Downsampling', slug: 'metrics_downsample', beta: false, ha: false, expectedPath: '/docs/user-guide/data-exploration/metrics/downsampling-metrics/' },
  { name: 'Log Patterns', slug: 'log_patterns', beta: false, ha: false, expectedPath: '/blog/log-patterns-automatic-pattern-extraction-faster-analysis/' },
  { name: 'Rate Limiting', slug: 'rate_limit', beta: false, ha: false, expectedPath: '/docs/user-guide/account-administration/identity-and-access-management/quotas/how-quotas-work/' },
  { name: 'Logs, Metrics & Traces Correlation', slug: 'telemetry_corr', beta: false, ha: false, expectedPath: '/docs/' },
  { name: 'Service Graph', slug: 'service_maps', beta: false, ha: false, expectedPath: '/docs/user-guide/data-exploration/traces/service-graph/' },
];

// Cloud-only card: v-show hides it on OSS/ENT, so it stays in the DOM there.
export const CLOUD_ONLY_FEATURE = { name: 'Bring Your Own Bucket', slug: 'byob', beta: true, ha: false, expectedPath: '/docs/administration/maintenance/storage-management/bring-your-own-bucket/' };

// Cloud grid = coreFeatures + enterpriseFeatures (useEnterpriseOfferContent.ts); paths resolved live 2026-12-01.
// The cloud layout renders no HA badges, so ha is false throughout.
export const CLOUD_FEATURES = [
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
  // With the assistant available (as on Cloud) its card routes to Home's AI tab instead of the docs.
  ...ENTERPRISE_FEATURES.map((feature) =>
    feature.slug === 'ai_assistant'
      ? { ...feature, ha: false, expectedPath: undefined, inAppPanel: '[data-test="home-ai-panel"]' }
      : { ...feature, ha: false },
  ),
  CLOUD_ONLY_FEATURE,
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

  // A card added in the UI without a test entry fails here instead of going unchecked.
  async expectVisibleFeatureCount(count) {
    await expect(this.featureItems.filter({ visible: true })).toHaveCount(count);
  }

  async expectFeatureCard({ name, beta, ha }, cloudLayout = false) {
    const item = this.getFeatureItem(name, cloudLayout);
    await expect(item, `Feature card "${name}" should be visible`).toBeVisible();
    if (!cloudLayout) {
      await expect(item.locator('[data-test="enterprise-upgrade-feature-external-link"]'), `"${name}" should show external link icon`).toBeVisible();
    }
    if (beta) {
      await expect(item.locator('[data-test="enterprise-upgrade-feature-beta-badge"]'), `"${name}" should show BETA badge`).toBeVisible();
    }
    if (ha) {
      await expect(item.locator('[data-test="enterprise-upgrade-feature-ha-badge"]'), `"${name}" should show HA badge`).toBeVisible();
    }
  }

  async expectCloudOnlyFeatureVisibility(cloudLayout) {
    const item = this.getFeatureItem(CLOUD_ONLY_FEATURE.name, cloudLayout);
    if (cloudLayout) {
      await expect(item, `"${CLOUD_ONLY_FEATURE.name}" must be shown on Cloud`).toBeVisible();
    } else {
      await expect(item, `"${CLOUD_ONLY_FEATURE.name}" must stay hidden outside Cloud`).toBeHidden();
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

  // The card navigates inside the app and closes the dialog, so reopen it for the cards after it.
  async expectFeatureOpensInApp({ name, inAppPanel }, cloudLayout = false) {
    const item = this.getFeatureItem(name, cloudLayout);
    await item.scrollIntoViewIfNeeded();
    await item.click();
    await expect(this.dialog, `"${name}" should close the dialog when it opens in the app`).toBeHidden({ timeout: 10000 });
    // Home drops its home_tab query on mount, so the open panel is the stable proof, not the URL.
    await expect(this.page.locator(inAppPanel), `"${name}" should open its in-app page`).toBeVisible({ timeout: 15000 });
    testLogger.info('Feature opened in app', { feature: name, url: this.page.url() });
    await this.openDialog();
  }

  // Soft link assertions, so one broken link reports alongside the rest.
  async validateEditionDialog({ buttonLabel, features, cloudLayout = false, featuresTitle, hero, heroLinkButtons }) {
    testLogger.step(`Verifying header button label: ${buttonLabel}`);
    await this.expectEditionButtonLabel(buttonLabel);

    testLogger.step('Opening enterprise features dialog');
    await this.openDialog();
    if (cloudLayout) {
      await this.expectCloudLayout(featuresTitle);
    } else {
      await this.expectHero(hero);
    }

    testLogger.step(`Validating ${features.length} feature cards`);
    await this.expectVisibleFeatureCount(features.length);
    for (const feature of features) {
      await this.expectFeatureCard(feature, cloudLayout);
    }
    await this.expectCloudOnlyFeatureVisibility(cloudLayout);

    testLogger.step('Verifying documentation link navigation for every feature');
    for (const feature of features) {
      if (feature.inAppPanel) {
        await this.expectFeatureOpensInApp(feature, cloudLayout);
        continue;
      }
      const finalUrl = await this.captureFeatureLinkUrl(feature.name, cloudLayout);
      testLogger.info(`Feature link resolved`, { feature: feature.name, slug: feature.slug, finalUrl });
      expect
        .soft(finalUrl, `"${feature.name}" (o2.ws/${feature.slug}) should land on openobserve.ai`)
        .toContain('openobserve.ai');
      expect
        .soft(finalUrl, `"${feature.name}" (o2.ws/${feature.slug}) should land on ${feature.expectedPath}`)
        .toContain(feature.expectedPath);
    }

    for (const heroLink of heroLinkButtons) {
      testLogger.step(`Verifying hero button link: ${heroLink.label}`);
      const finalUrl = await this.clickAndCapturePopupUrl(heroLink.locator(this));
      testLogger.info('Hero button link resolved', { button: heroLink.label, finalUrl });
      expect
        .soft(finalUrl, `"${heroLink.label}" should land on openobserve.ai`)
        .toContain('openobserve.ai');
      expect
        .soft(finalUrl, `"${heroLink.label}" should land on ${heroLink.expectedPath}`)
        .toContain(heroLink.expectedPath);
    }
  }
}
