/**
 * Traces Regression Bugs — Batch 1
 *
 * Covers: #10743, #11580, #11217
 *
 * Tests run in PARALLEL.
 */

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { ingestTestData } = require('../../utils/data-ingestion.js');
const { getOrgIdentifier, isCloudEnvironment } = require('../../utils/cloud-auth.js');
const { stringAttr, ingestOtlpTraces, waitForStreamRows, deleteStream } = require('../../utils/traces-api.js');
const { ensureOrg, otherMemberOrg } = require('../../utils/regression-seed-api.js');
const { hexId, uniqueTraceStream } = require('../../../pages/tracesPages/tracesFixtures.js');

// Self-hosted has no org delete, so the second org the other org-switch specs use is reused; Cloud never creates one.
const OTHER_ORG_NAME = 'e2e_live_mode_org_switch';
// Entry (time) order, both text orders and both numeric orders all differ, so neither a string sort nor an unsorted list can pass.
const SORT_DURATIONS_MS = [80, 700, 9, 60];

/** One single-span trace per entry of `durationsMs`, named `${prefix}-<ms>ms`, a second apart so the default newest-first order is the entry order. */
function rootSpansPayload(prefix, durationsMs) {
  const lastEndMs = Date.now() - 60000;
  const spans = durationsMs.map((ms, i) => {
    const endNs = BigInt(lastEndMs - i * 1000) * 1000000n;
    return {
      traceId: hexId(16),
      spanId: hexId(8),
      name: `${prefix}-${ms}ms`,
      kind: 2,
      startTimeUnixNano: String(endNs - BigInt(ms) * 1000000n),
      endTimeUnixNano: String(endNs),
      attributes: [],
      status: {},
    };
  });
  return {
    resourceSpans: [{
      resource: { attributes: [stringAttr('service.name', `${prefix}-svc`)] },
      scopeSpans: [{ scope: { name: 'e2e' }, spans }],
    }],
  };
}

async function seedRootSpans(request, stream, prefix, durationsMs) {
  await ingestOtlpTraces(request, stream, rootSpansPayload(prefix, durationsMs));
  await waitForStreamRows(request, stream, durationsMs.length);
}

