const { test, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const testLogger = require('../utils/test-logger.js');
const { ENTERPRISE_FEATURES, HERO_LINKS } = require('../../pages/generalPages/editionFeaturesPage.js');

test.describe.configure({ mode: 'serial' });

test.describe('Edition Features Documentation Validation', () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test('ENT - validate edition dialog and feature documentation links', {
    tag: ['@editionFeatures', '@all', '@enterprise'],
  }, async ({ page }) => {
    test.setTimeout(360000); // 8 sampled feature pages plus hero links

    // Asserts the no-license dialog variant ("Get Free License") — the CI/dev
    // enterprise environment runs without a license. A licensed environment
    // shows "Manage License" + "Contact Sales" and will fail here loudly.
    await pm.editionFeaturesPage.validateEditionDialog({
      buttonLabel: 'Edition: Enterprise',
      features: ENTERPRISE_FEATURES,
      featuresLocked: false,
      hero: {
        heroTitle: 'Enterprise Features',
        badgePattern: /Free up to \d+GB \/ day/,
        primaryButtonText: 'Get Free License',
        featuresTitle: 'Available Enterprise Features',
        hasLearnMore: true,
      },
      heroLinkButtons: [
        // "Get Free License" intentionally not clicked: it switches the active
        // org to the meta org and navigates to the license page (mutates state).
        {
          label: 'Learn More',
          locator: (ef) => ef.learnMoreButton,
          expectedPath: HERO_LINKS.license_guide.expectedPath,
        },
      ],
    }, () => navigateToBase(page));

    testLogger.info('Enterprise edition features validation completed');
  });
});
