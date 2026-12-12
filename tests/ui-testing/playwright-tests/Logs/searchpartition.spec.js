const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const logData = require("../../fixtures/log.json");
const { ingestTestData } = require('../utils/data-ingestion.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');

async function applyQuery(pm) {
  // CRITICAL: Search preparation wait - allows histogram query partitioning to initialize
  // Wait for query button to be visible, then run query and wait for the
  // execution to complete. runQueryAndWaitForResults keys off the button's
  // UI state (Run -> Cancel -> Run) so it correctly waits for any in-flight
  // auto-search to settle before clicking, then waits for the new search.
  await pm.logsPage.expectRefreshButtonVisible();
  await pm.logsPage.runQueryAndWaitForResults();
}

test.describe("Search Partition Tests", () => {
  test.describe.configure({ mode: 'parallel' });
  let pm; // Page Manager instance

  test.beforeEach(async ({ page }, testInfo) => {
    // Initialize test setup
    testLogger.testStart(testInfo.title, testInfo.file);
    
    // Navigate to base URL with authentication
    await navigateToBase(page);
    pm = new PageManager(page);
    
    // CRITICAL: Post-authentication stabilization wait
    await page.waitForLoadState('domcontentloaded');

    // Ingest test data for partition testing (preserve exact logic)
    await ingestTestData(page);

    // Navigate to logs page and setup for partition testing
    await page.goto(
      `${logData.logsUrl}?org_identifier=${getOrgIdentifier()}`
    );
    await page.waitForLoadState('domcontentloaded');
    await pm.logsPage.selectStream("e2e_automate");
    await applyQuery(pm);
    
    testLogger.info('Search partition test setup completed');
  });

  test("should verify search partition and search API calls for histogram query", {
    tag: ['@searchPartition', '@logs', '@all']
  }, async ({ page }) => {
    testLogger.info('Testing search partition and histogram query functionality');
    
    const histogramQuery = `SELECT histogram(_timestamp) as "x_axis_1", count(distinct(kubernetes_container_name)) as "y_axis_1" FROM "e2e_automate" GROUP BY x_axis_1 ORDER BY x_axis_1 ASC`;
    
    // Setup and execute query
    await pm.logsPage.executeHistogramQuery(histogramQuery);

    await pm.logsPage.toggleHistogramAndExecute();
    testLogger.info('Testing streaming mode response verification');

    await pm.logsPage.clickRunQueryButtonAndVerifyStreamingResponse();

    testLogger.info('Streaming mode verification completed');

    // Verify histogram state
    await pm.logsPage.verifyHistogramState();
    testLogger.info('Histogram state verification completed');
  });

  test.afterEach(async ({ page }) => {
    try {
      // await pm.commonActions.flipStreaming();
      testLogger.info('Streaming flipped after test');
    } catch (error) {
      testLogger.warn('Streaming flip failed', { error: error.message });
    }
  });
});

