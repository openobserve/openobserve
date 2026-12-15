/**
 * Scheduled Alert Features E2E Tests
 *
 * Tests scheduled alert features:
 * 1. Alert History/Details dialog (with paginated table)
 * 2. Aggregation configuration in Step 2 (QueryConfig)
 * 3. PromQL alert creation with trigger condition
 * 4. SQL preview chart rendering
 * 5. "Would Trigger" evaluation status indicator
 *
 * Module: Alerts
 * Priority: P0-P2
 *
 * Test Coverage:
 * - Test 1: Alert details dialog: open, history, refresh, copy, edit [P0]
 * - Test 2: Create scheduled alert with aggregation via Builder [P0]
 * - Test 3: Create scheduled alert with PromQL query [P1]
 * - Test 4: SQL mode preview renders chart [P1]
 * - Test 5: "Would Trigger" indicator displays for scheduled alerts [P2]
 * - Test 6: Aggregation toggle off clears configuration [P2]
 */

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { ensureMetricsIngested } = require('../utils/shared-metrics-setup.js');
const { getAuthHeaders, getOrgIdentifier } = require('../utils/cloud-auth.js');
const { ingestBase } = require('../utils/ingest-url.js');

// ============================================================================
// TEST DATA CONFIGURATION
// ============================================================================

const RUN_ID = Date.now().toString(36).slice(-4) + Math.random().toString(36).substring(2, 5);

const STREAM_NAME = 'e2e_automate'; // Shared stream used by other alert tests
const METRICS_STREAM_NAME = 'cpu_usage'; // Created by ensureMetricsIngested()
const TEMPLATE_NAME = `e2e_sched_${RUN_ID}_tmpl`;
const DESTINATION_NAME = `e2e_sched_${RUN_ID}_dest`;
const FOLDER_NAME = `E2E Scheduled ${RUN_ID}`;

// ============================================================================
// SETUP HELPER FUNCTIONS (API-based, same pattern as incident-correlation tests)
// ============================================================================

async function apiCall(page, method, path, body = null, base = null) {
    const baseUrl = base || process.env.ZO_BASE_URL || 'http://localhost:5080';
    const headers = getAuthHeaders();

    return page.evaluate(async ({ url, method, headers, body }) => {
        const opts = {
            method,
            headers,
        };
        if (body) opts.body = JSON.stringify(body);
        const resp = await fetch(url, opts);
        const data = await resp.json().catch(() => ({}));
        return { status: resp.status, data };
    }, { url: `${baseUrl}${path}`, method, headers, body });
}

async function ensureTemplate(page) {
    const org = getOrgIdentifier();
    const resp = await apiCall(page, 'POST', `/api/${org}/alerts/templates`, {
        name: TEMPLATE_NAME,
        body: JSON.stringify({ text: "E2E Alert: {alert_name}" }),
        isDefault: false
    });
    testLogger.info('Template', { name: TEMPLATE_NAME, status: resp.status });
}

async function ensureDestination(page) {
    const org = getOrgIdentifier();
    const resp = await apiCall(page, 'POST', `/api/${org}/alerts/destinations`, {
        name: DESTINATION_NAME,
        url: 'https://httpbin.org/post',
        method: 'post',
        skip_tls_verify: false,
        template: TEMPLATE_NAME,
        headers: {}
    });
    testLogger.info('Destination', { name: DESTINATION_NAME, status: resp.status });
}

async function ensureFolder(page) {
    const org = getOrgIdentifier();
    const createResp = await apiCall(page, 'POST', `/api/v2/${org}/folders/alerts`, {
        name: FOLDER_NAME,
        description: 'Auto-created by scheduled alert feature E2E tests'
    });
    if (createResp.status === 200 && createResp.data.folderId) {
        return createResp.data.folderId;
    }
    const listResp = await apiCall(page, 'GET', `/api/v2/${org}/folders/alerts`);
    if (listResp.status === 200) {
        const folders = listResp.data.list || listResp.data || [];
        const folder = folders.find(f => f.name === FOLDER_NAME);
        if (folder) return folder.folderId || folder.folder_id;
    }
    return 'default';
}

