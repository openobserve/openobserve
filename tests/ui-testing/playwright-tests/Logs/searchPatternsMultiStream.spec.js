/**
 * Logs Patterns Multi-Stream Guard.
 *
 * Patterns is enterprise-gated. Where it is allowed, a multi-stream link hits the guard in
 * Index.vue's extractPatternsForCurrentQuery() and shows an error toast; on OSS the link opens
 * Logs instead. Either way no patterns extraction request may be made.
 */

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { waitForStreamListed } = require('../utils/data-ingestion.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');
const { readConfig } = require('../utils/auto-run-helpers.js');

// POST /api/{org}/streams/{stream}/patterns/extract — the single-stream extraction API
// the guard exists to keep multi-stream selections away from (web/src/services/patterns.ts).
const PATTERNS_EXTRACT_URL = /\/streams\/[^/]+\/patterns\/extract/;
const LOGS_SEARCH_URL = /\/_search(_stream)?\?type=logs/;

// The Search tab's own query finishing is the positive sign the page settled before an absence check.
function waitForLogsSearch(page) {
    return page.waitForResponse((res) => LOGS_SEARCH_URL.test(res.url()) && res.request().method() === 'POST', { timeout: 60000 });
}

// Unique per-test stream names so parallel tests never collide. cleanup.spec.js reclaims
// these via the /^e2e_multi_patterns/ prefix.
function makeStreamName(letter) {
    return `e2e_multi_patterns_${letter}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
}

test.describe("Logs Patterns Multi-Stream Guard testcases", () => {
    test.describe.configure({ mode: 'parallel' });
    let pm;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        testLogger.info('Test setup completed');
    });

    test.afterEach(async ({}, testInfo) => {
        testLogger.testEnd(testInfo.title, testInfo.status);
    });

    test("should refuse patterns for a multi-stream link: toast on enterprise, Logs fallback on OSS @P0 @smoke", {
        tag: ['@logs-patterns-multi-stream-guard', '@all', '@smoke', '@logs']
    }, async ({ page }) => {
        testLogger.info('Test: multi-stream Patterns link is refused without an extraction request');

        const streamA = makeStreamName('a');
        const streamB = makeStreamName('b');
        await pm.streamsPage.createStream(streamA, 'logs');
        await pm.streamsPage.createStream(streamB, 'logs');
        await waitForStreamListed(page, streamA, 'logs');
        await waitForStreamListed(page, streamB, 'logs');

        const extractCalls = [];
        page.on('request', (req) => {
            if (PATTERNS_EXTRACT_URL.test(req.url())) extractCalls.push(req.url());
        });

        const logsUrl = `${process.env.ZO_BASE_URL}/web/logs?org_identifier=${getOrgIdentifier()}`;
        await pm.logsPage.startToastRecorder();
        await page.goto(`${logsUrl}&stream_type=logs&stream=${streamA},${streamB}&logs_visualize_toggle=patterns`, { waitUntil: 'domcontentloaded' });

        // The Patterns toggle is always rendered (locked on OSS), so the build is told apart by
        // whether the link opened the Patterns tab: a locked build falls back to Logs.
        const patternsToggle = page.locator('[data-test="logs-patterns-toggle"]');
        await expect(patternsToggle).toBeVisible({ timeout: 30000 });
        await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
        const patternsAllowed = (await patternsToggle.getAttribute('data-state')) === 'on';
        if (patternsAllowed) {
            await pm.logsPage.expectMultiStreamPatternsToast();
        } else {
            await pm.logsPage.expectNoMultiStreamPatternsToast();
        }
        expect(extractCalls, `patterns/extract must not be called for a multi-stream selection, got: ${extractCalls.join(', ')}`).toHaveLength(0);
        testLogger.info(`PASSED: multi-stream Patterns link refused (patternsAllowed=${patternsAllowed}), no extraction request`);
    });

    test("should not show the multi-stream patterns toast for a single stream @P1", {
        tag: ['@logs-patterns-multi-stream-guard', '@all', '@logs']
    }, async ({ page }) => {
        testLogger.info('Test: single-stream patterns skips the multi-stream guard');

        const streamA = makeStreamName('a');
        await pm.streamsPage.createStream(streamA, 'logs');
        await waitForStreamListed(page, streamA, 'logs');

        const logsUrl = `${process.env.ZO_BASE_URL}/web/logs?org_identifier=${getOrgIdentifier()}`;
        await pm.logsPage.startToastRecorder();
        await page.goto(`${logsUrl}&stream_type=logs&stream=${streamA}&logs_visualize_toggle=patterns`, { waitUntil: 'domcontentloaded' });

        // selectedStream.length is 1, so the guard is skipped and extraction proceeds. The exact
        // multi-stream error message must never appear (a generic errorExtractingPatterns toast may).
        await pm.logsPage.expectNoMultiStreamPatternsToast();
        testLogger.info('PASSED: no multi-stream toast for a single stream');
    });
    test("a single-stream Patterns link opens Search on OSS and Patterns on enterprise, with no error toast @P2", {
        tag: ['@logs-patterns-multi-stream-guard', '@all', '@logs', '@bug-16952']
    }, async ({ page, request }) => {
        const { build_type: buildType } = await readConfig(request);
        const streamA = makeStreamName('a');
        await pm.streamsPage.createStream(streamA, 'logs');
        try {
            await waitForStreamListed(page, streamA, 'logs');

            const extractCalls = [];
            page.on('request', (req) => {
                if (PATTERNS_EXTRACT_URL.test(req.url())) extractCalls.push(req.url());
            });
            // The edition comes from /config, not from the toggle, so an OSS build that opens the locked tab fails here.
            const opened = buildType === 'opensource' ? 'logs' : 'patterns';
            const extractDone = opened === 'patterns'
                ? page.waitForResponse((res) => PATTERNS_EXTRACT_URL.test(res.url()), { timeout: 60000 })
                : null;
            const searchDone = opened === 'logs' ? waitForLogsSearch(page) : null;
            const logsUrl = `${process.env.ZO_BASE_URL}/web/logs?org_identifier=${getOrgIdentifier()}`;
            await pm.logsPage.startToastRecorder();
            await page.goto(`${logsUrl}&stream_type=logs&stream=${streamA}&logs_visualize_toggle=patterns`, { waitUntil: 'domcontentloaded' });
            await expect(page.locator(`[data-test="logs-${opened}-toggle"]`)).toHaveAttribute('data-state', 'on', { timeout: 30000 });

            if (extractDone) {
                await extractDone;
            } else {
                await searchDone;
                await pm.logsPage.expectNoQueryInFlight(30000);
                expect(extractCalls, 'a locked build must not call patterns/extract').toHaveLength(0);
            }
            await pm.logsPage.expectNoMultiStreamPatternsToast();
            await pm.logsPage.expectNoToastContaining('Error extracting patterns');
        } finally {
            await pm.streamsPage.deleteStreamViaAPI(streamA);
        }
    });

    test("a logs_visualize_toggle link with an unknown value opens the Search tab, not a blank page @P2", {
        tag: ['@logs-patterns-multi-stream-guard', '@all', '@logs', '@bug-16952']
    }, async ({ page }) => {
        const streamA = makeStreamName('a');
        await pm.streamsPage.createStream(streamA, 'logs');
        try {
            await waitForStreamListed(page, streamA, 'logs');

            const searchDone = waitForLogsSearch(page);
            const logsUrl = `${process.env.ZO_BASE_URL}/web/logs?org_identifier=${getOrgIdentifier()}`;
            await pm.logsPage.startToastRecorder();
            await page.goto(`${logsUrl}&stream_type=logs&stream=${streamA}&logs_visualize_toggle=bogus`, { waitUntil: 'domcontentloaded' });

            await expect(page.locator('[data-test="logs-logs-toggle"]')).toHaveAttribute('data-state', 'on', { timeout: 30000 });
            await expect(page.locator('[data-test="logs-search-index-list"]')).toBeVisible();
            await searchDone;
            await pm.logsPage.expectNoQueryInFlight(30000);
            const errors = (await pm.logsPage.getRecordedToastMessages()).filter((m) => /error|fail|invalid|unsupported|not supported/i.test(m));
            expect(errors, 'no error toast may fire for an unknown view').toEqual([]);
        } finally {
            await pm.streamsPage.deleteStreamViaAPI(streamA);
        }
    });
});
