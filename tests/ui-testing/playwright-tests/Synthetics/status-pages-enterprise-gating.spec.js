// Status pages — the three advanced row-menu items lock on OSS and unlock on Enterprise; build_type from /config is the value the gate reads.

const { test, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const testLogger = require('../utils/test-logger.js');
const { GATED_ITEMS } = require('../../pages/generalPages/statusPagesPage.js');
const { uniqueName } = require('../utils/synthetics-helpers.js');

test.describe.configure({ mode: 'serial' });

test.describe('Status Pages — Enterprise Gating', () => {
  let pm;
  let orgId;
  let seededId;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    orgId = process.env['ORGNAME'] || 'default';
    seededId = null;
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  // The test skips before seeding on a non-OSS build, so only delete when a page was created.
  test.afterEach(async ({ page }) => {
    if (seededId) await pm.statusPagesPage.deleteStatusPage(orgId, seededId);
  });

  test('OSS - status page advanced features are locked', {
    tag: ['@statusPages', '@all', '@oss'],
  }, async ({ page }) => {
    const buildType = await pm.statusPagesPage.detectBuildType(orgId);
    test.skip(buildType !== 'opensource', `Runs only on OSS build (detected: ${buildType})`);

    testLogger.step('Seeding a status page to open its row menu against');
    // The synth_e2e_ prefix lets cleanup.spec.js sweep pages that a crashed run left behind.
    const rowId = await pm.statusPagesPage.seedStatusPage(orgId, uniqueName('status_page', test.info()));
    seededId = rowId;

    testLogger.step('Navigating to Synthetics -> Status Pages');
    await pm.statusPagesPage.navigate(orgId);

    testLogger.step(`Opening the row menu for ${rowId}`);
    await pm.statusPagesPage.openRowMenu(rowId);

    testLogger.step('Verifying all three gated items are disabled with a lock icon');
    await pm.statusPagesPage.expectAllLocked(rowId);

    await page.screenshot({ path: 'test-results/status-pages-oss-locked.png', fullPage: true });
    testLogger.info('OSS status page gating validation completed', { rowId, gated: GATED_ITEMS });
  });
});