/**
 * Create a simple scheduled SQL alert via API so we have an existing alert
 * for history dialog tests (without needing UI wizard)
 */
async function createAlertViaApi(page, folderId, alertName) {
    const org = getOrgIdentifier();
    const payload = {
        name: alertName,
        stream_type: 'logs',
        stream_name: STREAM_NAME,
        is_real_time: false,
        query_condition: {
            conditions: null,
            sql: `SELECT COUNT(*) as cnt FROM "${STREAM_NAME}" WHERE run_id = '${RUN_ID}'`,
            promql: null,
            type: 'sql',
            aggregation: null
        },
        trigger_condition: {
            threshold: 1, operator: '>=', frequency: 1, silence: 0, period: 5, frequency_type: 'minutes'
        },
        destinations: [DESTINATION_NAME],
        enabled: true,
        description: `E2E scheduled feature test alert [${RUN_ID}]`
    };

    const resp = await apiCall(page, 'POST', `/api/v2/${org}/alerts?folder=${folderId}`, payload);
    testLogger.info('Created alert via API', { name: alertName, status: resp.status });
    return resp.status === 200;
}

async function ingestTestData(page) {
    const org = getOrgIdentifier();
    const now = Date.now() * 1000;
    const records = [];
    for (let i = 0; i < 10; i++) {
        records.push({
            _timestamp: now - (i * 10 * 1000000),
            run_id: RUN_ID,
            kubernetes_labels_name: 'ziox-querier',
            level: 'info',
            log: `E2E scheduled alert test record ${i}`,
            city: 'test_city',
            country: 'test_country'
        });
    }
    const resp = await apiCall(page, 'POST', `/api/${org}/${STREAM_NAME}/_json`, records, ingestBase(process.env.ZO_BASE_URL));
    testLogger.info('Ingested test data', { status: resp.status, records: records.length });
}

// ============================================================================
// CLEANUP HELPERS
// ============================================================================

async function cleanupAlerts(page, folderId, alertNames) {
    const org = getOrgIdentifier();
    const listResp = await apiCall(page, 'GET', `/api/v2/${org}/alerts?folder=${folderId}`);
    const alerts = (listResp.status === 200) ? (listResp.data.list || listResp.data || []) : [];

    for (const alert of alerts) {
        const name = alert.name || '';
        if (alertNames.some(n => name.includes(n) || name.includes(RUN_ID))) {
            const alertId = alert.id || alert.alert_id || name;
            await apiCall(page, 'DELETE', `/api/v2/${org}/alerts/${alertId}?folder=${folderId}`);
            testLogger.info(`Deleted alert: ${name}`);
        }
    }
}

async function cleanupFolder(page, folderId) {
    if (!folderId || folderId === 'default') return;
    const org = getOrgIdentifier();
    await apiCall(page, 'DELETE', `/api/v2/${org}/folders/alerts/${folderId}`);
}

async function cleanupDestination(page) {
    const org = getOrgIdentifier();
    await apiCall(page, 'DELETE', `/api/${org}/alerts/destinations/${DESTINATION_NAME}`);
}

async function cleanupTemplate(page) {
    const org = getOrgIdentifier();
    await apiCall(page, 'DELETE', `/api/${org}/alerts/templates/${TEMPLATE_NAME}`);
}

// ============================================================================
// TEST SUITE
// ============================================================================