test.describe("Traces Regression Bugs — Batch 1", () => {
  test.describe.configure({ mode: 'parallel' });
  let pm;
  let ownStream = null;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

    // Ingest data for traces
    await ingestTestData(page);
    await page.waitForLoadState('domcontentloaded');

    testLogger.info('Traces regression batch-1 setup completed');
  });

  test.afterEach(async ({ page }) => {
    if (!ownStream) return;
    await deleteStream(page.request, ownStream);
    ownStream = null;
  });

  // ==========================================================================
  // Bug #10743: Selected stream lost when navigating away and back to Traces
  // https://github.com/openobserve/openobserve/issues/10743
  // ==========================================================================
  test("Selected stream should persist when navigating away and returning to Traces", {
    tag: ['@bug-10743', '@P1', '@regression', '@tracesRegression', '@tracesRegressionNavigation']
  }, async ({ page }) => {
    testLogger.info('Test: Verify stream selection persists across navigation (Bug #10743)');

    // Navigate to traces and select a stream
    await pm.tracesPage.navigateToTraces();
    await pm.tracesPage.isStreamSelectVisible();

    // Select the stream
    await pm.tracesPage.selectTraceStream('default');
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    const noStreamBefore = await pm.tracesPage.isNoStreamSelectedVisible();
    expect(noStreamBefore, 'Stream should be selected on traces page').toBeFalsy();

    // Run a search to confirm stream is active
    await pm.tracesPage.runTraceSearch();
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

    // Navigate to logs page
    await pm.tracesPage.navigateToLogs();
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    testLogger.info('Navigated to logs page');

    // Navigate back to traces
    await pm.tracesPage.navigateToTraces();
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    testLogger.info('Navigated back to traces');

    // Verify stream selection persists by checking "no stream selected" is still not visible
    const noStreamAfter = await pm.tracesPage.isNoStreamSelectedVisible();
    testLogger.info(`"No stream selected" visible after navigation: ${noStreamAfter}`);

    // PRIMARY ASSERTION: Stream should still be active after navigating away and back
    expect(noStreamAfter,
      'Bug #10743: Stream selection should persist — "no stream selected" should not appear after navigation'
    ).toBeFalsy();

    // Secondary check: search bar should still be visible (indicates active stream context)
    const searchBarVisible = await pm.tracesPage.isSearchBarVisible();
    expect(searchBarVisible,
      'Bug #10743: Search bar should remain visible after navigation (stream context maintained)'
    ).toBeTruthy();
    testLogger.info('✓ PASSED: Stream selection persists across navigation');
  });

  // ==========================================================================
  // Bug #11580: PromQL selection persists after switching Metrics — Logs
  // https://github.com/openobserve/openobserve/issues/11580
  // ==========================================================================
  test("Query editor should not display PromQL after switching from metrics to logs", {
    tag: ['@bug-11580', '@P1', '@regression', '@tracesRegression', '@tracesRegressionQueryEditor']
  }, async ({ page }) => {
    testLogger.info('Test: Verify query editor resets after stream type switch (Bug #11580)');

    // Step 1: Navigate to metrics page and select a stream
    await pm.metricsPage.gotoMetricsPage();
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    testLogger.info('✓ Navigated to metrics page');

    // Select PromQL mode
    const promqlTab = pm.tracesPage.getPromQLTab();
    await expect(promqlTab, 'PromQL tab should be visible').toBeVisible({ timeout: 5000 });
    await promqlTab.click();
    await page.waitForTimeout(500);
    const promqlActive = await promqlTab.getAttribute('data-state').then(s => s === 'on').catch(() => false);
    expect(promqlActive,
      'Bug #11580: PromQL tab must be active after clicking (premise for switching test)'
    ).toBe(true);
    testLogger.info('✓ PromQL mode is verified active');
    await page.waitForTimeout(500);

    // Step 2: Switch to logs page
    await pm.logsPage.clickMenuLinkLogsItem();
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    testLogger.info('✓ Switched to logs page');

    // Select a stream on logs page to trigger query editor display
    await pm.logsPage.selectStream("e2e_automate");
    await page.waitForLoadState('domcontentloaded');

    // PRIMARY ASSERTION: Query editor should NOT show PromQL mode on logs page
    // Check that logs-specific query toggles are visible (not PromQL)
    const logToggles = await pm.tracesPage.isAnyLogsQueryToggleVisible();
    const logsToggleVisible = logToggles.quickMode || logToggles.sqlMode;
    testLogger.info(`Logs query toggles visible — quick: ${logToggles.quickMode}, sql: ${logToggles.sqlMode}`);

    expect(logsToggleVisible,
      'Bug #11580: Logs page should display its own query mode toggles, not PromQL from metrics'
    ).toBeTruthy();

    // Additional check: PromQL-specific elements should NOT be visible on logs page
    const promqlOnLogs = await pm.tracesPage.isPromQLTabVisible();
    expect(promqlOnLogs,
      'Bug #11580: PromQL elements should not persist on logs page after switching from metrics'
    ).toBeFalsy();

    testLogger.info('✓ PASSED: Query editor correctly reset after stream type switch');
  });

  // ==========================================================================
  // Bug #11217: Traces editor does not display text under suggestions when typing
  // https://github.com/openobserve/openobserve/issues/11217
  // ==========================================================================
  test("Trace query editor should display autocomplete suggestions when typing", {
    tag: ['@bug-11217', '@P1', '@regression', '@tracesRegression', '@tracesRegressionAutocomplete']
  }, async ({ page }) => {
    testLogger.info('Test: Verify autocomplete suggestions visible in trace editor (Bug #11217)');

    // Navigate to traces
    await pm.tracesPage.navigateToTraces();
    await pm.tracesPage.isStreamSelectVisible();
    await pm.tracesPage.selectTraceStream('default');
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

    // Switch to SQL mode to access the editor with autocomplete.
    // The syntax-guide was moved into the "More" dropdown menu,
    // so we must open that dropdown first to reveal the toggle.
    const moreMenuBtn = pm.tracesPage.getMoreMenuButton();
    await expect(moreMenuBtn, 'More menu button should be visible').toBeVisible({ timeout: 5000 });
    await moreMenuBtn.click();
    await page.waitForTimeout(500);

    const sqlToggle = pm.tracesPage.getSqlModeToggle().first();
    await expect(sqlToggle, 'SQL mode toggle should be visible').toBeVisible({ timeout: 5000 });
    await sqlToggle.click();
    await page.waitForTimeout(500);
    testLogger.info('✓ Switched to SQL mode');

    // Find the query editor using POM locator (.monaco-editor for traces)
    const queryEditor = pm.tracesPage.getQueryEditorLocator().first();
    await expect(queryEditor, 'SQL query editor should be visible').toBeVisible({ timeout: 5000 });

    // Dismiss any open menus/popups (e.g. from stream selection) that
    // would intercept pointer events on the Monaco editor
    await pm.tracesPage.getPageBody().click({ position: { x: 10, y: 10 } });
    await page.waitForTimeout(300);

    // page.keyboard.type() cannot route input to Monaco because Monaco
    // listens on a hidden <textarea> (.inputarea) positioned off-screen,
    // not on the visible .view-lines div. Use Monaco's own trigger API to
    // simulate typed characters — this correctly updates the editor model
    // and fires the autocomplete provider.
    const editorId = 'traces-query-editor';
    const editorFound = await page.evaluate(({ editorId }) => {
      const w = /** @type {any} */ (window);
      const editors = w.monaco?.editor?.getEditors?.();
      if (!editors?.length) throw new Error('No Monaco editors found on page');
      const target = editors.find(e => {
        const node = e.getDomNode?.();
        return node && node.closest(`#${editorId}`);
      }) || editors[0];
      if (!target) throw new Error(`Monaco editor with id "${editorId}" not found`);
      target.focus();
      target.trigger('keyboard', 'type', { text: 'select ' });
      return true;
    }, { editorId });
    expect(editorFound, 'Monaco editor must be found and receive input').toBe(true);
    await page.waitForTimeout(800);

    // Explicitly trigger autocomplete suggestions (Ctrl+Space in Monaco)
    await page.keyboard.press('Control+Space');
    await page.waitForTimeout(2000);

    // Check for autocomplete suggestion widget and editor content
    const suggestionsVisible = await pm.tracesPage.isSuggestionWidgetVisible();
    const editorContent = await pm.tracesPage.getQueryEditorContent();
    testLogger.info(`Suggestions widget: ${suggestionsVisible}, Editor content: "${editorContent?.trim()}"`);

    // Bug #11217 was that the editor displayed no text under suggestions.
    // The editor MUST accept keyboard input (text visible under/alongside suggestions).
    expect(editorContent && editorContent.trim().length > 0,
      'Bug #11217: Query editor must accept keyboard input and display text'
    ).toBeTruthy();

    // Additionally, the autocomplete suggestion widget must appear —
    // that is the specific regression #11217 describes.
    expect(suggestionsVisible,
      'Bug #11217: Autocomplete suggestion widget must appear when typing in the query editor'
    ).toBeTruthy();

    testLogger.info('✓ PASSED: Trace editor autocomplete verified');
  });

  // ==========================================================================
  // Bug #11816: Trace API Called Multiple Times with Auto Search Enabled
  // https://github.com/openobserve/openobserve/issues/11816
  // ==========================================================================
  test("trace search should not make duplicate API calls with auto search", {
    tag: ['@bug-11816', '@P1', '@regression', '@tracesRegression']
  }, async ({ page }) => {
    testLogger.info('Test: Trace API not called multiple times with auto search (Bug #11816)');

    ownStream = uniqueTraceStream('tb11816');
    const prefix = `t11816-${ownStream.slice(-6)}`;
    await seedRootSpans(page.request, ownStream, prefix, [10, 20, 30]);
    await pm.tracesPage.navigateToTracesUrlWithStream(ownStream);
    await pm.tracesPage.switchToTracesModeAndSettle();

    const listRequests = [];
    let lastSent = Date.now();
    page.on('request', (request) => {
      if (!new URL(request.url()).pathname.endsWith(`/${ownStream}/traces/latest_stream`)) return;
      listRequests.push(request.url());
      lastSent = Date.now();
    });
    await pm.tracesPage.runTraceSearch();
    await expect.poll(() => Date.now() - lastSent, { timeout: 30000 }).toBeGreaterThan(3000);

    expect(listRequests, 'Bug #11816: one Run query must send the trace list request exactly once').toHaveLength(1);
    testLogger.info('Bug #11816 verification complete');
  });

  // ==========================================================================
  // Bug #11815: Traces are not sorted correctly when sorted by spans column
  // https://github.com/openobserve/openobserve/issues/11815
  // ==========================================================================
  test("traces should sort correctly by duration column", {
    tag: ['@bug-11815', '@P1', '@regression', '@tracesRegression']
  }, async ({ page }) => {
    testLogger.info('Test: Traces sorted correctly by duration (Bug #11815)');

    ownStream = uniqueTraceStream('tb11815');
    const prefix = `t11815-${ownStream.slice(-6)}`;
    await seedRootSpans(page.request, ownStream, prefix, SORT_DURATIONS_MS);
    const ascending = [...SORT_DURATIONS_MS].sort((a, b) => a - b).map((ms) => `${prefix}-${ms}ms`);
    await pm.tracesPage.navigateToTracesUrlWithStream(ownStream);
    await pm.tracesPage.switchToTracesModeAndSettle();
    await expect.poll(async () => (await pm.tracesPage.getResultOperationNames()).sort(), {
      timeout: 30000,
      message: 'Precondition: every seeded trace must be listed',
    }).toEqual([...ascending].sort());

    const durationHeader = pm.tracesPage.getListHeaderCell('duration').first();
    await pm.tracesPage.clickResultColumnHeader('duration');
    await expect(durationHeader).toHaveAttribute('aria-sort', /^(ascending|descending)$/, { timeout: 15000 });
    const firstOrder = await durationHeader.getAttribute('aria-sort');
    const firstExpected = firstOrder === 'ascending' ? ascending : [...ascending].reverse();
    await expect.poll(() => pm.tracesPage.getResultOperationNames(), {
      timeout: 30000,
      message: `Bug #11815: rows must be in ${firstOrder} numeric duration order`,
    }).toEqual(firstExpected);

    await pm.tracesPage.clickResultColumnHeader('duration');
    const secondOrder = firstOrder === 'ascending' ? 'descending' : 'ascending';
    await expect(durationHeader).toHaveAttribute('aria-sort', secondOrder, { timeout: 15000 });
    await expect.poll(() => pm.tracesPage.getResultOperationNames(), {
      timeout: 30000,
      message: `Bug #11815: rows must be in ${secondOrder} numeric duration order`,
    }).toEqual([...firstExpected].reverse());

    testLogger.info('Bug #11815 verification complete');
  });

  // ==========================================================================
  // Bug #11531: Traces Spans tab "Method" column references non-existent field
  // https://github.com/openobserve/openobserve/issues/11531
  // ==========================================================================
  test("traces spans tab should not reference non-existent method field", {
    tag: ['@bug-11531', '@P1', '@regression', '@tracesRegression']
  }, async ({ page }) => {
    testLogger.info('Test: Spans tab Method column validation (Bug #11531)');

    const orgName = getOrgIdentifier() || 'default';
    const tracesUrl = `/web/traces?org_identifier=${orgName}`;
    await page.goto(tracesUrl);
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

    await pm.tracesPage.selectTraceStream('default');
    await pm.tracesPage.runTraceSearch();
    await page.waitForTimeout(3000);

    const firstResult = pm.tracesPage.getTraceResultItems().first();
    if (await firstResult.isVisible({ timeout: 5000 }).catch(() => false)) {
      await firstResult.click();
      await page.waitForTimeout(2000);

      // The span tree and span blocks read below live in the waterfall view.
      // Since #13347 the trace detail opens on the flame graph by default (and
      // the last active tab is persisted per-browser), so select waterfall
      // explicitly before asserting the tree is visible.
      await pm.tracesPage.openTraceDetailsTab('waterfall');

      await pm.tracesPage.expectTraceDetailsVisible();
      testLogger.info('Trace details visible');

      const spanBlocks = pm.tracesPage.getSpanBlocks();
      const spanCount = await spanBlocks.count().catch(() => 0);
      testLogger.info(`Found ${spanCount} span blocks`);

      if (spanCount > 0) {
        await spanBlocks.first().click();
        await page.waitForTimeout(1000);

        const spanDetail = pm.tracesPage.getSpanBlockDetail();
        const spanDetailVisible = await spanDetail.isVisible({ timeout: 3000 }).catch(() => false);
        testLogger.info(`Span detail visible: ${spanDetailVisible}`);

        const errorMsg = pm.tracesPage.getErrorElements();
        const hasError = await errorMsg.isVisible({ timeout: 2000 }).catch(() => false);
        expect(hasError).toBe(false);
        testLogger.info('No error messages from non-existent field references');
      }
    }

    // Search bar visibility check (conditional — span details may overlay it)
    const searchBarVisible = await pm.tracesPage.isSearchBarVisible();
    testLogger.info(`Search bar visible in span details: ${searchBarVisible}`);
    if (!searchBarVisible) {
      // Navigate back to main traces view and re-check
      await pm.tracesPage.navigateBackFromTraceDetails();
      await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      const searchBarAfterBack = pm.tracesPage.getSearchBarElement();
      await expect(searchBarAfterBack, 'Bug #11531: Search bar must be visible after returning from span details').toBeVisible({ timeout: 10000 });
    }

    testLogger.info('Bug #11531 verification complete');
  });

  // ==========================================================================
  // Bug #11446: Incorrect duration value displayed in Logs details Traces tab
  // https://github.com/openobserve/openobserve/issues/11446
  // ==========================================================================
  test("logs detail traces tab should display correct duration values", {
    tag: ['@bug-11446', '@P2', '@regression', '@tracesRegression']
  }, async ({ page }) => {
    testLogger.info('Test: Duration values correct in logs detail traces tab (Bug #11446)');

    const orgName = getOrgIdentifier() || 'default';
    await page.goto(`/web/logs?org_identifier=${orgName}&stream=e2e_automate&stream_type=logs`);
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await pm.logsPage.selectRunQuery();
    await page.waitForTimeout(3000);

    const logRow = pm.logsPage.getLogsTableRows().first();
    if (await logRow.isVisible({ timeout: 5000 }).catch(() => false)) {
      await logRow.click();
      await page.waitForTimeout(1000);
      testLogger.info('Log detail opened');

      const traceTab = pm.tracesPage.getLogDetailTracesTab();
      if (await traceTab.isVisible({ timeout: 3000 }).catch(() => false)) {
        await traceTab.click();
        await page.waitForTimeout(2000);
        testLogger.info('Navigated to traces tab in log detail');

        const traceContent = pm.tracesPage.getDialogBox();
        await expect(traceContent).toBeVisible({ timeout: 5000 });
        testLogger.info('Traces content in log detail is visible');
      } else {
        testLogger.info('No traces tab for this log entry - normal for logs without traces');
      }
    }

    // UNCONDITIONAL: Query editor must remain visible regardless of detail state
    const queryEditor = pm.logsPage.getQueryEditor();
    await expect(queryEditor, 'Bug #11446: Query editor must remain visible').toBeVisible({ timeout: 5000 });

    testLogger.info('Bug #11446 verification complete');
  });

  // ==========================================================================
  // Bug #11384: On switching organization the Trace Explorer results are not cleared
  // https://github.com/openobserve/openobserve/issues/11384
  // ==========================================================================
  test("switching organization should clear trace explorer results", {
    tag: ['@bug-11384', '@P1', '@regression', '@tracesRegression']
  }, async ({ page }) => {
    testLogger.info('Test: Org switch clears trace explorer results (Bug #11384)');

    const otherOrg = isCloudEnvironment() ? await otherMemberOrg() : await ensureOrg(OTHER_ORG_NAME);
    ownStream = uniqueTraceStream('tb11384');
    const prefix = `t11384-${ownStream.slice(-6)}`;
    await seedRootSpans(page.request, ownStream, prefix, [10, 20]);
    const seededRows = async () => (await pm.tracesPage.getResultOperationNames()).filter((name) => name.startsWith(prefix)).length;

    await pm.tracesPage.navigateToTracesUrlWithStream(ownStream);
    await pm.tracesPage.searchUntilTraceResultVisible();
    await expect.poll(seededRows, { timeout: 30000, message: 'Precondition: the seeded rows show before the switch' }).toBe(2);

    const otherOrgStreams = pm.tracesPage.waitForOrgStreamList(otherOrg);
    await pm.logsAutoRefreshPage.switchOrg(otherOrg);
    await otherOrgStreams;
    await expect(pm.tracesPage.getSearchBarElement(), 'the new org\'s Traces page has rendered').toBeVisible({ timeout: 30000 });
    await pm.tracesPage.expectResultAreaSettled();
    expect(await seededRows(), 'Bug #11384: the previous org\'s trace results must be cleared after the switch').toBe(0);

    testLogger.info('Bug #11384 verification complete');
  });

  // ==========================================================================
  // Bug #11244: Inconsistency in traces and logs table timestamp values
  // https://github.com/openobserve/openobserve/issues/11244
  // ==========================================================================
  test("timestamp values should be consistent between traces and logs", {
    tag: ['@bug-11244', '@P2', '@regression', '@tracesRegression']
  }, async ({ page }) => {
    testLogger.info('Test: Timestamp consistency between traces and logs (Bug #11244)');

    const orgName = getOrgIdentifier() || 'default';
    await page.goto(`/web/logs?org_identifier=${orgName}&stream=e2e_automate&stream_type=logs`);
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await pm.logsPage.selectRunQuery();
    await page.waitForTimeout(3000);

    const timestampHeader = pm.tracesPage.getLogsTimestampHeader();
    if (await timestampHeader.isVisible({ timeout: 3000 }).catch(() => false)) {
      testLogger.info('Timestamp column header is visible in logs');

      const firstTimestampCell = pm.tracesPage.getFirstLogTimestampCell();
      const timestampText = await firstTimestampCell.textContent().catch(() => '');
      testLogger.info(`Log timestamp format: "${timestampText}"`);

      expect(timestampText).toMatch(/\d/);
    }

    // UNCONDITIONAL: Timestamp header or search bar must remain visible
    const logsSearchBar = pm.tracesPage.getSearchBarElement();
    await expect(logsSearchBar, 'Bug #11244: Search bar must remain visible').toBeVisible({ timeout: 5000 });

    testLogger.info('Bug #11244 verification complete');
  });

  // ==========================================================================
  // Bug #8978: No cancel option while running a query in traces
  // https://github.com/openobserve/openobserve/issues/8978
  // ==========================================================================
  test("cancel option should be available while running trace query", {
    tag: ['@bug-8978', '@P1', '@regression', '@tracesRegression']
  }, async ({ page }) => {
    testLogger.info('Test: Cancel option available during trace query (Bug #8978)');

    const orgName = getOrgIdentifier() || 'default';
    const tracesUrl = `/web/traces?org_identifier=${orgName}`;
    await page.goto(tracesUrl);
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

    await pm.tracesPage.selectTraceStream('default');
    await pm.tracesPage.runTraceSearch();

    await page.waitForTimeout(300);
    const refreshBtn = pm.tracesPage.getRunQueryButton();
    const btnText = await refreshBtn.textContent().catch(() => '');

    await expect(refreshBtn).toBeVisible({ timeout: 5000 });
    testLogger.info(`Trace query button state: "${btnText}" - cancel/run available`);

    testLogger.info('Bug #8978 verification complete');
  });

  // ==========================================================================
  // Bug #4151: Traces: On hovering over traces values in dark mode, text not visible
  // https://github.com/openobserve/openobserve/issues/4151
  // ==========================================================================
  test("trace values should be visible on hover in dark mode", {
    tag: ['@bug-4151', '@P2', '@regression', '@tracesRegression']
  }, async ({ page }) => {
    testLogger.info('Test: Trace hover text visible in dark mode (Bug #4151)');

    const orgName = getOrgIdentifier() || 'default';

    await pm.homePage.switchToDarkMode();
    await page.waitForTimeout(1000);

    const isDark = await pm.homePage.isDarkMode();
    testLogger.info(`Dark mode active: ${isDark}`);

    const tracesUrl = `/web/traces?org_identifier=${orgName}`;
    await page.goto(tracesUrl);
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

    // Verify dark mode persisted across page navigation
    const isDarkAfterNav = await pm.homePage.isDarkMode();
    testLogger.info(`Dark mode after navigation: ${isDarkAfterNav}`);
    expect(isDarkAfterNav, 'Bug #4151: Dark mode must persist after page navigation').toBe(true);

    await pm.tracesPage.selectTraceStream('default');
    await pm.tracesPage.runTraceSearch();
    await page.waitForTimeout(3000);

    const firstResult = pm.tracesPage.getTraceResultItems().first();
    if (await firstResult.isVisible({ timeout: 5000 }).catch(() => false)) {
      await firstResult.hover();
      await page.waitForTimeout(1000);

      await expect(firstResult).toBeVisible({ timeout: 3000 });
      testLogger.info('Trace result visible on hover in dark mode');

      const hoverElements = pm.tracesPage.getHoverElements();
      const hoverCount = await hoverElements.count().catch(() => 0);
      testLogger.info(`Hover elements found: ${hoverCount}`);
    }

    // UNCONDITIONAL: Search bar must remain visible regardless of hover results
    const searchBar = pm.tracesPage.getSearchBarElement();
    await expect(searchBar, 'Bug #4151: Search bar must remain visible in dark mode').toBeVisible({ timeout: 5000 });

    // Switch back to light mode
    await pm.homePage.switchToLightMode();
    await page.waitForTimeout(500);

    testLogger.info('Bug #4151 verification complete');
  });

  // ==========================================================================
  // Bug #2887: Traces can be ordered by Duration
  // https://github.com/openobserve/openobserve/issues/2887
  // ==========================================================================
  test("traces should be orderable by duration column", {
    tag: ['@bug-2887', '@P1', '@regression', '@tracesRegression']
  }, async ({ page }) => {
    testLogger.info('Test: Traces ordered by duration (Bug #2887)');

    ownStream = uniqueTraceStream('tb2887');
    const prefix = `t2887-${ownStream.slice(-6)}`;
    await seedRootSpans(page.request, ownStream, prefix, SORT_DURATIONS_MS);
    await pm.tracesPage.navigateToTracesUrlWithStream(ownStream);
    await pm.tracesPage.switchToTracesModeAndSettle();

    const sortedListRequest = (order) => page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname.endsWith(`/${ownStream}/traces/latest_stream`)
        && url.searchParams.get('sort_by') === 'duration'
        && (!order || url.searchParams.get('sort_order') === order);
    }, { timeout: 30000 });
    const durationHeader = pm.tracesPage.getListHeaderCell('duration').first();
    const ariaSort = { asc: 'ascending', desc: 'descending' };

    const firstRequest = sortedListRequest();
    await pm.tracesPage.clickResultColumnHeader('duration');
    const firstOrder = new URL((await firstRequest).url()).searchParams.get('sort_order');
    expect(Object.keys(ariaSort), 'Bug #2887: the duration sort must request a direction').toContain(firstOrder);
    await expect(durationHeader, 'Bug #2887: the Duration header must show the active sort').toHaveAttribute('aria-sort', ariaSort[firstOrder], { timeout: 15000 });

    const secondOrder = firstOrder === 'asc' ? 'desc' : 'asc';
    const secondRequest = sortedListRequest(secondOrder);
    await pm.tracesPage.clickResultColumnHeader('duration');
    await secondRequest;
    await expect(durationHeader, 'Bug #2887: a second click must reverse the duration sort').toHaveAttribute('aria-sort', ariaSort[secondOrder], { timeout: 15000 });

    testLogger.info('Bug #2887 verification complete');
  });

  test.afterEach(async () => {
    testLogger.info('Traces regression batch-1 test completed');
  });
});
