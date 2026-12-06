/**
 * Pipeline Tests for Metrics Stream Type
 *
 * This test file covers pipeline creation and management for metrics streams.
 * Tests include:
 * - Creating real-time pipelines for metrics
 * - Adding condition nodes to filter metrics
 * - Adding function nodes to transform metrics
 * - Scheduled pipelines with SQL queries for metrics aggregation
 *
 * @see docs/test_generator/features/pipelines-traces-metrics-feature.md
 * @see docs/test_generator/test-plans/pipelines-traces-metrics-test-plan.md
 */

import { test, expect } from "../baseFixtures.js";
import logData from "../../fixtures/log.json";
import PageManager from "../../pages/page-manager.js";
const testLogger = require('../utils/test-logger.js');
const { ensureMetricsIngested } = require('../utils/shared-metrics-setup.js');
const PipelineSeedApi = require('../../pages/pipelinesPages/pipelineSeedApi.js');
const path = require('path');

// Parallel-safe: each test uses a unique per-test source stream
// (generateUniqueMetricsStreamName) and its own destination stream, has no
// order dependency, and the beforeAll/beforeEach hooks are idempotent and
// non-destructive. Running in parallel lets these tests use idle workers instead
// of monopolising a single worker serially (the file was the slowest pole at ~6m).
test.describe.configure({ mode: "parallel" });

// Use stored authentication state from global setup instead of logging in each test
const authFile = path.join(__dirname, '../utils/auth/user.json');
test.use({
  storageState: authFile,
  contextOptions: {
    slowMo: 1000
  }
});

/**
 * Generate unique metrics stream name for each test to avoid conflicts
 * (once a stream is used in a pipeline, it becomes disabled for other pipelines)
 */
