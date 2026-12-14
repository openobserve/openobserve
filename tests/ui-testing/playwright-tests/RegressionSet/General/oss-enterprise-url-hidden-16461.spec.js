const { test, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

// #16856 (#16461), reworked for #17233: on OSS an Enterprise-only URL renders the 404 page, not an upgrade screen.
// Alert Calibration and Backfill are covered by their own specs.
const HIDDEN_PAGES = [
  { route: 'logs/inspector', key: 'searchInspector' },
  { route: 'logs/search-scheduler', key: 'scheduledSearch' },
  { route: 'downtimes', key: 'downtimes' },
  { route: 'alert-sources', key: 'incidents' },
  { route: 'alerts/anomaly/add', key: 'anomalyDetection' },
  { route: 'alerts/import-semantic-groups', key: 'semanticGroups' },
  { route: 'ai/shared/regression-token', key: 'aiAssistant' },
  { route: 'synthetic/private-locations/regression-location', key: 'privateLocations' },
  { route: 'infra/databases/deadlocks', key: 'dbmInsights' },
  { route: 'infra/databases/blocking', key: 'dbmInsights' },
  { route: 'infra/databases/table-health', key: 'dbmInsights' },
];

test.describe("OSS Enterprise page hidden Regression", () => {
  test.describe.configure({ mode: 'parallel' });
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    const edition = await pm.editionFeaturesPage.detectEdition();
    test.skip(edition !== 'opensource', `Runs only on an OSS build (detected: ${edition})`);
  });

  for (const { route, key } of HIDDEN_PAGES) {
    test(`/${route} opened by URL renders the 404 page for ${key} @bug-16461 @P2 @regression @oss`, async () => {
      await pm.routeGuardPage.gotoAppRoute(route);
      await pm.routeGuardPage.expectNotFoundRendered();
      await pm.routeGuardPage.expectEnterpriseLockedAbsent();
      testLogger.info(`/${route} -> 404 page (${key})`);
    });
  }
});