test.describe("Scheduled Alert Features", () => {
    test.describe.configure({ mode: 'serial' });
    let pm;
    let setupFolderId = 'default';
    const API_ALERT_NAME = `e2e_sched_${RUN_ID}_api_alert`;
    const createdAlertNames = [];

    // ========================================================================
    // SETUP: Create infrastructure via API
    // ========================================================================
    test.beforeAll(async ({ browser }) => {
        testLogger.info('=== SCHEDULED ALERT FEATURES TEST SETUP ===');

        const context = await browser.newContext({
            storageState: 'playwright-tests/utils/auth/user.json'
        });
        const page = await context.newPage();

        try {
            const baseUrl = process.env.ZO_BASE_URL || 'http://localhost:5080';
            const org = getOrgIdentifier();
            await page.goto(`${baseUrl}?org_identifier=${org}`);
            await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});

            await ingestTestData(page);
            await ensureTemplate(page);
            await ensureDestination(page);
            setupFolderId = await ensureFolder(page);
            await createAlertViaApi(page, setupFolderId, API_ALERT_NAME);
            createdAlertNames.push(API_ALERT_NAME);

            // Ingest metrics data for PromQL test (creates cpu_usage, up, etc. streams)
            try {
                await ensureMetricsIngested();
                testLogger.info('Metrics data ingested for PromQL test');
            } catch (metricsErr) {
                testLogger.warn('Metrics ingestion failed (PromQL test may skip)', { error: metricsErr.message });
            }

            testLogger.info('=== SETUP COMPLETE ===', { folderId: setupFolderId });
        } finally {
            await page.close();
            await context.close();
        }
    });

    // ========================================================================
    // CLEANUP
    // ========================================================================
    test.afterAll(async ({ browser }) => {
        testLogger.info('=== SCHEDULED ALERT FEATURES TEST CLEANUP ===');

        const context = await browser.newContext({
            storageState: 'playwright-tests/utils/auth/user.json'
        });
        const page = await context.newPage();

        try {
            const baseUrl = process.env.ZO_BASE_URL || 'http://localhost:5080';
            const org = getOrgIdentifier();
            await page.goto(`${baseUrl}?org_identifier=${org}`);
            await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});

            const steps = [
                ['Delete alerts', () => cleanupAlerts(page, setupFolderId, createdAlertNames)],
                ['Delete folder', () => cleanupFolder(page, setupFolderId)],
                ['Delete destination', () => cleanupDestination(page)],
                ['Delete template', () => cleanupTemplate(page)],
            ];

            for (const [name, fn] of steps) {
                try { await fn(); } catch (err) {
                    testLogger.warn(`Cleanup "${name}" failed (non-fatal)`, { error: err.message });
                }
            }

            testLogger.info('=== CLEANUP COMPLETE ===');
        } finally {
            await page.close();
            await context.close();
        }
    });

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);

        // Navigate to alerts page
        const baseUrl = process.env.ZO_BASE_URL || 'http://localhost:5080';
        const org = getOrgIdentifier();
        await page.goto(`${baseUrl}/web/alerts?org_identifier=${org}&state=all`);
        await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
        await pm.alertsPage.waitForLoadingOverlayToDisappear();
        testLogger.info('Navigated to alerts page');
    });

    // ========================================================================
    // TEST 1: P0 - Alert details dialog: open, history, actions, edit
    // (Combined: dialog visibility + refresh/copy/edit actions)
    // ========================================================================
    test("Alert details dialog opens with history and action buttons work", {
        tag: ['@alertScheduled', '@alertHistory', '@smoke', '@P0', '@all', '@alerts']
    }, async ({ page }) => {
        testLogger.info('=== PHASE 1: Navigate to folder with API-created alert ===');

        await pm.alertsPage.navigateToFolder(FOLDER_NAME);

        testLogger.info('=== PHASE 2: Open alert details dialog ===');

        await pm.alertsPage.openAlertDetailsDialog(API_ALERT_NAME);
        await pm.alertsPage.expectAlertDetailsDialogVisible();
        testLogger.info('Alert details dialog opened');

        const title = await pm.alertsPage.getAlertDetailsTitleText();
        expect(title.length).toBeGreaterThan(0);
        testLogger.info('Dialog title', { title });

        testLogger.info('=== PHASE 3: Verify dialog elements ===');

        const historyState = await pm.alertsPage.expectAlertDetailsHistorySectionVisible();
        testLogger.info('History section visible', { state: historyState });

        await pm.alertsPage.expectAlertDetailsActionButtonsVisible();

        testLogger.info('=== PHASE 4: Test refresh button ===');

        await expect(pm.alertsPage.getAlertDetailsRefreshButtonLocator()).toBeVisible({ timeout: 10000 });
        await pm.alertsPage.clickAlertDetailsRefreshButton();
        await pm.alertsPage.expectAlertDetailsHistorySectionVisible();
        testLogger.info('Refresh worked, history section still visible');

        testLogger.info('=== PHASE 5: Test copy conditions button ===');

        await expect(pm.alertsPage.getAlertDetailsCopyConditionsButtonLocator()).toBeVisible({ timeout: 10000 });
        await pm.alertsPage.clickAlertDetailsCopyButton();
        // common.itemCopiedSuccessfully with alerts.alertDetails.sqlQuery: the API alert is a SQL alert.
        await expect(pm.alertsPage.getCopySuccessConfirmation('SQL Query Copied Successfully!')).toBeVisible({ timeout: 5000 });
        testLogger.info('Copy confirmation appeared');

        testLogger.info('=== PHASE 6: Close dialog and verify ===');

        await pm.alertsPage.closeAlertDetailsDialog();
        await pm.alertsPage.expectAlertDetailsDialogClosed();

        testLogger.info('=== Alert details dialog test COMPLETE ===');
    });

    // ========================================================================
    // TEST 2: P0 - Create scheduled alert with aggregation via Builder
    // ========================================================================
    test("Create scheduled alert with aggregation via Builder", {
        tag: ['@alertScheduled', '@aggregation', '@smoke', '@P0', '@all', '@alerts']
    }, async ({ page }) => {
        testLogger.info('=== PHASE 1: Navigate to test folder ===');

        await pm.alertsPage.navigateToFolder(FOLDER_NAME);

        testLogger.info('=== PHASE 2: Create alert with aggregation ===');

        const alertName = await pm.alertsPage.createScheduledAlertWithAggregation(
            STREAM_NAME, DESTINATION_NAME, RUN_ID
        );
        createdAlertNames.push(alertName);
        testLogger.info('Created aggregation alert', { alertName });

        testLogger.info('=== PHASE 3: Verify alert in list ===');

        await pm.alertsPage.verifyAlertCreated(alertName);
        testLogger.info('Alert visible in list');

        testLogger.info('=== Aggregation alert creation COMPLETE ===');
    });

    // ========================================================================
    // TEST 3: P1 - Create scheduled alert with PromQL query
    // ========================================================================
    test("Create scheduled alert with PromQL query", {
        tag: ['@alertScheduled', '@promql', '@functional', '@P1', '@all', '@alerts']
    }, async ({ page }) => {
        testLogger.info('=== PHASE 1: Navigate to folder ===');

        await pm.alertsPage.navigateToFolder(FOLDER_NAME);

        testLogger.info('=== PHASE 2: Create PromQL alert ===');

        // Use cpu_usage stream created by ensureMetricsIngested() in beforeAll
        const promqlQuery = METRICS_STREAM_NAME;

        const alertName = await pm.alertsPage.createScheduledAlertWithPromQL(
            METRICS_STREAM_NAME, promqlQuery, DESTINATION_NAME, RUN_ID,
            { operator: '>=', value: 1 }
        );
        createdAlertNames.push(alertName);
        testLogger.info('Created PromQL alert', { alertName });

        testLogger.info('=== PHASE 3: Verify alert in list ===');
        await pm.alertsPage.verifyAlertCreated(alertName);
        testLogger.info('PromQL alert visible in list');

        testLogger.info('=== PromQL alert creation COMPLETE ===');
    });

    // ========================================================================
    // TEST 4: P1 - SQL mode preview renders chart
    // ========================================================================
    test("SQL mode preview renders chart", {
        tag: ['@alertScheduled', '@preview', '@functional', '@P1', '@all', '@alerts']
    }, async ({ page }) => {
        testLogger.info('=== PHASE 1: Start alert wizard with SQL mode ===');

        await pm.alertsPage.navigateToFolder(FOLDER_NAME);

        await pm.alertsPage.setupScheduledAlertWizardToStep2(STREAM_NAME, 'auto_preview_test_' + RUN_ID);

        testLogger.info('=== PHASE 2: Switch to SQL tab and enter query ===');

        // Run the SQL flow end-to-end via PO method (Monaco-API driven, deterministic waits).
        await pm.alertsPage.runSqlAndCloseEditor(`SELECT COUNT(*) as cnt FROM "${STREAM_NAME}"`);
        // Cleanup: residual portal elements occasionally intercept clicks after dialog close.
        await pm.alertsPage.removeResidualPortals();

        testLogger.info('=== PHASE 3: Verify preview chart is visible ===');

        // Verify preview chart rendered (PR #10470 enables SQL mode chart preview)
        await expect(pm.alertsPage.getAlertPreviewChartLocator()).toBeVisible({ timeout: 10000 });
        testLogger.info('SQL preview chart is visible');

        // Checked once the chart is up, so a message rendered with it would already be there.
        await expect(pm.alertsPage.getPreviewNotAvailableMessage()).toHaveCount(0);
        await expect(pm.alertsPage.getPreviewAwaitingQueryPlaceholder()).toHaveCount(0);
        testLogger.info('SQL "not available" message is gone');

        testLogger.info('=== PHASE 4: Clean up - go back ===');
        await pm.alertsPage.clickBackButton();

        testLogger.info('=== SQL preview test COMPLETE ===');
    });

    // ========================================================================
    // TEST 5: P2 - "Would Trigger" indicator displays for scheduled alerts
    //
    // KEY INSIGHT: PreviewAlert.handleChartDataUpdate() has a guard at its top
    // that returns early if `props.formData.trigger_condition` is null/undefined
    // (PreviewAlert.vue ~line 653). This means the evaluation status is NEVER
    // computed unless trigger_condition is already populated when chart data
    // arrives from PanelSchemaRenderer.
    //
    // Therefore the order of operations is CRITICAL:
    //   WRONG: Run query first, then set threshold
    //          → chart data arrives when trigger_condition is null
    //          → handleChartDataUpdate returns early → no evaluation
    //   CORRECT: Set threshold first, then run query
    //            → trigger_condition is populated before chart data arrives
    //            → handleChartDataUpdate evaluates → indicator appears
    //
    // Approach:
    // 1. Open scheduled alert wizard (stays in "Alert Rules" tab, Custom/Builder mode)
    // 2. Set threshold operator (>=) and value (1) in the "Alert if row" FIRST
    // 3. Switch to SQL tab, enter query, and run it
    // 4. Close SQL editor dialog, clean up portal elements
    // 5. Check for evaluation status indicator
    // ========================================================================
    test("Would Trigger indicator displays for scheduled alerts", {
        tag: ['@alertScheduled', '@preview', '@edgeCase', '@P2', '@all', '@alerts']
    }, async ({ page }) => {
        testLogger.info('=== PHASE 1: Open fresh scheduled alert wizard ===');

        await pm.alertsPage.navigateToFolder(FOLDER_NAME);

        // Use setupScheduledAlertWizardToStep2 to create a fresh scheduled alert wizard
        // (no destination needed since we won't save — just evaluating the preview)
        await pm.alertsPage.setupScheduledAlertWizardToStep2(STREAM_NAME, 'auto_eval_test_' + RUN_ID);

        testLogger.info('=== PHASE 2: Set trigger condition threshold FIRST ===');

        // Set trigger_condition BEFORE running any query so that when chart data
        // arrives, handleChartDataUpdate can evaluate instead of returning early.
        // The "Alert if" row is auto-rendered in v3 for scheduled alerts.
        await expect(pm.alertsPage.getAlertIfRowLogsLocator()).toBeVisible({ timeout: 10000 });
        await pm.alertsPage.setAlertIfOperator('>=');
        testLogger.info('Set threshold operator to >=');
        await pm.alertsPage.setAlertIfThreshold(1);
        testLogger.info('Set threshold value to 1');

        testLogger.info('=== PHASE 3: Switch to SQL tab, enter query, and run ===');

        // Run SQL query end-to-end (deterministic, Monaco-API driven).
        // Run query triggers PanelSchemaRenderer @result-metadata-update →
        // handleChartDataUpdate evaluates trigger_condition (set in Phase 2) and emits status.
        await pm.alertsPage.runSqlAndCloseEditor(`SELECT COUNT(*) as cnt FROM "${STREAM_NAME}"`);
        // Remove any residual portal elements that intercept clicks
        await pm.alertsPage.removeResidualPortals();

        testLogger.info('=== PHASE 4: Check for evaluation status indicator ===');

        await pm.alertsPage.expectEvaluationStatusIndicatorVisible();

        const statusText = await pm.alertsPage.getEvaluationStatusText();
        testLogger.info('Evaluation status indicator visible', { text: statusText });

        // COUNT(*) returns one row, which meets ">= 1", so alerts.verdict.fires (48e220f385) is the only right verdict.
        expect(statusText).toMatch(/^Would alert now: /);
        testLogger.info('Status indicator has expected text');

        testLogger.info('=== PHASE 5: Clean up - go back ===');

        await pm.alertsPage.clickBackButton();

        testLogger.info('=== Would Trigger indicator test COMPLETE ===');
    });

    // ========================================================================
    // TEST 6: P2 - Aggregation toggle off clears configuration
    // ========================================================================
    test("Aggregation function dropdown enables/disables group-by fields", {
        tag: ['@alertScheduled', '@aggregation', '@edgeCase', '@P2', '@all', '@alerts']
    }, async ({ page }) => {
        testLogger.info('=== PHASE 1: Open alert wizard (v3 flat UI) ===');

        await pm.alertsPage.navigateToFolder(FOLDER_NAME);

        await pm.alertsPage.setupScheduledAlertWizardToStep2(STREAM_NAME, 'auto_agg_toggle_' + RUN_ID);

        testLogger.info('=== PHASE 2: Enable aggregation via function dropdown ===');

        // In v3, aggregation is controlled by the function dropdown in the "Alert if" row
        // Default is "total events" (no aggregation). Select "count" to enable aggregation.
        // The "Alert if" condition row is auto-created in v3, so no "Add Condition" click needed.
        await pm.alertsPage.enableAggregation();

        // The "Per" row is always offered since #17703 (a total picked per group becomes a count), so it shows here.
        const groupByLabel = pm.alertsPage.getGroupByLabel().first();
        await expect(groupByLabel).toBeVisible({ timeout: 5000 });
        testLogger.info('Aggregation ON: Per (group by) row visible');

        // A measure swaps the plain count threshold for the measure's own threshold.
        const aggThresholdLabel = pm.alertsPage.getAggregationThresholdLabel().first();
        const countThreshold = pm.alertsPage.getCountThresholdOperatorLocator();
        await expect(aggThresholdLabel).toBeVisible({ timeout: 5000 });
        await expect(countThreshold).toBeHidden();
        testLogger.info('Aggregation ON: measure threshold visible');

        // A group-by brings the "how many alerts the groups send" question (formerly "Having groups").
        await pm.alertsPage.addFirstGroupByField();
        await expect(pm.alertsPage.getGroupQuestionRowLocator()).toBeVisible({ timeout: 5000 });
        testLogger.info('Added group-by field; the per-group question shows');

        testLogger.info('=== PHASE 3: Disable aggregation via function dropdown ===');

        await pm.alertsPage.disableAggregation();

        // Total events goes back to the plain count threshold.
        await expect(aggThresholdLabel).toBeHidden({ timeout: 5000 });
        await expect(countThreshold).toBeVisible({ timeout: 5000 });
        testLogger.info('Aggregation OFF: measure threshold replaced by the count threshold');

        testLogger.info('=== PHASE 4: Clean up - go back ===');
        await pm.alertsPage.clickBackButton();

        testLogger.info('=== Aggregation function dropdown test COMPLETE ===');
    });

    // Bug #10899 test moved to RegressionSet/alerts-regression.spec.js to avoid duplication
});