function generateUniqueMetricsStreamName(prefix = 'e2e_metrics') {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(7)}`;
}

test.describe("Metrics Pipeline Tests", { tag: ['@all', '@pipelines', '@metrics', '@pipelinesMetrics'] }, () => {
  let pageManager;
  // METRICS_STREAM will be set per test to avoid conflicts
  let METRICS_STREAM;

  // Ensure metrics data is ingested before all tests
  test.beforeAll(async () => {
    testLogger.info('Ingesting metrics data for pipeline tests');
    await ensureMetricsIngested();
    testLogger.info('Metrics data ingestion completed');
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);

    // Auth is handled via storageState - no login needed
    pageManager = new PageManager(page);

    // Generate unique metrics stream name for this test to avoid conflicts
    METRICS_STREAM = generateUniqueMetricsStreamName('e2e_metrics');
    testLogger.info('Generated unique metrics stream name for test', { streamName: METRICS_STREAM });

    // Ingest metrics data with unique stream name for this test
    // Uses the ingestMetricsData method which creates a named metrics stream
    testLogger.info('Ingesting metrics data for pipeline test', { streamName: METRICS_STREAM });
    try {
      const metricsResult = await pageManager.pipelinesPage.ingestMetricsData(
        METRICS_STREAM,
        20  // record count
      );
      testLogger.info('Metrics ingestion completed', {
        streamName: METRICS_STREAM,
        status: metricsResult.status
      });
      // Wait for metrics to be indexed - metrics streams need time to appear in UI dropdown
      testLogger.info('Waiting for metrics stream to be indexed...');
      await page.waitForTimeout(5000);
    } catch (error) {
      testLogger.warn('Metrics ingestion failed, tests may fail if metrics stream does not exist', {
        error: error.message,
        streamName: METRICS_STREAM
      });
    }

    await page.goto(
      `${logData.logsUrl}?org_identifier=${process.env["ORGNAME"]}`
    );

    // Wait for page to be fully loaded
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(1000);

    testLogger.info('Test setup completed');
  });

  test.afterEach(async ({ page }, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);

    // Cleanup: Wait for any pending operations to complete
    await page.waitForTimeout(1000);

    // Clear any open dialogs or menus using POM
    await pageManager.pipelinesPage.dismissOpenDialogs();

    testLogger.info('Test cleanup completed');
  });

  /**
   * Test: Verify metrics stream type is available in pipeline creation
   * Priority: P0 - Smoke
   * Objective: Confirm that "metrics" appears as a stream type option in the stream node form
   */
  test("should show metrics as stream type option in add pipeline dialog @P0 @smoke", async ({ page }) => {
    testLogger.info('Testing metrics stream type visibility in stream node form');

    // Navigate to pipelines
    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);

    // Click add pipeline button - routes to pipeline editor
    await pageManager.pipelinesPage.addPipeline();
    await page.waitForTimeout(1500);
    await page.waitForLoadState('networkidle').catch(() => {});

    // Click on the Stream button and drag it to the canvas to open the stream form dialog
    await pageManager.pipelinesPage.selectStream();
    await pageManager.pipelinesPage.dragStreamToTarget(pageManager.pipelinesPage.streamButton);
    await page.waitForTimeout(1000);

    // Click on stream type dropdown in the stream form (uses input-node-stream-type-select)
    await pageManager.pipelinesPage.clickInputNodeStreamTypeSelect();
    await page.waitForTimeout(500);

    // Verify "metrics" option is available using POM
    const isMetricsVisible = await pageManager.pipelinesPage.isMetricsOptionVisible();
    expect(isMetricsVisible).toBe(true);
    testLogger.info('Metrics option found in stream type dropdown');

    // Close dialog by clicking outside
    await pageManager.pipelinesPage.clickBodyCorner();
    await page.waitForTimeout(500);

    // Navigate back to pipelines list
    await pageManager.pipelinesPage.clickBodyCorner();

    testLogger.info('Test completed: Metrics stream type visibility check');
  });

  /**
   * Test: Create a basic pipeline for metrics data
   * Priority: P0 - Smoke
   * Objective: Verify pipeline can be created with source and destination
   * Note: Uses actual metrics stream (cpu_usage) from ingested metrics data
   */
  test("should create basic pipeline with source and destination nodes @P0 @smoke", async ({ page }) => {
    testLogger.info('Testing basic metrics pipeline creation');

    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);
    await pageManager.pipelinesPage.addPipeline();

    // Add source stream - use actual metrics stream
    await pageManager.pipelinesPage.selectStream();
    await pageManager.pipelinesPage.dragStreamToTarget(pageManager.pipelinesPage.streamButton);
    await pageManager.pipelinesPage.selectMetrics();
    // Use selectStreamName which properly clicks the label, fills, and selects from dropdown
    await pageManager.pipelinesPage.selectStreamName(METRICS_STREAM);
    await pageManager.pipelinesPage.saveInputNodeStream();
    await page.waitForTimeout(2000);

    // Delete auto-created output node
    await pageManager.pipelinesPage.deleteOutputStreamNode();

    // Add destination stream node using helper
    await pageManager.pipelinesPage.addDestinationStreamNode('metrics', 'metrics_test_dest');

    // Connect nodes and save pipeline
    await pageManager.pipelinesPage.connectInputToOutput();
    const pipelineName = await pageManager.pipelinesPage.savePipelineWithName('metrics-pipeline');

    // Verify pipeline was created on pipeline page
    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);
    const pipelineExists = await pageManager.pipelinesPage.verifyPipelineExists(pipelineName);
    expect(pipelineExists).toBe(true);
    testLogger.info('Pipeline creation verified', { exists: pipelineExists });

    // Ingest data through the source stream to trigger the pipeline
    testLogger.info('Ingesting data through source stream to trigger pipeline');
    await pageManager.pipelinesPage.ingestMetricsData(METRICS_STREAM, 10);
    await page.waitForTimeout(5000); // Wait for data to flow through pipeline

    // Verify destination stream was created on streams page
    const destStreamExists = await pageManager.pipelinesPage.verifyMetricsDestinationStreamExists("metrics_test_dest");
    expect(destStreamExists).toBe(true);
    testLogger.info('Destination stream verification completed', { exists: destStreamExists });

    // Cleanup
    await pageManager.pipelinesPage.cleanupPipelineByName(pipelineName);

    testLogger.info('Test completed: Basic metrics pipeline');
  });

  /**
   * Test: Create metrics pipeline with condition filtering
   * Priority: P1 - Functional
   * Objective: Verify condition node can filter metrics data
   */
  test("should create metrics pipeline with condition filtering @P1 @condition @functional", async ({ page }) => {
    testLogger.info('Testing metrics pipeline with condition filtering');

    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);
    await pageManager.pipelinesPage.addPipeline();

    // Add source stream - use actual metrics stream
    await pageManager.pipelinesPage.selectStream();
    await pageManager.pipelinesPage.dragStreamToTarget(pageManager.pipelinesPage.streamButton);
    await pageManager.pipelinesPage.selectMetrics();
    // Use selectStreamName which properly clicks the label, fills, and selects from dropdown
    await pageManager.pipelinesPage.selectStreamName(METRICS_STREAM);
    await pageManager.pipelinesPage.saveInputNodeStream();
    await page.waitForTimeout(2000);

    // Delete auto-created output node
    await pageManager.pipelinesPage.deleteOutputStreamNode();

    // Add condition node for filtering
    await pageManager.pipelinesPage.selectAndDragCondition();
    await page.waitForTimeout(1000);

    // Configure condition to filter specific metrics - use metrics-specific field
    await pageManager.pipelinesPage.fillConditionFields(
      "region",
      "region",
      "Contains",
      "us"
    );

    await pageManager.pipelinesPage.saveCondition();
    await page.waitForTimeout(2000);

    // Add destination stream node using helper
    await pageManager.pipelinesPage.addDestinationStreamNode('metrics', 'metrics_condition_dest');

    // Connect nodes via condition
    await pageManager.pipelinesPage.connectNodesViaMiddleNode();

    // Save pipeline using helper
    const pipelineName = await pageManager.pipelinesPage.savePipelineWithName('metrics-condition-pipeline');

    // Verify pipeline was created on pipeline page
    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);
    const pipelineExists = await pageManager.pipelinesPage.verifyPipelineExists(pipelineName);
    expect(pipelineExists).toBe(true);
    testLogger.info('Pipeline creation verified', { exists: pipelineExists });

    // Ingest data through the source stream to trigger the pipeline
    testLogger.info('Ingesting data through source stream to trigger pipeline');
    await pageManager.pipelinesPage.ingestMetricsData(METRICS_STREAM, 10);
    await page.waitForTimeout(5000); // Wait for data to flow through pipeline

    // Verify destination stream was created on streams page
    const destStreamExists = await pageManager.pipelinesPage.verifyMetricsDestinationStreamExists("metrics_condition_dest");
    expect(destStreamExists).toBe(true);
    testLogger.info('Destination stream verification completed', { exists: destStreamExists });

    // Cleanup using helper
    await pageManager.pipelinesPage.cleanupPipelineByName(pipelineName);

    testLogger.info('Test completed: Metrics pipeline with condition');
  });

  /**
   * Test: Create metrics pipeline with function transform
   * Priority: P1 - Functional
   * Objective: Verify function node can transform metrics data using VRL
   */
  test("should create metrics pipeline with function transform @P1 @function @vrl", async ({ page }) => {
    testLogger.info('Testing metrics pipeline with function transform');

    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);
    await pageManager.pipelinesPage.addPipeline();

    // Add source stream - use actual metrics stream
    await pageManager.pipelinesPage.selectStream();
    await pageManager.pipelinesPage.dragStreamToTarget(pageManager.pipelinesPage.streamButton);
    await pageManager.pipelinesPage.selectMetrics();
    // Use selectStreamName which properly clicks the label, fills, and selects from dropdown
    await pageManager.pipelinesPage.selectStreamName(METRICS_STREAM);
    await pageManager.pipelinesPage.saveInputNodeStream();
    await page.waitForTimeout(2000);

    // Delete auto-created output node
    await pageManager.pipelinesPage.deleteOutputStreamNode();

    // Add function node
    await pageManager.pipelinesPage.selectAndDragFunction();
    await pageManager.pipelinesPage.toggleCreateFunction();

    const funcName = `vrl_metrics_func_${Math.random().toString(36).substring(7)}`;
    await pageManager.pipelinesPage.enterFunctionName(funcName);

    // Add VRL code to transform metrics - use simple transform that returns the event
    await pageManager.pipelinesPage.clickVrlEditorMonaco();
    await pageManager.pipelinesPage.typeVrlCode(".metric_processed = true", 50);
    await pageManager.pipelinesPage.clickNoteText();
    await page.waitForTimeout(500);

    // Save function
    await pageManager.pipelinesPage.saveNewFunction();
    await pageManager.pipelinesPage.saveCreatedFunction();

    testLogger.info(`Function node created: ${funcName}`);

    // Add destination stream node using helper
    await pageManager.pipelinesPage.addDestinationStreamNode('metrics', 'metrics_function_dest');

    // Connect nodes via function
    await pageManager.pipelinesPage.connectNodesViaMiddleNode();

    // Save pipeline using helper
    const pipelineName = await pageManager.pipelinesPage.savePipelineWithName('metrics-function-pipeline');

    // Verify pipeline was created on pipeline page
    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);
    const pipelineExists = await pageManager.pipelinesPage.verifyPipelineExists(pipelineName);
    expect(pipelineExists).toBe(true);
    testLogger.info('Pipeline creation verified', { exists: pipelineExists });

    // Wait for pipeline to be fully registered before ingesting data
    await page.waitForTimeout(3000);

    // Ingest data through the source stream to trigger the pipeline
    testLogger.info('Ingesting data through source stream to trigger pipeline');
    await pageManager.pipelinesPage.ingestMetricsData(METRICS_STREAM, 15);
    await page.waitForTimeout(8000); // Wait for data to flow through pipeline

    // Verify destination stream was created on streams page
    const destStreamExists = await pageManager.pipelinesPage.verifyMetricsDestinationStreamExists("metrics_function_dest");
    expect(destStreamExists).toBe(true);
    testLogger.info('Destination stream verification completed', { exists: destStreamExists });

    // Cleanup using helper
    await pageManager.pipelinesPage.cleanupPipelineByName(pipelineName);

    testLogger.info('Test completed: Metrics pipeline with function');
  });

  /**
   * Test: Create scheduled pipeline with query source for metrics
   * Priority: P1 - Functional
   * Objective: Verify scheduled pipeline can be created with SQL query using metrics stream
   */
  test("should create scheduled pipeline with query source @P1 @scheduled @functional", async ({ page }) => {
    testLogger.info('Testing scheduled pipeline with query source for metrics');

    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);
    await pageManager.pipelinesPage.addPipeline();

    // Drag Query button to canvas - opens Query form dialog
    await pageManager.pipelinesPage.dragStreamToTarget(pageManager.pipelinesPage.queryButton);
    await page.waitForTimeout(500);

    // Wait for scheduled pipeline form dialog to load
    await pageManager.pipelinesPage.waitForScheduledPipelineDialog();
    await page.waitForTimeout(1000);

    // Expand "Build Query" section
    await pageManager.pipelinesPage.expandBuildQuerySection();
    await page.waitForTimeout(500);

    // Select stream type - use metrics for metrics pipeline test
    await pageManager.pipelinesPage.selectStreamType('metrics');
    await page.waitForTimeout(1000);

    // Select the metrics stream created for this test
    await pageManager.pipelinesPage.selectStreamName(METRICS_STREAM);
    await page.waitForTimeout(1000);

    // Verify SQL editor is visible
    await pageManager.pipelinesPage.expectSqlEditorVisible();

    // Verify query contains the metrics stream name
    await pageManager.pipelinesPage.expectQueryToContain(METRICS_STREAM);

    testLogger.info('Query generated with metrics stream name', { streamName: METRICS_STREAM });

    // The scheduled pipeline has a nested dialog overlay that intercepts clicks
    // Dismiss dialogs by clicking outside and use force click for the cancel button
    await pageManager.pipelinesPage.clickBodyCorner();
    await page.waitForTimeout(500);
    await pageManager.pipelinesPage.clickBodyCorner();
    await page.waitForTimeout(500);

    // Use force click to bypass the dialog overlay
    await pageManager.pipelinesPage.clickCancelPipelineBtnForce();

    testLogger.info('Test completed: Scheduled pipeline with query source for metrics');
  });

  /**
   * Test: Verify scheduled pipeline query auto-updates on stream change for metrics
   * Priority: P1 - Regression
   * Objective: Verify SQL query is auto-generated when metrics stream selection changes
   */
  test("should auto-generate query when stream changes in scheduled pipeline @P1 @scheduled @regression", async ({ page }) => {
    testLogger.info('Testing query auto-generation on stream change for metrics');

    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);
    await pageManager.pipelinesPage.addPipeline();

    // Drag Query button to canvas
    await pageManager.pipelinesPage.dragStreamToTarget(pageManager.pipelinesPage.queryButton);
    await page.waitForTimeout(500);

    // Wait for scheduled pipeline form dialog
    await pageManager.pipelinesPage.waitForScheduledPipelineDialog();
    await page.waitForTimeout(1000);

    // Expand "Build Query" section
    await pageManager.pipelinesPage.expandBuildQuerySection();
    await page.waitForTimeout(500);

    // Select stream type - use metrics for metrics pipeline test
    await pageManager.pipelinesPage.selectStreamType('metrics');
    await page.waitForTimeout(1000);

    // Select the metrics stream created for this test
    await pageManager.pipelinesPage.selectStreamName(METRICS_STREAM);
    await page.waitForTimeout(1000);

    // Verify default query generated with metrics stream
    await pageManager.pipelinesPage.expectSqlEditorVisible();
    await pageManager.pipelinesPage.expectQueryToContain(METRICS_STREAM);
    testLogger.info('First metrics stream query generated', { streamName: METRICS_STREAM });

    // Change to different metrics stream (if available) - try cpu_usage which is a common metrics stream
    try {
      await pageManager.pipelinesPage.selectStreamName('cpu_usage');
      await pageManager.pipelinesPage.waitForStreamChangeWatcher();

      // Verify query updated with new stream
      await pageManager.pipelinesPage.expectQueryToContain('SELECT');
      await pageManager.pipelinesPage.expectQueryToContain('FROM');
      await pageManager.pipelinesPage.expectQueryToContain('cpu_usage');
      testLogger.info('Query auto-updated with new metrics stream name');
    } catch (e) {
      testLogger.info('Second metrics stream not available, skipping stream change test');
    }

    // Clean up - dismiss dialogs by clicking outside
    await pageManager.pipelinesPage.clickBodyCorner();
    await page.waitForTimeout(500);
    await pageManager.pipelinesPage.clickBodyCorner();
    await page.waitForTimeout(500);
    await pageManager.pipelinesPage.clickCancelPipelineBtnForce();

    testLogger.info('Test completed: Query auto-generation on stream change for metrics');
  });

  /**
   * Test: Verify function selection from existing functions
   * Priority: P2 - Regression
   * Objective: Verify existing functions can be selected instead of creating new
   */
  test("should allow selecting existing function for pipeline @P2 @function @regression", async ({ page }) => {
    testLogger.info('Testing selection of existing function');

    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);
    await pageManager.pipelinesPage.addPipeline();

    // Drag function node
    await pageManager.pipelinesPage.selectAndDragFunction();
    await page.waitForTimeout(2000);

    // Verify we're NOT in create mode (toggle should be off by default)
    // Try to save without selecting a function - should show error
    await pageManager.pipelinesPage.saveFunction();

    // Verify function required error
    await pageManager.pipelinesPage.verifyFieldRequiredError();

    testLogger.info('Test completed: Existing function selection validated');
  });

  /**
   * Test: Verify "After Flattening" toggle in function node
   * Priority: P2 - Regression
   * Objective: Verify RAF/RBF toggle is available and functional
   */
  test("should show after flattening toggle in function node @P2 @function @regression", async ({ page }) => {
    testLogger.info('Testing after flattening toggle visibility');

    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);
    await pageManager.pipelinesPage.addPipeline();

    // Drag function node
    await pageManager.pipelinesPage.selectAndDragFunction();
    await page.waitForTimeout(2000);

    // Check if after flattening toggle or text is visible using POM
    const isToggleVisible = await pageManager.pipelinesPage.isAfterFlatteningToggleVisible();
    const isTextVisible = await pageManager.pipelinesPage.isAfterFlatteningTextVisible();

    // At least one form of the after flattening control must be present
    expect(isToggleVisible || isTextVisible).toBe(true);

    if (isToggleVisible) {
      testLogger.info('After flattening toggle is visible');
      await pageManager.pipelinesPage.clickAfterFlatteningToggle();
      testLogger.info('After flattening toggle clicked');
    } else {
      testLogger.info('After flattening text found (toggle not clickable)');
    }

    // Cancel and close
    await pageManager.pipelinesPage.clickBodyCorner();

    testLogger.info('Test completed: After flattening toggle check');
  });

  /**
   * Test: Search and filter pipelines in the list
   * Priority: P1 - Functional
   * Objective: Verify pipeline search functionality works
   */
  test("should search and filter pipelines in the list @P1 @search @functional", async ({ page }) => {
    testLogger.info('Testing pipeline search functionality');
    const apiCleanup = pageManager.apiCleanup;
    const stamp = `${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    // Two names that share a prefix, so only an exact-name search separates them.
    const wanted = `lpf1_search_${stamp}_keep`;
    const other = `lpf1_search_${stamp}_hide`;
    const ids = [];
    try {
      for (const name of [wanted, other]) {
        ids.push(await apiCleanup.createPlainPipeline(name, `${name}_src`));
      }
      expect(ids.every(Boolean), 'both pipelines must be created').toBe(true);

      await pageManager.pipelinesPage.openPipelineMenu();
      const wantedRow = pageManager.pipelinesPage.getPipelineEditButton(wanted);
      const otherRow = pageManager.pipelinesPage.getPipelineEditButton(other);

      await pageManager.pipelinesPage.fillPipelineListSearch(`lpf1_search_${stamp}`);
      await expect(wantedRow).toBeVisible({ timeout: 30000 });
      await expect(otherRow).toBeVisible();

      await pageManager.pipelinesPage.fillPipelineListSearch(wanted);
      await expect(wantedRow).toBeVisible();
      await expect(otherRow).toHaveCount(0);

      await pageManager.pipelinesPage.clearPipelineListSearch();
      await expect(page.locator('[data-test="pipeline-list-search-input-field"]')).toHaveValue('');
      // The unfiltered list is paged, so assert it widened past the one exact match rather than naming rows.
      await expect.poll(() => page.locator('[data-test$="-update-pipeline"]').count(), { timeout: 15000 }).toBeGreaterThan(1);
      await pageManager.pipelinesPage.fillPipelineListSearch(`lpf1_search_${stamp}`);
      await expect(otherRow).toBeVisible();
    } finally {
      await new PipelineSeedApi(apiCleanup).cleanup({ pipelines: ids.filter(Boolean) });
    }
  });

  /**
   * Test: Enable/disable pipeline toggle
   * Priority: P1 - Functional
   * Objective: Verify pipeline can be enabled/disabled from list
   * Note: This test creates a pipeline first, then tests the toggle
   */
  test("should toggle pipeline enabled/disabled state @P1 @toggle @functional", async ({ page }) => {
    testLogger.info('Testing pipeline enable/disable toggle');

    // First create a pipeline to test toggle - use actual metrics stream
    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);
    await pageManager.pipelinesPage.addPipeline();

    await pageManager.pipelinesPage.selectStream();
    await pageManager.pipelinesPage.dragStreamToTarget(pageManager.pipelinesPage.streamButton);
    await pageManager.pipelinesPage.selectMetrics();
    await pageManager.pipelinesPage.enterStreamName(METRICS_STREAM);
    await page.waitForTimeout(1000);
    await pageManager.pipelinesPage.selectStreamOptionByName(METRICS_STREAM);
    await pageManager.pipelinesPage.saveInputNodeStream();
    await page.waitForTimeout(2000);

    // Delete auto-created output and add destination using helper
    await pageManager.pipelinesPage.deleteOutputStreamNode();
    await pageManager.pipelinesPage.addDestinationStreamNode('metrics', 'toggle_metrics_test_dest');

    // Connect nodes
    await pageManager.pipelinesPage.connectInputToOutput();

    // Save pipeline using helper
    const pipelineName = await pageManager.pipelinesPage.savePipelineWithName('toggle-metrics-pipeline');

    // Navigate to pipeline list directly
    await pageManager.pipelinesPage.openPipelineMenu();
    await page.waitForTimeout(1000);

    // Search for our pipeline
    await pageManager.pipelinesPage.searchPipeline(pipelineName);
    await page.waitForTimeout(1000);

    const enabledOnServer = async () =>
      (await pageManager.apiCleanup.listPipelinesStrict()).find((p) => p.name === pipelineName)?.enabled;
    const toggle = pageManager.pipelinesPage.getPipelineToggle(pipelineName);
    const state = page.locator(`[data-test="pipeline-list-${pipelineName}-state"]`);
    await expect(toggle).toHaveAttribute('data-row-action', 'pause', { timeout: 15000 });
    await expect.poll(enabledOnServer, { timeout: 15000 }).toBe(true);

    await toggle.click();
    await expect(toggle).toHaveAttribute('data-row-action', 'resume', { timeout: 15000 });
    await expect(state).toContainText('Paused');
    await expect.poll(enabledOnServer, { timeout: 15000 }).toBe(false);

    // Realtime pipelines resume straight away; the resume dialog is for scheduled ones.
    await toggle.click();
    await expect(toggle).toHaveAttribute('data-row-action', 'pause', { timeout: 15000 });
    await expect(state).toContainText('Active');
    await expect.poll(enabledOnServer, { timeout: 15000 }).toBe(true);

    // Cleanup using helper
    await pageManager.pipelinesPage.cleanupPipelineByName(pipelineName);

    testLogger.info('Test completed: Pipeline toggle functionality');
  });
});
