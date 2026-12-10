/**
 * Edition Features Documentation Validation
 *
 * Validates the header edition button ("Get OpenObserve Enterprise (Free)" on OSS,
 * "Edition: Enterprise" on ENT), the EnterpriseUpgradeDialog it opens, and that every
 * feature card opens either that feature's in-product locked page (locked in this build),
 * whose docs button must point at the expected openobserve.ai page, or its docs directly
 * (feature already allowed). The Cloud cards link-check the core features' docs.
 *
 * Exactly one of the two tests (OSS, Cloud) runs per environment: the active edition is
 * detected from the rendered header button label (see
 * EditionFeaturesPage.detectEdition) — the button label is the most direct
 * signal of what the user sees and tolerates frontend/backend build mismatches
 * (e.g. an OSS frontend bundle served by an enterprise backend).
 */

const { test, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const testLogger = require('../utils/test-logger.js');
const {
  ENTERPRISE_FEATURES,
  CLOUD_CORE_FEATURES,
  HERO_LINKS,
} = require('../../pages/generalPages/editionFeaturesPage.js');

test.describe.configure({ mode: 'serial' });

test.describe('Edition Features Documentation Validation', () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test('OSS - validate enterprise upsell dialog and feature documentation links', {
    tag: ['@editionFeatures', '@all', '@oss'],
  }, async ({ page }) => {
    const edition = await pm.editionFeaturesPage.detectEdition();
    test.skip(edition !== 'opensource', `Runs only on OSS build (detected: ${edition})`);
    test.setTimeout(360000); // 8 sampled feature pages plus hero links

    await pm.editionFeaturesPage.validateEditionDialog({
      buttonLabel: 'Get OpenObserve Enterprise (Free)',
      features: ENTERPRISE_FEATURES,
      featuresLocked: true,
      hero: {
        heroTitle: 'Get Enterprise edition',
        badgePattern: /Free up to 50 GB per day/,
        primaryButtonText: 'Download now',
        featuresTitle: 'Unlock All Enterprise Features',
        hasLearnMore: true,
      },
      heroLinkButtons: [
        {
          label: 'Download now',
          locator: (ef) => ef.primaryButton,
          expectedPath: HERO_LINKS.download_resources.expectedPath,
        },
        {
          label: 'Learn More',
          locator: (ef) => ef.learnMoreButton,
          expectedPath: HERO_LINKS.ent_install_guide.expectedPath,
        },
      ],
    }, () => navigateToBase(page));

    testLogger.info('OSS edition features validation completed');
  });

  test('Cloud - validate features dialog and feature documentation links', {
    tag: ['@editionFeatures', '@all', '@cloud'],
  }, async ({ page }) => {
    const edition = await pm.editionFeaturesPage.detectEdition();
    test.skip(edition !== 'cloud', `Runs only on Cloud build (detected: ${edition})`);
    test.setTimeout(360000); // 11 core feature link navigations

    await pm.editionFeaturesPage.validateEditionDialog({
      buttonLabel: 'OpenObserve Features',
      features: CLOUD_CORE_FEATURES,
      cloudLayout: true,
      featuresTitle: 'OpenObserve Cloud Features',
      heroLinkButtons: [],
    }, () => navigateToBase(page));

    testLogger.info('Cloud edition features validation completed');
  });
});
