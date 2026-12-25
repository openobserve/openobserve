const { test } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const { NAV_ROUTES } = require('../../pages/generalPages/navRailPage.js');
const { AccessibilityPage } = require('../../pages/generalPages/accessibilityPage.js');

const TAGS = ['@a11y', '@accessibilityPages', '@enterprise', '@all', '@P1'];

const PAGES = [
  { name: 'service graph', path: '/service-graph', indicator: 'service-graph-toolbar' },
  { name: 'incidents', ...NAV_ROUTES.incidentList },
  { name: 'profiles', ...NAV_ROUTES.profiles },
  { name: 'security', path: '/security/overview', indicator: 'security-overview-title' },
];

test.describe('Enterprise page accessibility', () => {
  test.beforeEach(async ({}, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
  });

  for (const theme of ['light', 'dark']) {
    for (const { name, path, indicator } of PAGES) {
      test(`${name} has no violations in the ${theme} theme`, { tag: TAGS }, async ({ page }) => {
        const a11y = new AccessibilityPage(page);
        await a11y.open(theme, path, indicator);
        await a11y.expectNoViolations(`${name} (${theme})`);
      });
    }
  }
});
