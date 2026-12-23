// tracesPage.js
import { expect } from '@playwright/test';
import { confirmDraftSignOut } from '../generalPages/draftSignOut.js';


import { dateTimeButtonLocator, relative30SecondsButtonLocator, absoluteTabLocator, Past30SecondsValue } from '../commonActions.js';
const testLogger = require('../../playwright-tests/utils/test-logger.js');
const MonacoEditorHelper = require('../../playwright-tests/utils/MonacoEditorHelper.js');
const { isCloudEnvironment } = require('../cloudPages/cloud-env.js');
const { ingestTraces } = require('../../playwright-tests/utils/trace-ingestion.js');
const { orgId } = require('../../playwright-tests/utils/traces-api.js');
const { decodeSearchSql } = require('../../playwright-tests/utils/auto-run-helpers.js');

// Rate and Errors come from web/src/plugins/traces/metrics/metrics.json; Duration is the latency heatmap.
const TRACES_METRICS_PANELS = ['Rate', 'Errors', 'Duration'];
const CHART_ZOOM_START_RATIO = 0.35;
const CHART_ZOOM_END_RATIO = 0.75;
const CHART_DRAG_STEPS = 20;
const QUERY_CLEAR_ATTEMPTS = 10;
const DURATION_UNIT_US = { us: 1, ms: 1000, s: 1000000 };

export function decodedSqlOf(request) {
  if (request.method() !== 'POST' || !/_search/.test(request.url())) return null;
  const body = request.postDataJSON?.() ?? null;
  const query = body?.query ?? {};
  if (typeof query.sql !== 'string') return null;
  const base64 = body.encoding === 'base64' || query.encoding === 'base64';
  return {
    sql: base64 ? Buffer.from(query.sql, 'base64').toString('utf8') : query.sql,
    start: query.start_time,
    end: query.end_time,
  };
}

// The table search: spans mode posts a base64 `SELECT *` SQL.
export const isTableSearch = (q) => /^SELECT \* FROM/.test(q.sql);

// Shapes only Drill down sends: per-field value counts, its histogram strip, and a selection/baseline split.
export const DRILL_DOWN_SHAPES = [
  /COALESCE\(CAST\(.+ AS VARCHAR\), '.*'\) AS value\b/i,
  /\bhistogram\("[^"]+"\) AS t, /i,
  /'(selection|baseline)' AS series\b/i,
];
export const isDrillDownQuery = (q) =>
  !isTableSearch(q) && /\bFROM "default"/.test(q.sql) && DRILL_DOWN_SHAPES.some((shape) => shape.test(q.sql));

// The band's bounds in µs as the SQL writes them; a missing side is absent.
export function bandSql(editorBand) {
  const toUs = (m) => (m ? Number(m[1]) * DURATION_UNIT_US[m[2]] : null);
  const lo = toUs(editorBand.match(/duration >= '(\d+)(us|ms|s)'/));
  const hi = toUs(editorBand.match(/duration < '(\d+)(us|ms|s)'/));
  return [lo ? `duration >= ${lo}` : '', hi !== null ? `duration < ${hi}` : ''].filter(Boolean).join(' AND ');
}

export class TracesPage {
  // Static so a beforeAll, which has no page fixture, can seed through its own context.
  static async seedTraces(browser, ageMs = 0) {
    const context = await browser.newContext({ storageState: 'playwright-tests/utils/auth/user.json' });
    const page = await context.newPage();
    try {
      for (const scenario of [{ count: 6, forceScenario: 'error' }, { count: 10, forceScenario: 'success' }]) {
        const seeded = await ingestTraces(page, scenario.count, { forceScenario: scenario.forceScenario, ageMs });
        expect(seeded.failed, `Seeding ${scenario.forceScenario} traces must succeed`).toBe(0);
      }
    } finally {
      await context.close();
    }
  }

  constructor(page) {
    this.page = page;

    // Navigation
    this.tracesMenuItem = page.locator('[data-test="menu-link-\\/traces-item"]');

    // Search Bar - Tab Toggles (post UX revamp: OToggleGroupItem buttons)
    // Source: web/src/plugins/traces/SearchBar.vue
    this.searchToggle = '[data-test="traces-search-mode-traces-btn"]';
    this.spansToggle = '[data-test="traces-search-mode-spans-btn"]';
    // Since #13852 the rail flyout and the toolbar tabs both open the in-page ?tab= view; the standalone routes are legacy redirects.
    this.tracesRailTile = '[data-test="nav-group-traces"]';
    // #13852: flyout child id is `nav-group-item-${child.name}-${child.tab}` (ONavGroup.vue:336).
    this.serviceMapsNavItem = '[data-test="nav-group-item-traces-service-graph"]';
    this.serviceGraphTabToggle = '[data-test="traces-service-graph-toggle"]';
    this.servicesCatalogTabToggle = '[data-test="traces-search-mode-services-catalog-btn"]';
    // Inline-safe selectors (defined in the inner components, so they work for
    // both the in-page tabs and the standalone pages).
    this.servicesCatalogTable = '[data-test="services-catalog-table"]';
    this.servicesCatalogEmpty = '[data-test="services-catalog-empty"]';
    this.servicesCatalogRefreshButton = '[data-test="services-catalog-refresh-btn"]';
    this.servicesCatalogDateTimePicker = '[data-test="services-catalog-date-time-picker"]';
    // No-data state inside the graph panel (OEmptyState rendered by
    // ServiceGraphNoDataState.vue within the graph container).
    this.serviceGraphEmptyState = '[data-test="service-graph-container"] [data-test="o2-empty-state"]';

    // Search Bar - Controls
    this.showMetricsToggle = '[data-test="traces-search-bar-show-metrics-toggle-btn"]';
    this.resetFiltersButton = '[data-test="traces-search-bar-reset-filters-btn"]';
    this.sqlModeToggle = '[data-cy="syntax-guide-button"]';
    this.dateTimeDropdown = '[data-test="logs-search-bar-date-time-dropdown"]';
    this.refreshButton = '[data-test="logs-search-bar-refresh-btn"]';
    this.shareLinkButton = '[data-test="logs-search-bar-share-link-btn"]';

    // Main Components
    this.searchBar = '[data-test="logs-search-bar"]';
    this.queryPlaceholderTypewriter = '.query-editor-placeholder-typewriter';
    this.indexList = '[data-test="traces-search-index-list"]';
    this.fieldListCollapseButton = '[data-test="traces-search-field-list-collapse-btn"]';
    this.searchResult = '[data-test="logs-search-search-result"]';

    // Search Results
    // Source: web/src/plugins/traces/components/TracesSearchResultList.vue
    // Source: web/src/lib/core/Table/OTable.vue (rows use o2-table-row-{index})
    this.searchResultList = '[data-test="traces-search-result-list"]';
    this.searchResultItem = '[data-test="traces-search-result-list"] [data-test^="o2-table-row-"]:not([data-test="o2-table-row-drag-handle"])';
    this.searchResultCount = '[data-test="traces-count-badge"]';
    this.tracesCountBadge = '[data-test="traces-count-badge"]';
    this.tracesErrorCountBadge = '[data-test="traces-error-count-badge"]';
    this.traceRowOperationName = '[data-test="trace-row-operation-name"]';
    this.traceRowDuration = '[data-test="trace-row-duration"]';
    this.traceRowTimestamp = '[data-test="trace-row-timestamp-day"]';
    this.searchNotStartedState = '[data-test="traces-search-not-started-text"]';
    this.traceGraphChart = '[data-test="trace-details-service-map-chart"]';
    this.flameGraphChartScroll = '[data-test="flame-graph-view-chart-scroll"]';
    this.flameGraphRulerLabel = '[data-test="flame-graph-view-chart-wrapper"] > div:first-child > span';
    this.shareTraceDetailsButton = '[data-test="trace-details-share-link-btn"]';
    this.dagNodeLabel = '[data-test="traces-trace-dag-wrapper"] .vue-flow__node [data-test="o-truncated-text"]';

    // Trace Details
    this.traceDetailsHeader = '[data-test="trace-details-header"]';
    this.traceDetailsSpanIdLabel = '[data-test="trace-details-sidebar-header-toolbar-span-id"]';
    this.traceDetailsBackButton = '[data-test="trace-details-back-btn"]';
    this.traceDetailsCloseButton = '[data-test="trace-details-close-btn"]';
    this.traceDetailsCopyTraceIdButton = '[data-test="trace-details-copy-trace-id-btn"]';
    this.traceDetailsShareLinkButton = '[data-test="trace-details-share-link-btn"]';
    this.traceDetailsTree = '[data-test="trace-details-tree"]';
    this.traceDetailsTimelineChart = '[data-test="trace-details-timeline-chart"]';
    this.traceDetailsToggleTimelineButton = '[data-test="trace-details-toggle-timeline-btn"]';
    this.traceDetailsViewLogsButton = '[data-test="trace-details-view-logs-btn"]';
    this.traceDetailsLogStreamsSelect = '[data-test="trace-details-log-streams-select"]';
    this.traceDetailsSearchInput = '[data-test="trace-details-search-input"]';
    this.traceDetailsSearchInputField = '[data-test="trace-details-search-input-field"]';
    this.traceDetailsSidebar = '[data-test="trace-details-sidebar"]';
    this.traceDetailsViewSessionReplayButton = '[data-test="trace-details-view-session-replay-btn"]';

    // ===== LLM PREVIEW PANE (GenAI v5 parts) SELECTORS =====
    // Source: web/src/plugins/traces/TraceDetailsSidebar.vue + LLMContentRenderer.vue
    // + TraceTree.vue (span rows/select buttons). Preview tab shown v-if=canPreviewSpan;
    // Input/Output panes render LLMContentRenderer (messages / tool / json views).
    // `.tool-content` / `.io-section` / `.thread-view` carry NO data-test in the
    // Vue source (verified); they are scoped under a stable data-test ancestor
    // where one exists so the layout-coupled class names can't leak outside the
    // sidebar / thread surfaces.
    this.llmPreviewTab = '[data-test="trace-details-sidebar-tabs-preview"]';
    this.llmObservationBadge = '[data-test="trace-details-sidebar-observation-badge"]';
    this.llmIoSection = '[data-test="trace-details-sidebar"] .io-container .io-section';
    this.llmToolContent = '[data-test="trace-details-sidebar"] .tool-content';
    this.llmExpandBtn = '[data-test="traces-llm-content-renderer-expand-btn"]';
    // ThreadView.vue root div carries only the semantic `thread-view` class (no
    // data-test); it is the component root, not a framework-generated utility class.
    this.llmThreadView = '.thread-view';
    this.traceTreeSpanContainer = '[data-test^="trace-tree-span-container-"]';

    // Service Graph (Enterprise)
    this.serviceGraphChart = '[data-test="service-graph-chart"]';
    this.serviceGraphRefreshButton = '[data-test="service-graph-refresh-btn"]';

    // ===== DRILL DOWN AND RED CHART SELECTORS (VERIFIED against Vue source) =====
    this.insightsButton = '[data-test="traces-search-mode-drilldown-btn"]';
    // SearchResult.vue: error-count badge doubles as the error-only toggle
    this.errorOnlyToggle = '[data-test="traces-error-count-badge"]';
    this.metricsToggle = '[data-test="traces-search-bar-show-metrics-toggle-btn"]';
    // Metrics dashboard container
    // Source: web/src/plugins/traces/metrics/TracesMetricsDashboard.vue
    this.tracesMetricsDashboard = '[data-test="traces-metrics-dashboard"]';
    // No-stream prompt rendered before a stream is selected
    // Source: web/src/plugins/traces/TracesNoStreamState.vue
    this.tracesNoStreamCard = '[data-test="traces-no-stream-select-stream-card"]';
    this.tracesNoStreamsInOrg = '[data-test="traces-no-streams-in-org-text"]';
    // Duration latency heatmap — source: web/src/plugins/traces/metrics/TracesLatencyHeatmap.vue
    this.latencyHeatmap = '[data-test="traces-latency-heatmap"]';
    // A drawn box opens a popover; nothing is applied until one of its actions is clicked.
    this.heatmapSelectionBox = '[data-test="traces-latency-heatmap-selection"]';
    this.heatmapSelectionCount = '[data-test="traces-latency-heatmap-selection-count"]';
    this.heatmapSelectionFilter = '[data-test="traces-latency-heatmap-selection-filter"]';
    this.heatmapSelectionDrillDown = '[data-test="traces-latency-heatmap-selection-drill-down"]';
    this.heatmapSelectionClear = '[data-test="traces-latency-heatmap-selection-clear"]';
    // Auto Run (live mode) toggle in the Run Query dropdown — source: web/src/plugins/traces/SearchBar.vue
    this.liveModeToggleItem = '[data-test="traces-search-bar-live-mode-toggle-btn"]';

    // ===== DRILL DOWN (web/src/plugins/traces/metrics/TracesDrillDown.vue wraps the shared LogsDrillDown) =====
    this.comparisonPage = '[data-test="traces-drill-down"] [data-test="logs-drilldown-rows"]';
    this.comparisonError =
      '[data-test="traces-drill-down"] [data-test="logs-drilldown-error"], [data-test="traces-drill-down-schema-error"]';
    // One notice covers both an empty selection and an empty baseline.
    this.comparisonSideEmpty = '[data-test="traces-drill-down"] [data-test="logs-drilldown-selection-empty"]';
    this.comparisonNoFields = '[data-test="traces-drill-down"] [data-test="logs-drilldown-empty"]';
    this.comparisonCardLoading = '[data-test="traces-drill-down"] [data-test="loading-progress-travel"]';
    this.drillDownSelectedChip = '[data-test="traces-drill-down"] [data-test="logs-drilldown-selected-chip"]';
    this.drillDownBaselineChip = '[data-test="traces-drill-down"] [data-test="logs-drilldown-baseline-chip"]';
    this.drillDownPresetButton = '[data-test="traces-drill-down"] [data-test="logs-drilldown-preset"]';
    this.drillDownPresetOption = (preset) => `[data-test="logs-drilldown-preset-${preset}"]`;
    this.drillDownBaselineOption = (mode) => `[data-test="logs-drilldown-baseline-mode-${mode}"]`;
    this.comparisonFieldCards = '[data-test="traces-drill-down"] [data-test="logs-drilldown-card"]';
    this.drillDownCardFor = (field) => `[data-test="traces-drill-down"] [data-test="logs-drilldown-card"][data-field="${field}"]`;
    this.drillDownCardMenu = '[data-test="logs-drilldown-card-menu"]';
    this.drillDownValueEntry = '[data-test="logs-drilldown-entry"]';
    // A ⋮ entry opens the same compact action menu a bar click opens.
    this.drillDownInclude = '[data-test="logs-drilldown-point-include"]';
    this.drillDownPage = '[data-test="traces-drill-down"]';

    // Index List / Field List
    this.streamSelect = '[data-test="log-search-index-list-select-stream"]';
    this.fieldSearchInput = '[data-test="log-search-index-list-field-search-input"]';
    this.fieldsTable = '[data-test="traces-search-index-list"]';

    // Span Components
    this.spanBlock = '[data-test="span-block"]';
    this.spanBlockContainer = '[data-test="span-block-container"]';
    this.spanBlockDuration = '[data-test="span-block-duration"]';

    // Error States
    this.noStreamSelectedText = '[data-test="logs-search-no-stream-selected-text"]';
    this.resultNotFoundText = '[data-test="traces-search-result-not-found-text"]';
    this.errorMessage = '[data-test="traces-search-error-message"]';

    // Query Editor
    // The traces SearchBar.vue renders <code-query-editor editor-id="traces-query-editor">
    // CodeQueryEditor.vue renders <div data-test="query-editor" id="{editorId}">
    // SQL mode toggle: SyntaxGuide OButton has data-cy="syntax-guide-button"
    this.sqlModeButton = '[data-cy="syntax-guide-button"]';
    this.queryEditor = '[data-test="query-editor"]';
    this.queryEditorContainer = '[data-test="query-editor"]';
    this.queryErrorMessage = '[data-test="traces-search-error-message"]';
    this.viewLines = '.view-lines';

    // Time Range Selectors
    this.dateTimeRelative15mButton = '[data-test="date-time-relative-15-m-btn"]';
    this.dateTimeRelative1mButton = '[data-test="date-time-relative-1-m-btn"]';
    this.dateTimeRelativeCustomButton = '[data-test="date-time-relative-custom-btn"]';

    // Trace Tree/Span Selectors
    this.traceTreeSpanServiceName = '[data-test="trace-tree-span-service-name"]';
    this.traceTreeSpanServiceNamePrefix = '[data-test^="trace-tree-span-service-name-"]';

    // Field List Toggle
    this.fieldListToggleButton = '[data-test="traces-search-field-list-collapse-btn"]';

    // Legacy/Common
    this.dateTimeButton = dateTimeButtonLocator;
    this.relative30SecondsButton = page.locator(relative30SecondsButtonLocator);
    this.absoluteTab = absoluteTabLocator;
    // Profile menu / sign-out — navbar selectors verified against Header.vue
    this.profileButton = page.locator('[data-test="header-my-account-profile-icon"]');
    this.signOutButton = page.locator('[data-test="menu-link-logout-item"]');

    // Trace details — datetime absolute tab Start/End time fields (OInput convention)
    this.datetimeStartTime = '[data-test="datetime-start-time-field"]';
    this.datetimeEndTime = '[data-test="datetime-end-time-field"]';

    // Field list header expansion (Field rows include data-test=`log-search-expand-{name}-field-btn`)
    this.fieldExpandPrefix = '[data-test^="log-search-expand-"]';

    // Trace details span attribute table (rendered inside trace-details-sidebar)
    this.traceDetailsSidebarRow = '[data-test="trace-details-sidebar"] [data-test^="o2-table-row-"]';

    this.moreMenuButton = '[data-test="traces-search-bar-more-menu-btn"]';
    this.openDropdownMenu = page.getByRole('menu');
    this.sqlModeSwitch = '[data-test="traces-search-bar-sql-mode-toggle-btn"]';
    this.menuPinSavedViewsButton = '[data-test="traces-search-bar-menu-pin-saved-views-btn"]';
    this.menuListSavedViewsButton = '[data-test="traces-search-bar-menu-list-saved-views-btn"]';
    this.menuCreateSavedViewButton = '[data-test="traces-search-bar-menu-create-saved-view-btn"]';
    this.pinnedSavedViewsGroup = '[data-test="traces-search-bar-saved-views"]';
    this.pinnedSavedViewsTrigger = '[data-test="traces-search-bar-saved-views-btn"]';
    this.pinnedSavedViewItemPrefix = '[data-test^="traces-saved-view-apply-"]';
    this.savedViewNameInput = '[data-test="traces-saved-view-name-input"]';

    this.waterfallAxisLastLabels = '[data-test="trace-header-tic-label-3"]';
    this.spanBar = '[data-test="span-marker"]';
    this.spanRow = '[data-test="span-block-container"]';
    this.spanBarTrack = '[data-test="span-block-select-trigger"]';

    // Span sidebar → Attributes → Apply & Search (TraceDetailsSidebar.vue)
    this.sidebarAttributesTab = '[data-test="trace-details-sidebar-tabs-attributes"]';
    this.sidebarAttributesViewJson = '[data-test="trace-details-sidebar-attributes-view-json"]';
    this.sidebarAttributesViewTable = '[data-test="trace-details-sidebar-attributes-view-table"]';
    this.sidebarAttributesTable = '[data-test="trace-details-sidebar-attributes-tenstack-table"]';
    this.sidebarAttributesJson = '[data-test="trace-details-sidebar-attributes-table"]';
    this.sidebarServiceName = '[data-test="trace-details-sidebar-header-toolbar-service"]';
    this.sidebarAttributeFieldCell = '[data-test="o2-table-cell-field"]';
    this.sidebarAttributeRow = '[data-test^="o2-table-row-"]';
    this.attributeValueDropdownBtn = '[data-test="attribute-value-cell-dropdown-btn"]';
    this.attributeFilterActionPrefix = 'trace-details-sidebar-attr-filter-action-';
    this.jsonFilterActionPrefix = 'trace-details-sidebar-json-filter-action-';
    this.jsonPreviewKeyPrefix = 'json-preview-key-';
    this.jsonFieldDropdownBtn = '[data-test="json-preview-field-dropdown-btn"]';
    this.flameGraphCanvas = '[data-test="flame-graph-view-chart-wrapper"] canvas';
    this.flameGraphSidebar = '[data-test="trace-details-flame-graph-sidebar"]';

    // Run query / Cancel and the result-area states around a cancelled search
    this.cancelSearchButton = '[data-test="traces-search-bar-cancel-btn"]';
    this.searchCancelledState = '[data-test="traces-search-cancelled-state"]';
    this.traceListStreamUrl = '**/traces/latest_stream**';
  }

  // Getter methods for common trace elements
  getTraceResultItems() {
    return this.page.locator(this.searchResultItem);
  }

  async navigateToTraces() {
    // Cloud: sidebar click may silently fail — verify URL and fallback to direct navigation
    if (isCloudEnvironment()) {
      await this.tracesMenuItem.click();
      await this.page.waitForURL('**/traces**', { timeout: 5000 }).catch(async () => {
        await this.navigateToTracesUrl();
      });
      return;
    }
    // The sidebar click can be swallowed by the nav flyout under load, so retry until the traces route loads.
    await expect(async () => {
      await this.tracesMenuItem.click();
      await this.page.waitForURL('**/traces**', { timeout: 5000 });
    }).toPass({ timeout: 30000, intervals: [500, 1000, 2000] });
  }

  /** Holds every stream-list and schema response until the returned release() runs, so Traces is still loading when the user leaves. */
  async holdStreamResponses() {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const held = [];
    const delivered = [];
    const pattern = /\/api\/[^/]+\/streams(\?|\/[^/]+\/schema|$)/;
    await this.page.route(pattern, async (route) => {
      held.push(route.request().url());
      let done;
      delivered.push(new Promise((resolve) => { done = resolve; }));
      await gate;
      // fetch + fulfill, so release() resolves only once the page has every held response.
      await route.fetch().then((response) => route.fulfill({ response })).catch(() => {});
      done();
    });
    return {
      held,
      release: async () => {
        release();
        await Promise.all(delivered);
        await this.page.unroute(pattern);
      },
    };
  }

  async clickLogsMenuItem() {
    await this.page.locator('[data-test="menu-link-\\/logs-item"]').click();
  }

  async validateTracesPage() {

    await expect(this.page.locator('[data-test="logs-search-bar-sql-mode-toggle-btn"]')).toBeDefined();
    await expect(this.page.locator('[data-test="logs-search-bar"]')).toBeDefined();

  }

  async tracesPageDefaultOrg() {
    // Open the org dropdown via the trigger inside the navbar select
    await this.page.locator('[data-test="navbar-organizations-select-trigger"]').click();
    // The default org row uses the per-identifier data-test attribute
    await this.page.locator('[data-test-org-identifier="default"]').first().click();
  }

  async tracesPageDefaultMultiOrg() {
    await this.page.locator('[data-test="navbar-organizations-select-trigger"]').click();
    await this.page.locator('[data-test-org-identifier="defaulttestmulti"]').first().click();
  }

  async tracesPageURLValidation() {
    // TODO: fix the test
    // await expect(this.page).not.toHaveURL(/default/);

  }

  async tracesURLValidation() {

    await expect(this.page).toHaveURL(/traces/);

  }


  // New helper methods for traces functionality

  async selectTraceStream(streamName = 'default') {
    // OSelect renders an outer wrapper div with the consumer data-test and an
    // inner PopoverTrigger <button type="button"> that actually opens the
    // listbox. Reka's PopoverTrigger button does NOT have `role=button`
    // because the role is implicit on a real <button>, so we use a CSS
    // selector that matches a real <button> element inside the wrapper.

    const wrapper = this.page.locator(this.streamSelect);
    await wrapper.waitFor({ state: 'visible', timeout: 10000 });

    // The wrapper renders immediately, but its options arrive with the async
    // stream-list fetch. Opening the popover before then finds an empty list,
    // every retry below misses, and selection silently no-ops — which surfaces
    // later as "Select Stream First" and zero query results. Wait for the
    // option to exist in the DOM first.
    const optionReady = `[data-test="log-search-index-list-select-stream-option"][data-test-value="${streamName}"]`;
    await this.page
      .locator(optionReady)
      .first()
      .waitFor({ state: 'attached', timeout: 15000 })
      .catch(async () => {
        // Options are only mounted while the popover is open — open it, wait,
        // then leave it open for the selection logic below.
        const t = wrapper.locator('button[type="button"]').first();
        await t.click({ force: false }).catch(() => {});
        await this.page
          .locator(optionReady)
          .first()
          .waitFor({ state: 'attached', timeout: 15000 })
          .catch(() => {});
      });

    // Check the popover-trigger button's aria-expanded state — already
    // selected streams will reflect in the trigger button text.
    const trigger = wrapper.locator('button[type="button"]').first();
    await trigger.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    const currentText = await trigger.textContent().catch(() => '');
    if (currentText && currentText.includes(streamName)) {
      return;
    }
    // Only open the popover if it isn't already (the readiness wait above may
    // have opened it) — an unconditional click would toggle it shut.
    const popover = this.page.locator('[data-test="log-search-index-list-select-stream-popover"]');
    if (!(await popover.isVisible({ timeout: 500 }).catch(() => false))) {
      await trigger.click({ force: false });
      await popover.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    }

    // Try clicking the matching option directly by data-test-value. Retry
    // up to 3 times — OSelect uses virtualised ListboxItem rendering which
    // can drop the first synthetic click.
    const optionSel = `[data-test="log-search-index-list-select-stream-option"][data-test-value="${streamName}"]`;
    let clicked = false;
    for (let attempt = 0; attempt < 3 && !clicked; attempt++) {
      const opt = this.page.locator(optionSel).first();
      if (await opt.isVisible({ timeout: 2000 }).catch(() => false)) {
        await opt.click({ force: false });
        await this.page.waitForTimeout(800);
        // Verify selection took: trigger button text should now contain stream name.
        const trgText = await trigger.textContent().catch(() => '');
        if (trgText && trgText.includes(streamName)) {
          clicked = true;
          break;
        }
        // Re-open popover and try again.
        if (!await popover.isVisible({ timeout: 200 }).catch(() => false)) {
          await trigger.click({ force: false });
          await popover.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
        }
      } else {
        // Type into filter to filter the list.
        await this.page.keyboard.type(streamName, { delay: 50 });
        await this.page.waitForTimeout(300);
      }
    }

    // If popover is still open, dismiss it by pressing Escape.
    if (await popover.isVisible({ timeout: 500 }).catch(() => false)) {
      await this.page.keyboard.press('Escape').catch(() => {});
    }

    await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  }

  async runTraceSearch() {
    await this.page.locator(this.refreshButton).click();
    await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    // Wait for one of the terminal search states to appear so callers can
    // assert on a stable DOM (badge or no-results banner or error).
    await Promise.any([
      this.page.locator(this.tracesCountBadge).first().waitFor({ state: 'visible', timeout: 12000 }),
      this.page.locator(this.resultNotFoundText).waitFor({ state: 'visible', timeout: 12000 }),
      this.page.locator(this.errorMessage).waitFor({ state: 'visible', timeout: 12000 }),
      this.page.locator(this.searchResultItem).first().waitFor({ state: 'visible', timeout: 12000 }),
    ]).catch(() => {});
    // Small buffer for Vue reactivity / animation
    await this.page.waitForTimeout(500);
  }

  async resetAllFilters() {
    await this.page.locator(this.resetFiltersButton).click();
  }

  async toggleFieldList() {
    await this.page.locator(this.fieldListCollapseButton).click();
  }

  async expectSearchResultsVisible() {
    await expect(this.page.locator(this.searchResultList)).toBeVisible({ timeout: 10000 });
  }

  async expectNoResultsMessage() {
    await expect(this.page.locator(this.resultNotFoundText)).toBeVisible();
  }

  async expectTraceDetailsVisible(timeout = 15000) {
    await expect(this.page.locator(this.traceDetailsTree)).toBeVisible({ timeout });
  }

  /** `fromUs` / `toUs` are microsecond epoch bounds (traceDetails.utils.ts resolveUrlTimeRange). */
  async navigateToTraceDetailsUrl({ traceId, fromUs, toUs, stream = 'default', org = process.env['ORGNAME'] || 'default' }) {
    const baseUrl = (process.env['ZO_BASE_URL'] || '').replace(/\/+$/, '');
    const url = `${baseUrl}/web/traces/trace-details?trace_id=${traceId}&stream=${stream}&from=${fromUs}&to=${toUs}&org_identifier=${org}`;
    await this.page.goto(url);
    await this.page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
  }

  async expectTraceTreeSpanOperationName(spanId, operationName) {
    await expect(this.page.locator(`[data-test="trace-tree-span-operation-name-${spanId}"]`)).toHaveText(operationName, { timeout: 30000 });
  }

  async expectSpanTokens(spanId, text) {
    await expect(this.page.locator(`[data-test="trace-tree-span-tokens-${spanId}"]`)).toContainText(text, { timeout: 30000 });
  }

  /** The currency sign is an icon, so the cell's text is just the amount, e.g. "0.0060". */
  async expectSpanCostShown(spanId) {
    await expect(this.page.locator(`[data-test="trace-tree-span-cost-${spanId}"]`)).toHaveText(/^\s*\d*\.?\d*[1-9]\d*\s*$/, { timeout: 30000 });
  }

  /** A span without usage of its own shows no amount: the tree leaves its usage cells empty or does not draw them. */
  async expectSpanNoUsage(spanId) {
    for (const cell of [`trace-tree-span-tokens-${spanId}`, `trace-tree-span-cost-${spanId}`]) {
      const texts = await this.page.locator(`[data-test="${cell}"]`).allInnerTexts();
      expect(texts.join('').trim(), `${cell} must show no amount`).toBe('');
    }
  }

  async expectSessionReplayButtonVisible() {
    await expect(this.page.locator(this.traceDetailsViewSessionReplayButton)).toBeVisible({ timeout: 15000 });
  }

  /** Callers must first prove the RUM bridge span rendered, or an absent button proves nothing. */
  async expectSessionReplayButtonHidden() {
    await expect(this.page.locator(this.traceDetailsViewSessionReplayButton)).toHaveCount(0);
  }

  async clickSessionReplayButton() {
    await expect(this.page.locator(this.traceDetailsViewSessionReplayButton)).toBeVisible({ timeout: 15000 });
    await this.page.locator(this.traceDetailsViewSessionReplayButton).click();
  }

  async navigateBackFromTraceDetails() {
    // Try to click back button if visible
    const backButton = this.page.locator(this.traceDetailsBackButton);
    if (await backButton.isVisible({ timeout: 3000 }).catch(() => false)) {
      await backButton.click();
      await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      return true;
    }

    // If no back button, trace details may be inline - try clicking elsewhere to collapse
    // or simply verify we're on the traces page
    const searchBarVisible = await this.isSearchBarVisible();
    if (searchBarVisible) {
      // Click on the search bar area to deselect/collapse any inline details
      await this.page.locator(this.searchBar).click().catch(() => {});
      await this.page.waitForTimeout(500);
      return true;
    }

    return false;
  }

  async toggleTimelineView() {
    await this.page.locator(this.traceDetailsToggleTimelineButton).click();
  }

  async expectTimelineVisible() {
    await expect(this.page.locator(this.traceDetailsTimelineChart)).toBeVisible();
  }

  async viewRelatedLogs() {
    await this.page.locator(this.traceDetailsViewLogsButton).click();
  }

  async copyTraceId() {
    await this.page.locator(this.traceDetailsCopyTraceIdButton).click();
  }

  async searchWithinTrace(searchText) {
    const searchField = this.page.locator(this.traceDetailsSearchInputField);
    await searchField.waitFor({ state: 'visible' });
    await searchField.fill(searchText);
    await this.page.keyboard.press('Enter');
  }

  async shareTraceLink() {
    await this.page.locator(this.traceDetailsShareLinkButton).click();
  }

  async toggleMetricsDashboard() {
    await this.getMoreMenuButton().click();
    await this.page.locator(this.showMetricsToggle).click();
    await this.page.keyboard.press('Escape');
  }

  async switchToServiceMaps() {
    // Flyout opens on a hover REST (~300ms), not the first hover — wait for the item before clicking.
    const item = this.page.locator(this.serviceMapsNavItem);
    await this.page.locator(this.tracesRailTile).hover();
    await item.waitFor({ state: 'visible', timeout: 10000 });
    await item.click();
    await this.page.waitForURL(/\/traces\?.*tab=service-graph/, { timeout: 10000 }).catch(() => {});
    await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  }

  // In-page toolbar tab on the Traces page (NOT the rail flyout) — clicking it
  // switches the view inline; the URL stays on /traces and gains
  // ?tab=service-graph. Waits for the inline graph view: the chart when
  // topology data exists, or the no-data state otherwise (topology needs the
  // service-graph daemon, which this suite does not seed).
  async navigateToServiceGraphViaTab() {
    await this.page.locator(this.serviceGraphTabToggle).click();
    await this.page.waitForURL(/\/traces\?.*tab=service-graph/, { timeout: 10000 });
    await this.page
      .locator(this.serviceGraphChart)
      .or(this.page.locator(this.serviceGraphEmptyState))
      .first()
      .waitFor({ state: 'visible', timeout: 15000 });
  }

  // In-page toolbar tab on the Traces page (NOT the rail flyout) — clicking it
  // switches the view inline; the URL stays on /traces and gains
  // ?tab=services-catalog. Waits for the inline catalog (table or empty state).
  async navigateToServicesViaTab() {
    await this.page.locator(this.servicesCatalogTabToggle).click();
    await this.page.waitForURL(/\/traces\?.*tab=services-catalog/, { timeout: 10000 });
    await this.page
      .locator(this.servicesCatalogTable)
      .or(this.page.locator(this.servicesCatalogEmpty))
      .first()
      .waitFor({ state: 'visible', timeout: 15000 });
  }

  async switchToSearchView() {
    await this.page.locator(this.searchToggle).click();
  }

  // Verify the toggle flipped, so a silently-failed click cannot green downstream assertions.
  async switchToSpansMode() {
    await this.page.locator(this.spansToggle).click();
    await this.expectSpansModeActive();
  }

  // The active search-mode toggle carries data-state="on" (OToggleGroupItem).
  async expectSpansModeActive() {
    await expect(this.page.locator(this.spansToggle))
      .toHaveAttribute('data-state', 'on', { timeout: 10000 });
  }

  async expectServiceGraphVisible() {
    await expect(this.page.locator(this.serviceGraphChart)).toBeVisible({ timeout: 10000 });
  }

  // In-page Service Graph tab view: the chart when topology data exists, else
  // the no-data state (this suite does not seed the service-graph daemon).
  async expectServiceGraphViewVisible() {
    await expect(
      this.page
        .locator(this.serviceGraphChart)
        .or(this.page.locator(this.serviceGraphEmptyState))
        .first()
    ).toBeVisible({ timeout: 15000 });
  }

  // In-page Services Catalog tab view: the table when data exists, else empty.
  async expectServicesCatalogVisible() {
    await expect(
      this.page
        .locator(this.servicesCatalogTable)
        .or(this.page.locator(this.servicesCatalogEmpty))
        .first()
    ).toBeVisible({ timeout: 15000 });
  }

  // The catalog toolbar's date-time picker reflects the shared search period.
  async expectServicesCatalogTimeRange(text) {
    await expect(this.page.locator(this.servicesCatalogDateTimePicker))
      .toContainText(text, { timeout: 10000 });
  }

  // The services-catalog toolbar tab is the active mode (data-state="on").
  async expectServicesCatalogTabActive() {
    await expect(this.page.locator(this.servicesCatalogTabToggle))
      .toHaveAttribute('data-state', 'on', { timeout: 10000 });
  }

  // Refresh the in-page Service Graph view.
  async refreshServiceGraph() {
    await this.page.locator(this.serviceGraphRefreshButton).click();
    await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  }

  async expectErrorMessage(errorText) {
    const errorElement = this.page.locator(this.errorMessage);
    await expect(errorElement).toBeVisible();
    if (errorText) {
      await expect(errorElement).toContainText(errorText);
    }
  }

  async setTimeToPast30Seconds() {
    // Set the time filter to the last 30 seconds
    await this.page.locator(this.dateTimeButton).click();
    await this.relative30SecondsButton.click();
  }

  async setTimeRange(range) {
    // Set time range based on provided value (e.g., '15m', '1h', '6d', '1M').
    // Source: web/src/components/DateTime.vue — items per period:
    //   s/m: [1,5,10,15,30,45], h: [1,2,3,6,8,12], d/w/M: [1,2,3,4,5,6]
    await this.page.locator(this.dateTimeButton).click();
    // Wait for relative tab content to mount
    await this.page.locator('[data-test^="date-time-relative-"]').first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});

    const rangeMap = {
      '15m': '[data-test="date-time-relative-15-m-btn"]',
      '30m': '[data-test="date-time-relative-30-m-btn"]',
      '1h': '[data-test="date-time-relative-1-h-btn"]',
      '6h': '[data-test="date-time-relative-6-h-btn"]',
      '12h': '[data-test="date-time-relative-12-h-btn"]',
      '24h': '[data-test="date-time-relative-1-d-btn"]',
      '2d': '[data-test="date-time-relative-2-d-btn"]',
      '6d': '[data-test="date-time-relative-6-d-btn"]',
      '1M': '[data-test="date-time-relative-1-M-btn"]',
    };

    const selector = rangeMap[range] || '[data-test="date-time-relative-15-m-btn"]';
    await this.page.locator(selector).click();
    await this.closeDateTimePickerIfOpen();
  }

  /** The auto-apply picker stays open after a pick, and its panel covers part of the query editor. */
  async closeDateTimePickerIfOpen() {
    const panel = this.page.locator('#date-time-menu');
    if (!(await panel.isVisible().catch(() => false))) return;
    await this.page.keyboard.press('Escape');
    const closed = await panel.waitFor({ state: 'hidden', timeout: 2000 }).then(() => true).catch(() => false);
    if (!closed) await this.page.locator(this.dateTimeButton).click();
    await expect(panel).toBeHidden({ timeout: 5000 });
  }

  async runSearch() {
    // Alias for runTraceSearch for consistency
    await this.runTraceSearch();
  }

  async verifyTimeSetTo30Seconds() {
    // Verify that the time filter displays "Past 30 Seconds"
    await expect(this.page.locator(this.dateTimeButton)).toContainText(Past30SecondsValue);
  }

  // Guards that a time-range change took effect before asserting downstream re-renders.
  async getTimeRangeLabel() {
    return (await this.page.locator(this.dateTimeButton).textContent().catch(() => '')) || '';
  }

  async setDateTime() {
    await expect(this.page.locator(this.dateTimeButton)).toBeVisible();
    await this.page.locator(this.dateTimeButton).click();
    await this.page.locator(this.absoluteTab).click();
    // Wait for absolute tab content (Start time field) to be visible
    await this.page.locator(this.datetimeStartTime).first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
  }

  async fillTimeRange(startTime, endTime) {
    // Source: web/src/components/DateTime.vue — OTime renders an OInput,
    // OInput inner native input uses data-test="${parent}-field"
    await this.page.locator(this.datetimeStartTime).fill(startTime);
    await this.page.locator(this.datetimeEndTime).fill(endTime);
  }

  async verifyDateTime(startTime, endTime) {
    await expect(this.page.locator(this.dateTimeButton)).toContainText(`${startTime} - ${endTime}`);
  }

  async signOut() {
    await this.profileButton.click();
    await this.signOutButton.click();
    await confirmDraftSignOut(this.page);
  }

  // Query Editor Methods
  async switchToSQLMode() {
    const sqlButton = this.page.locator(this.sqlModeButton);
    if (await sqlButton.isVisible({ timeout: 5000 }).catch(() => false)) {
      await sqlButton.click();
      // Wait for query editor to be visible after mode switch
      await this.page.locator(this.queryEditor).waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    }
  }

  async enterSQLQuery(query) {
    // Set Monaco editor value directly via the editor API; this avoids
    // DOM-input quirks and pointer interception in CI.
    const editorId = 'traces-query-editor';
    await this.page.locator(this.queryEditor).waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    const ok = await this.page.evaluate(({ editorId, query }) => {
      const w = /** @type {any} */ (window);
      if (!w.monaco?.editor?.getEditors) return false;
      const editors = w.monaco.editor.getEditors();
      // Match by container id (CodeQueryEditor.vue sets :id="editorId")
      const target = editors.find(e => {
        const node = e.getDomNode?.();
        return node && node.closest(`#${editorId}`);
      }) || editors[0];
      if (!target) return false;
      target.setValue(query);
      return true;
    }, { editorId, query });
    if (!ok) {
      throw new Error('Monaco editor not found for traces-query-editor');
    }
  }

  async runQuery() {
    await this.page.locator(this.refreshButton).click();
  }

  async expectQueryError() {
    const hasError = await this.page.locator(this.queryErrorMessage).isVisible({ timeout: 5000 }).catch(() => false);
    expect(hasError).toBeTruthy();
  }

  async expectQueryResults() {
    const hasResults = await this.page.locator(this.searchResultItem).first().isVisible({ timeout: 5000 }).catch(() => false) ||
                      await this.page.locator(this.tracesCountBadge).first().isVisible({ timeout: 5000 }).catch(() => false);
    expect(hasResults).toBeTruthy();
  }

  // Improved assertion methods to prevent false positives

  /**
   * Wait for search to complete and verify it's in a valid state
   * @returns {Object} Object with state flags (hasResults, hasNoResults, hasError)
   */
  async waitForSearchComplete() {
    // Wait for loading to finish
    const loadingIndicator = this.page.locator('[data-test*="loading"]').first();
    try {
      if (await loadingIndicator.isVisible({ timeout: 500 })) {
        await expect(loadingIndicator).not.toBeVisible({ timeout: 10000 });
      }
    } catch {
      // Loading might not always appear
    }

    // Check all possible states — a real row is the only positive result signal
    const hasResults = await this.page.locator(this.searchResultItem).first().isVisible({ timeout: 1000 }).catch(() => false);
    const hasNoResults = await this.page.locator(this.resultNotFoundText).isVisible({ timeout: 1000 }).catch(() => false);
    const hasError = await this.page.locator(this.errorMessage).isVisible({ timeout: 1000 }).catch(() => false);

    // Verify exactly one state is true
    const states = [hasResults, hasNoResults, hasError];
    const activeStates = states.filter(Boolean).length;

    if (activeStates !== 1) {
      throw new Error(`Invalid search state. Expected 1 active state but found ${activeStates}. Results: ${hasResults}, NoResults: ${hasNoResults}, Error: ${hasError}`);
    }

    if (hasError) {
      const errorText = await this.page.locator(this.errorMessage).textContent();
      throw new Error(`Search failed with error: ${errorText}`);
    }

    return { hasResults, hasNoResults, hasError };
  }

  /**
   * Verify search has results or handle appropriately
   * @param {Object} options - Options for handling no results
   */
  async verifySearchResults(options = {}) {
    const { allowNoResults = false, minResults = 0 } = options;
    const state = await this.waitForSearchComplete();

    if (!state.hasResults && !allowNoResults) {
      throw new Error('Expected search results but found none');
    }

    if (state.hasResults && minResults > 0) {
      const count = await this.getResultCount();
      if (count < minResults) {
        throw new Error(`Expected at least ${minResults} results but found ${count}`);
      }
    }

    return state;
  }

  /**
   * Get the count of search results
   * @returns {number} Number of results
   */
  async getResultCount() {
    const resultItems = await this.page.locator(this.searchResultItem).count();
    return resultItems;
  }

  /**
   * Verify element is visible with better error reporting
   * @param {string} selector - Element selector
   * @param {string} description - Description for error messages
   * @param {number} timeout - Timeout in ms
   */
  async verifyElementVisible(selector, description, timeout = 5000) {
    const element = this.page.locator(selector);
    try {
      await expect(element).toBeVisible({ timeout });
    } catch (error) {
      const isAttached = await element.isAttached().catch(() => false);
      const count = await element.count();
      throw new Error(
        `${description} not visible. Attached: ${isAttached}, Count: ${count}. ` +
        `Selector: ${selector}. Error: ${error.message}`
      );
    }
  }

  /**
   * Verify filter was applied by checking result change
   * @param {Function} applyFilterFn - Function to apply the filter
   * @param {string} filterDescription - Description of the filter
   */
  async verifyFilterApplied(applyFilterFn, filterDescription) {
    const initialCount = await this.getResultCount();
    await applyFilterFn();
    await this.waitForSearchComplete();
    const newCount = await this.getResultCount();

    // Verify filter is in query editor via Monaco editor model
    const queryText = await this.getQueryEditorContent();
    if (!queryText) {
      throw new Error(`Filter "${filterDescription}" not visible in query editor`);
    }

    return { initialCount, newCount, queryText };
  }

  /**
   * Safe element click with validation
   * @param {string} selector - Element selector
   * @param {string} description - Description for logging
   */
  async safeClick(selector, description) {
    const element = this.page.locator(selector);
    await this.verifyElementVisible(selector, description);
    await expect(element).toBeEnabled();
    await element.click();
  }

  /**
   * Verify page is in expected state
   */
  async verifyPageState() {
    const url = this.page.url();
    if (!url.includes('/traces')) {
      throw new Error(`Not on traces page. URL: ${url}`);
    }

    // Verify critical elements are present
    await this.verifyElementVisible(this.searchBar, 'Search bar');
  }

  /**
   * Handle element that might not exist
   * @param {string} selector - Element selector
   * @param {Function} actionFn - Action to perform if element exists
   * @param {string} skipReason - Reason to skip if element doesn't exist
   */
  async handleOptionalElement(selector, actionFn, skipReason) {
    const element = this.page.locator(selector);

    try {
      await expect(element).toBeVisible({ timeout: 5000 });
      await actionFn(element);
      return true;
    } catch {
      // Verify page is still valid before skipping
      await this.verifyPageState();
      return false;
    }
  }

  // ===== Functions moved from trace-test-helpers.js =====

  /**
   * Navigate to traces page with proper organization
   * @param {string} orgName - Organization name
   */
  async navigateToTracesUrl(orgName = null) {
    const org = orgName || process.env["ORGNAME"] || 'default';
    const baseUrl = (process.env["ZO_BASE_URL"] || '').replace(/\/+$/, '');
    const tracesUrl = `${baseUrl}/web/traces?org_identifier=${org}`;

    await this.page.goto(tracesUrl);

    try {
      await this.page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    } catch {
    }
  }

  /**
   * Navigate to the traces page carrying a `stream` query param. A full goto
   * re-fetches the stream list (fetched once on mount), so a stream ingested
   * AFTER the initial page load becomes selectable, and the `stream` param makes
   * the page auto-select it (Index.vue loadStreamLists matches queryParams.stream).
   */
  async navigateToTracesUrlWithStream(streamName) {
    const org = process.env["ORGNAME"] || 'default';
    const baseUrl = (process.env["ZO_BASE_URL"] || '').replace(/\/+$/, '');
    const tracesUrl = `${baseUrl}/web/traces?org_identifier=${org}&stream=${encodeURIComponent(streamName)}`;

    await this.page.goto(tracesUrl);

    try {
      await this.page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    } catch {
    }
  }

  traceRowLinks() {
    return this.page.locator('[data-test="trace-row-link"]');
  }

  // A cell without the link, so the row's own middle-click handler runs rather than the browser's native link handling.
  firstRowNonLinkCell() {
    return this.page
      .locator('[data-test^="o2-table-row-"]')
      .first()
      .locator('td[data-test^="o2-table-cell-"]:not(:has(a))')
      .first();
  }

  trackNewPages(context) {
    const opened = [];
    context.on('page', (p) => opened.push(p));
    return opened;
  }

  // The fixed wait is deliberate: a second tab would open late, and there is no event for "nothing else opened".
  async expectOneNewPage(opened) {
    await expect.poll(() => opened.length, { timeout: 10000 }).toBe(1);
    await this.page.waitForTimeout(1000);
    expect(opened, 'exactly one new tab must open').toHaveLength(1);
  }

  /**
   * Setup trace search with stream and time range
   * @param {string} streamName - Stream name to select
   */
  async setupTraceSearch(streamName = 'default') {
    // Select stream
    const streamSelector = this.page.locator(this.streamSelect);
    if (await streamSelector.isVisible({ timeout: 5000 })) {
      await this.selectTraceStream(streamName);
      await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    }

    // Set time range to 15 minutes
    await this.setTimeRange('15m');

    // Run search and wait for results
    await this.runTraceSearch();
    await this.waitForSearchCompletion(20000);
  }

  /**
   * Enter query in the query editor with proper clearing
   * @param {string} query - Query to enter
   */
  async enterTraceQuery(query) {
    const queryEditor = this.page.locator(this.queryEditor);

    try {
      await expect(queryEditor).toBeVisible({ timeout: 5000 });
      // A textarea fill, not a click: overlays intercept pointer events on the editor.
      await new MonacoEditorHelper(this.page).fillInputArea(queryEditor, query, 5000);
      await this.page.waitForTimeout(500);

    } catch (error) {
      throw new Error(`Failed to enter query: ${error.message}`);
    }
  }

  /**
   * Check if trace results are available with proper validation
   * @returns {Promise<boolean>} True if results are available
   */
  async hasTraceResults() {
    // Wait for loading to complete
    try {
      const loadingIndicator = this.page.locator('[data-test*="loading"]').first();
      if (await loadingIndicator.isVisible({ timeout: 500 })) {
        await loadingIndicator.waitFor({ state: 'hidden', timeout: 15000 });
      }
    } catch {
    }

    // Check for results with retries (handles parallel worker load)
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        // A real row is rendered as a TR with data-test^="o2-table-row-"
        // — the count badge is shown even with 0 results, so do NOT use it
        // here as a positive signal.
        const firstRow = this.page.locator(this.searchResultItem).first();
        if (await firstRow.isVisible({ timeout: 3000 })) {
          return true;
        }

        // Check for no results message
        if (await this.page.locator(this.resultNotFoundText).isVisible({ timeout: 2000 })) {
          return false;
        }

        // Check for error — return false so callers can check isErrorMessageVisible()
        const errorElement = this.page.locator(this.errorMessage);
        if (await errorElement.isVisible({ timeout: 1000 })) {
          return false;
        }

        // If not the last attempt, wait and retry
        if (attempt < maxAttempts) {
          await this.page.waitForTimeout(2000);
        }
      } catch (error) {
        if (attempt === maxAttempts) return false;
      }
    }

    return false;
  }

  /**
   * Get error traces in results.
   * Source: TracesSearchResultList.vue uses TraceStatusCell which renders a
   * SpanStatusCodeBadge — error rows have a status code badge with red theme.
   * Detect via the global error-count badge or rows tagged as errors.
   * @returns {Locator} Locator for the error-count badge (visible when there
   *   are 1+ error traces in the current result set)
   */
  getErrorTraces() {
    return this.page.locator(this.tracesErrorCountBadge);
  }

  /**
   * Reset all filters in trace search
   */
  async resetTraceFilters() {
    const resetButton = this.page.locator(this.resetFiltersButton);

    try {
      await expect(resetButton).toBeVisible({ timeout: 3000 });
      await resetButton.click();
      await this.page.waitForTimeout(1000);
    } catch {
    }
  }

  /**
   * Click on first trace result with proper validation
   */
  async clickFirstTraceResult() {
    const selectors = [
      this.page.locator(this.traceRowOperationName).first(),
      this.page.locator(this.searchResultItem).first(),
    ];

    for (const selector of selectors) {
      try {
        await expect(selector).toBeVisible({ timeout: 5000 });
        await selector.click();
        await this.page.waitForTimeout(2000);

        // Wait for potential URL change or trace details to load
        await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        return;
      } catch {
        continue;
      }
    }

    throw new Error('No trace result found to click');
  }

  /**
   * Expand field in field list.
   * Source: web/src/components/common/fieldPanel/FieldPanelRow.vue
   *   data-test="log-search-expand-{field.name}-field-btn"
   * @param {string} fieldName - Name of field to expand
   * @param {number} [timeout] - How long to wait for the field row to show up
   * @returns {boolean} True once the field's expansion is open
   */
  async expandTraceField(fieldName, timeout = 3000) {
    const expandButton = this.page.locator(`[data-test="log-search-expand-${fieldName}-field-btn"]`);
    const expansion = this.page.locator(`[data-test="o-field-list-expansion-${fieldName}"]`);

    try {
      await expect(expandButton).toBeVisible({ timeout });
      await expandButton.click();
      await expect(expansion).toBeVisible({ timeout: 10000 });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Wait until the field list has rendered a given field row.
   * @param {string} fieldName - A field every traces stream lists
   * @param {number} [timeout] - CI-sized wait for the stream's fields to load
   */
  async waitForTraceFieldList(fieldName = 'service_name', timeout = 20000) {
    await expect(
      this.page.locator(`[data-test="log-search-expand-${fieldName}-field-btn"]`),
    ).toBeVisible({ timeout });
  }

  /**
   * Include a value of an expanded field as a filter by ticking it in the field's values list.
   * Source: web/src/components/common/FieldValuesPanel.vue
   *   data-test="field-values-panel-checkbox-{fieldName}-{value}"
   * @param {string} fieldName - Name of a field already expanded with expandTraceField
   * @param {string} [value] - Value to include; the first listed value when omitted
   * @param {number} [timeout] - CI-sized wait for the values stream to list the value
   * @returns {boolean} True if the value was ticked
   */
  async selectFieldValue(fieldName, value, timeout = 20000) {
    const prefix = `field-values-panel-checkbox-${fieldName}-`;
    const checkbox = value === undefined
      ? this.page.locator(`[data-test^="${prefix}"]`).first()
      : this.page.locator(`[data-test="${prefix}${value}"]`);

    try {
      await expect(checkbox).toBeVisible({ timeout });
      await checkbox.click();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Wait for search to complete with proper error handling
   * @param {number} timeout - Maximum time to wait in milliseconds
   * @returns {Object} Search result status
   */
  async waitForSearchCompletion(timeout = 10000) {
    const startTime = Date.now();

    while (Date.now() - startTime < timeout) {
      // Check for completion states
      const hasResults = await this.hasTraceResults();
      const hasNoResults = await this.page.locator(this.resultNotFoundText).isVisible({ timeout: 500 });
      const hasError = await this.page.locator(this.errorMessage).isVisible({ timeout: 500 });

      if (hasResults || hasNoResults || hasError) {
        const status = {
          completed: true,
          hasResults,
          noResults: hasNoResults,
          error: hasError,
          duration: Date.now() - startTime
        };

        if (hasError) {
          const errorText = await this.page.locator(this.errorMessage).textContent();
          status.errorMessage = errorText;
        }

        return status;
      }

      // Check if still loading
      const isLoading = await this.page.locator('[data-test*="loading"]').first().isVisible({ timeout: 500 });
      if (isLoading) {
      }

      await this.page.waitForTimeout(500);
    }

    return {
      completed: false,
      timeout: true,
      duration: timeout
    };
  }

  // ===== POM Compliance Helper Methods =====

  /**
   * Get query editor content from the Monaco model rather than DOM text.
   * Avoids reliance on `.view-lines` and survives virtual rendering.
   * @returns {Promise<string>} Content of the query editor
   */
  async getQueryEditorContent() {
    const editorId = 'traces-query-editor';
    return await this.page.evaluate(({ editorId }) => {
      const w = /** @type {any} */ (window);
      if (!w.monaco?.editor?.getEditors) return '';
      const editors = w.monaco.editor.getEditors();
      const target = editors.find(e => {
        const node = e.getDomNode?.();
        return node && node.closest(`#${editorId}`);
      }) || editors[0];
      return target?.getValue?.() ?? '';
    }, { editorId }).catch(() => '');
  }

  /**
   * Expect query editor contains specific text
   * @param {string} text - Text to check for
   */
  async expectQueryEditorContains(text) {
    // Monaco loads lazily and reads '' until window.monaco exists, so a single read races the editor.
    await expect.poll(() => this.getQueryEditorContent(), { timeout: 30000 }).toContain(text);
  }

  /**
   * Check if no results message is visible.
   * Polls briefly so this resolves to a stable terminal state — callers use
   * this in compound `hasResults || noResults` assertions after a search, so
   * a too-short timeout can return false while the search is still settling
   * (count badge visible but list not yet rendered).
   * @returns {Promise<boolean>}
   */
  async isNoResultsVisible() {
    // Race against any terminal-state signal so we don't sleep the whole timeout
    // when results have already rendered.
    await Promise.any([
      this.page.locator(this.resultNotFoundText).waitFor({ state: 'visible', timeout: 8000 }),
      this.page.locator(this.searchResultItem).first().waitFor({ state: 'visible', timeout: 8000 }),
      this.page.locator(this.errorMessage).waitFor({ state: 'visible', timeout: 8000 }),
    ]).catch(() => {});

    // Primary: explicit "no results" text element
    if (await this.page.locator(this.resultNotFoundText).isVisible({ timeout: 500 }).catch(() => false)) {
      return true;
    }

    // Secondary: traces may not render a "no results" text when 0 results are
    // returned — instead only the count badge updates (showing "0 traces").
    // Treat badge-visible + zero result rows as the "no results" terminal state.
    const badgeVisible = await this.page.locator(this.tracesCountBadge).isVisible({ timeout: 500 }).catch(() => false);
    if (badgeVisible) {
      const rowCount = await this.page.locator(this.searchResultItem).count();
      if (rowCount === 0) return true;
    }

    return false;
  }

  /**
   * Check if error message is visible
   * @returns {Promise<boolean>}
   */
  async isErrorMessageVisible() {
    return await this.page.locator(this.errorMessage).isVisible({ timeout: 1000 }).catch(() => false);
  }

  /**
   * Get error message text
   * @returns {Promise<string>}
   */
  async getErrorMessageText() {
    return await this.page.locator(this.errorMessage).textContent().catch(() => '');
  }

  /**
   * Check if a search result row contains the given text.
   * Scans only data-test scoped result/badge containers — never bare text nodes.
   * @param {string} text - Text to look for
   * @returns {Promise<boolean>}
   */
  async isTextVisibleInResults(text) {
    const containers = [
      this.searchResultList,
      this.tracesCountBadge,
      this.tracesErrorCountBadge,
    ];
    for (const sel of containers) {
      const node = this.page.locator(sel).first();
      if (!(await node.isVisible({ timeout: 1000 }).catch(() => false))) continue;
      const txt = (await node.textContent().catch(() => '')) || '';
      if (txt.includes(text)) return true;
    }
    return false;
  }

  /**
   * Check if any of the specified texts are visible
   * @param {string[]} texts - Array of texts to check
   * @returns {Promise<boolean>}
   */
  async isAnyTextVisible(texts) {
    for (const text of texts) {
      if (await this.isTextVisibleInResults(text)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Check if a row in the trace-details sidebar attribute table contains the
   * given name. Scopes search to data-test rows inside trace-details-sidebar.
   * @param {string} name - Attribute or value text
   * @returns {Promise<boolean>}
   */
  async isCellVisible(name) {
    const rows = this.page.locator(this.traceDetailsSidebarRow);
    const count = await rows.count();
    for (let i = 0; i < count; i++) {
      const txt = (await rows.nth(i).textContent().catch(() => '')) || '';
      if (txt.includes(name)) return true;
    }
    return false;
  }

  /**
   * Click on a sidebar attribute row whose text contains the given name.
   * @param {string} name - Attribute or value text
   */
  async clickCell(name) {
    const rows = this.page.locator(this.traceDetailsSidebarRow);
    const count = await rows.count();
    for (let i = 0; i < count; i++) {
      const row = rows.nth(i);
      const txt = (await row.textContent().catch(() => '')) || '';
      if (txt.includes(name)) {
        await row.click();
        return;
      }
    }
  }

  /**
   * Check if ERROR status is visible in trace details
   * @returns {Promise<boolean>}
   */
  async isErrorStatusVisible() {
    return await this.isCellVisible('ERROR');
  }

  /**
   * Check if HTTP status code 2 is visible inside a trace span row in the tree
   * @returns {Promise<boolean>}
   */
  async isStatusCode2Visible() {
    const httpStatus = this.page.locator('[data-test^="trace-tree-span-http-status-"]');
    const count = await httpStatus.count();
    for (let i = 0; i < count; i++) {
      const txt = (await httpStatus.nth(i).textContent().catch(() => '')) || '';
      if (txt.includes('2')) return true;
    }
    return false;
  }

  /**
   * Check if duration is shown in the sidebar attribute table
   * @returns {Promise<boolean>}
   */
  async isDurationCellVisible() {
    return await this.isCellVisible('duration');
  }

  /**
   * Click on span service name in trace tree
   */
  async clickSpanServiceName() {
    const spanServiceName = this.page.locator(this.traceTreeSpanServiceNamePrefix).first();
    if (await spanServiceName.isVisible({ timeout: 3000 }).catch(() => false)) {
      await spanServiceName.click();
      await this.page.waitForTimeout(1000);
      return true;
    }
    return false;
  }

  /**
   * Check if span service name is visible in trace tree
   * @returns {Promise<boolean>}
   */
  async isSpanServiceNameVisible() {
    return await this.page.locator(this.traceTreeSpanServiceNamePrefix).first().isVisible({ timeout: 3000 }).catch(() => false);
  }

  /**
   * Click on trace tree span service name (generic selector)
   */
  async clickTraceTreeSpanServiceName() {
    const serviceNameSpan = this.page.locator(this.traceTreeSpanServiceName).first();
    if (await serviceNameSpan.isVisible({ timeout: 3000 }).catch(() => false)) {
      await serviceNameSpan.click();
      await this.page.waitForTimeout(1000);
      return true;
    }
    return false;
  }

  /**
   * Check whether the result set contains any error traces — proxied by the
   * presence of the traces-error-count-badge data-test (only rendered when
   * errorCount > 0 in TracesSearchResult.vue).
   * @returns {Promise<boolean>} True if error traces found
   */
  async hasErrorTracesWithPattern() {
    return await this.page.locator(this.tracesErrorCountBadge).first().isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Click the first row that is flagged as an error by the rendered TenstackTable
   * trace-row. Falls back to the first result row if no explicit error icon row
   * exists.
   */
  async clickFirstErrorTrace() {
    // Source: TraceTree.vue renders error icons keyed by spanId, but the
    // result-row error detection lives on TenstackTable cells; rely on the
    // top-level table row marker for error trace styling.
    const errorRow = this.page
      .locator(`${this.searchResultList} [data-test^="o2-table-row-"]:not([data-test="o2-table-row-drag-handle"])`)
      .first();
    if (await errorRow.isVisible({ timeout: 5000 }).catch(() => false)) {
      await errorRow.click();
      // Wait for the trace-details panel to actually open instead of a blind 2s.
      // Under CI load the details tree can take longer to render, and the caller
      // immediately asserts on it — a fixed wait raced the render and flaked.
      await this.page.locator(this.traceDetailsTree)
        .waitFor({ state: 'visible', timeout: 15000 })
        .catch(() => {});
      return true;
    }
    return false;
  }

  /**
   * Check if an attribute is shown in the trace-details sidebar attribute table.
   * @param {string} attrName - Attribute name
   * @returns {Promise<boolean>}
   */
  async isAttributeCellVisible(attrName) {
    return await this.isCellVisible(attrName);
  }

  /**
   * Click on a sidebar attribute row by name
   * @param {string} attrName - Attribute name
   */
  async clickAttributeCell(attrName) {
    const rows = this.page.locator(this.traceDetailsSidebarRow);
    const count = await rows.count();
    for (let i = 0; i < count; i++) {
      const row = rows.nth(i);
      const txt = (await row.textContent().catch(() => '')) || '';
      if (txt.trim() === attrName || txt.includes(attrName)) {
        await row.click();
        await this.page.waitForTimeout(500);
        return true;
      }
    }
    return false;
  }

  /**
   * Check if search result item is visible
   * @returns {Promise<boolean>}
   */
  async isSearchResultItemVisible() {
    return await this.page.locator(this.searchResultItem).first().isVisible({ timeout: 10000 }).catch(() => false);
  }

  /**
   * Check if timeline toggle button is visible
   * @returns {Promise<boolean>}
   */
  async isTimelineToggleVisible() {
    return await this.page.locator(this.traceDetailsToggleTimelineButton).isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Check if timeline chart is visible
   * @returns {Promise<boolean>}
   */
  async isTimelineChartVisible() {
    return await this.page.locator(this.traceDetailsTimelineChart).isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Check if copy trace ID button is visible
   * @returns {Promise<boolean>}
   */
  async isCopyTraceIdButtonVisible() {
    return await this.page.locator(this.traceDetailsCopyTraceIdButton).isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Check if view logs button is visible
   * @returns {Promise<boolean>}
   */
  async isViewLogsButtonVisible() {
    return await this.page.locator(this.traceDetailsViewLogsButton).isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Check if view logs button is enabled (not disabled)
   * @returns {Promise<boolean>}
   */
  async isViewLogsButtonEnabled() {
    const button = this.page.locator(this.traceDetailsViewLogsButton);
    if (await button.isVisible({ timeout: 5000 }).catch(() => false)) {
      return !(await button.isDisabled());
    }
    return false;
  }

  /**
   * Check if log streams selector is visible (indicates non-enterprise mode)
   * @returns {Promise<boolean>}
   */
  async isLogStreamsSelectVisible() {
    return await this.page.locator(this.traceDetailsLogStreamsSelect).isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Select first available log stream in trace details
   * @returns {Promise<boolean>} True if selection was successful
   */
  async selectFirstLogStreamInTraceDetails() {
    const wrapper = this.page.locator(this.traceDetailsLogStreamsSelect);
    if (!(await wrapper.isVisible({ timeout: 5000 }).catch(() => false))) {
      return false;
    }

    // Get the trigger button inside the OSelect wrapper
    const trigger = wrapper.locator('button[type="button"]').first();
    await trigger.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});

    // Open the popover
    await trigger.click({ force: false });

    // Wait for popover to open
    const popover = this.page.locator('[data-test="trace-details-log-streams-select-popover"]');
    await popover.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});

    // Select the first available option
    const firstOption = this.page.locator('[data-test="trace-details-log-streams-select-option"]').first();
    if (await firstOption.isVisible({ timeout: 2000 }).catch(() => false)) {
      await firstOption.click({ force: false });
      await this.page.waitForTimeout(500);
      return true;
    }

    // Close popover if selection failed
    await this.page.keyboard.press('Escape').catch(() => {});
    return false;
  }

  /**
   * Check if search input in trace details is visible
   * @returns {Promise<boolean>}
   */
  async isTraceDetailsSearchInputVisible() {
    return await this.page.locator(this.traceDetailsSearchInput).isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Check if share link button in trace details is visible
   * @returns {Promise<boolean>}
   */
  async isShareLinkButtonVisible() {
    return await this.page.locator(this.traceDetailsShareLinkButton).isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Expect URL contains specific path
   * @param {RegExp|string} pattern - Pattern to match
   */
  async expectUrlContains(pattern) {
    await expect(this.page).toHaveURL(pattern);
  }

  /**
   * Check if the Service Graph entry is reachable from the Traces rail flyout.
   * @returns {Promise<boolean>}
   */
  async isServiceMapsToggleVisible() {
    await this.page.locator(this.tracesRailTile).hover().catch(() => {});
    return await this.page
      .locator(this.serviceMapsNavItem)
      .isVisible({ timeout: 5000 })
      .catch(() => false);
  }

  /**
   * Check if service graph chart is visible
   * @returns {Promise<boolean>}
   */
  async isServiceGraphChartVisible() {
    return await this.page.locator(this.serviceGraphChart).isVisible({ timeout: 10000 }).catch(() => false);
  }

  /**
   * Check if service graph refresh button is visible
   * @returns {Promise<boolean>}
   */
  async isServiceGraphRefreshButtonVisible() {
    return await this.page.locator(this.serviceGraphRefreshButton).isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Get SVG element count in service graph
   * @returns {Promise<number>}
   */
  async getServiceGraphSvgCount() {
    const graphElement = this.page.locator(this.serviceGraphChart);
    if (await graphElement.isVisible({ timeout: 5000 }).catch(() => false)) {
      return await graphElement.locator('svg').count();
    }
    return 0;
  }

  /**
   * Check if search bar is visible
   * @returns {Promise<boolean>}
   */
  async isSearchBarVisible() {
    return await this.page.locator(this.searchBar).isVisible({ timeout: 10000 }).catch(() => false);
  }

  /**
   * Expect search bar to be visible
   */
  async expectSearchBarVisible() {
    await expect(this.page.locator(this.searchBar)).toBeVisible({ timeout: 10000 });
  }

  /**
   * Check if index list is visible
   * @returns {Promise<boolean>}
   */
  async isIndexListVisible() {
    const fieldListElement = this.page.locator(this.indexList);
    return await fieldListElement.isVisible().catch(() => false);
  }

  /**
   * Get index list count
   * @returns {Promise<number>}
   */
  async getIndexListCount() {
    return await this.page.locator(this.indexList).count();
  }

  /**
   * Check if field list toggle button is visible
   * @returns {Promise<boolean>}
   */
  async isFieldListToggleButtonVisible() {
    return await this.page.locator(this.fieldListToggleButton).isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Expect field list toggle button to be visible
   */
  async expectFieldListToggleButtonVisible() {
    await expect(this.page.locator(this.fieldListToggleButton)).toBeVisible();
  }

  /**
   * Click share link button
   */
  /**
   * Click Share and return the short URL from the clipboard.
   *
   * Deliberately self-contained rather than reusing logsPage's version: that one
   * is depended on by 10 green share-link tests and is not worth destabilising.
   * The button is the same shared ShareButton component (it even carries the
   * logs data-test), so the toast wait and origin re-pointing below mirror it.
   *
   * Requires a deployment with `web_url` set — ShareButton is disabled outright
   * without it (components/common/ShareButton.vue).
   */
  async clickShareLinkAndGetUrl(buttonSelector = this.shareLinkButton) {
    const shareBtn = this.page.locator(buttonSelector);
    await expect(shareBtn, 'Share button must be enabled — needs web_url configured').toBeEnabled({ timeout: 10000 });
    await shareBtn.click();

    // Wait for the copy-success toast specifically: a preceding refresh can
    // leave an unrelated info toast on screen and trip strict mode.
    await this.page
      .locator('[data-test-variant="success"]')
      .first()
      .waitFor({ state: 'visible', timeout: 15000 });

    let sharedUrl = await this.page.evaluate(() => navigator.clipboard.readText());

    // Re-point the short URL at the host the tests authenticated against: a
    // deployed app builds share links from its PUBLIC base URL, and navigating
    // cross-origin drops the auth cookies. The /short/<id> id resolves the same
    // on any ingress, so swapping only the origin keeps the session valid.
    const baseUrl = process.env.ZO_BASE_URL;
    if (baseUrl && sharedUrl && !sharedUrl.includes('localhost')) {
      try {
        const shared = new URL(sharedUrl);
        const base = new URL(baseUrl);
        if (shared.origin !== base.origin) {
          shared.protocol = base.protocol;
          shared.host = base.host;
          sharedUrl = shared.toString();
        }
      } catch {
        // leave the URL as-is; the navigation below will surface any problem
      }
    }
    testLogger.info('Traces share URL captured', { url: sharedUrl });
    return sharedUrl;
  }

  async expectShareLinkDisabled(message) {
    await expect(
      this.page.locator(this.shareLinkButton),
      message,
    ).toBeDisabled();
  }

  async expectSpansFoundCount(count, timeout = 60000) {
    await expect(
      this.page.locator(this.tracesCountBadge).first(),
    ).toContainText(`${count} Spans Found`, { timeout });
  }

  async clickShareLinkButton() {
    await this.page.locator(this.shareLinkButton).click();
    await this.page.waitForTimeout(1000);
  }

  /**
   * Check if stream select is visible
   * @returns {Promise<boolean>}
   */
  async isStreamSelectVisible() {
    return await this.page.locator(this.streamSelect).isVisible({ timeout: 10000 }).catch(() => false);  
  }

  /**
   * Check if no stream selected text is visible
   * @returns {Promise<boolean>}
   */
  async isNoStreamSelectedVisible() {
    return await this.page.locator(this.noStreamSelectedText).isVisible({ timeout: 1000 }).catch(() => false);
  }

  /**
   * Get no stream selected count
   * @returns {Promise<number>}
   */
  async getNoStreamSelectedCount() {
    return await this.page.locator(this.noStreamSelectedText).count();
  }

  /**
   * Get stream select count
   * @returns {Promise<number>}
   */
  async getStreamSelectCount() {
    return await this.page.locator(this.streamSelect).count();
  }

  /**
   * Expect no stream selected to be visible
   */
  async expectNoStreamSelectedVisible() {
    await expect(this.page.locator(this.noStreamSelectedText)).toBeVisible();
  }

  /**
   * Expect stream select to be visible
   */
  async expectStreamSelectVisible() {
    await expect(this.page.locator(this.streamSelect)).toBeVisible();
  }

  /**
   * Get the currently selected stream name from the stream selector.
   * The OSelect parent has the selected value reflected in its `aria-label`
   * once the stream is chosen.
   *
   * Update: OSelect's PopoverTrigger now also forwards the committed
   * selection via `data-test-selected-value` (raw value) and
   * `data-test-selected-label` (display label). The data-test attributes are
   * the preferred read source (zero-tolerance policy — no reads via
   * `aria-label`); the aria-label note above is kept as historical context
   * for why this method originally needed an attribute fallback at all.
   * `inputValue()` remains the fallback for non-OSelect inputs (e.g.
   * fallback OInput wrappers used in some legacy stream pickers).
   * @returns {Promise<string|null>} - The selected stream name or null if not found
   */
  async getSelectedStreamName() {
    const streamSelector = this.page.locator(this.streamSelect);
    if (!(await streamSelector.isVisible({ timeout: 3000 }).catch(() => false))) {
      return null;
    }
    // OSelect path: read the PopoverTrigger's data-test-selected-value attr
    // (the trigger lives inside the wrapper; the wrapper has the data-test
    // and the trigger is its single PopoverTrigger child).
    const trigger = streamSelector.locator(
      '[data-test-selected-value], [data-test-selected-label]',
    );
    if (await trigger.count()) {
      const value = await trigger
        .first()
        .getAttribute('data-test-selected-value')
        .catch(() => null);
      if (value) return value.trim();
      const label = await trigger
        .first()
        .getAttribute('data-test-selected-label')
        .catch(() => null);
      if (label) return label.trim();
    }
    // Fallback for OInput-style selectors (no OSelect): read the input value.
    const inputValue = await streamSelector.inputValue().catch(() => null);
    return inputValue?.trim() || null;
  }

  /**
   * Navigate to logs page
   */
  async navigateToLogs() {
    const logsMenuItem = this.page.locator('[data-test="menu-link-\\/logs-item"]');
    await logsMenuItem.click();
    await this.page.waitForURL('**/logs**', { timeout: 10000 }).catch(() => {});
    await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  }

  /**
   * Open a tab in the trace details view ('waterfall', 'flame-graph', 'map',
   * 'dag', 'thread').
   *
   * Tests must not assume which tab is active on open: the view defaults to the
   * flame graph, the last active tab is persisted per-browser, and LLM-only tabs
   * (dag/thread) are hidden for traces without LLM spans. Anything reading the
   * span tree has to select 'waterfall' explicitly first.
   * @param {string} tabValue
   * @returns {Promise<boolean>} whether the tab existed and was selected
   */
  async openTraceDetailsTab(tabValue) {
    const tab = this.page.locator(`[data-test="trace-details-${tabValue}-tab"]`);
    const appeared = await tab
      .waitFor({ state: 'visible', timeout: 10000 })
      .then(() => true)
      .catch(() => false);
    if (!appeared) return false;
    await tab.click();
    await this.page.waitForTimeout(1000);
    return true;
  }

  // The detail opens on the flame graph and the last tab persists per-browser (#13347), so select explicitly.
  /** Open the first search result's trace details on the waterfall tab. */
  async openFirstTraceWaterfall() {
    const firstResult = this.getTraceResultItems().first();
    await firstResult.waitFor({ state: 'visible', timeout: 30000 });
    await firstResult.click();
    await this.openTraceDetailsTab('waterfall');
    await this.page.locator(this.traceDetailsTree).waitFor({ state: 'visible', timeout: 20000 });
  }

  /**
   * How many spans in the open trace tree carry the given span-kind badge.
   * @param {string} kind - e.g. 'server', 'client'
   */
  async countSpanKindBadges(kind) {
    return await this.page
      .locator(`[data-test="trace-tree-span-kind-badge-${kind}"]`)
      .count();
  }

  /**
   * Check if trace details tree is visible
   * @returns {Promise<boolean>}
   */
  async isTraceDetailsTreeVisible() {
    return await this.page.locator(this.traceDetailsTree).isVisible({ timeout: 10000 }).catch(() => false);
  }

  /**
   * Check if any trace detail element is visible.
   * Detects via the TraceDetails.vue data-tests and the TraceTree.vue span
   * container data-tests.
   * @returns {Promise<boolean>}
   */
  async isAnyTraceDetailVisible() {
    const detailSelectors = [
      this.traceDetailsTree,
      this.traceDetailsSidebar,
      this.spanBlock,
      this.spanBlockContainer,
      '[data-test="trace-details-header"]',
      '[data-test^="trace-tree-span-container-"]',
      '[data-test^="trace-tree-span-service-name-"]',
      '[data-test="trace-details-tree-container"]',
    ];

    for (const selector of detailSelectors) {
      try {
        if (await this.page.locator(selector).first().isVisible({ timeout: 2000 })) {
          return true;
        }
      } catch {
        continue;
      }
    }

    // Also check if URL has changed to include trace_id
    const currentUrl = this.page.url();
    if (currentUrl.includes('trace_id') || currentUrl.includes('span_id')) {
      return true;
    }
    return false;
  }

  /**
   * Check if trace was successfully clicked and UI responded
   * This is a more lenient check that verifies the click worked
   * @returns {Promise<boolean>}
   */
  async isTraceClickSuccessful() {
    // After clicking, check if we're still on a valid traces page
    const url = this.page.url();
    const isOnTracesPage = url.includes('/traces');
    const searchBarVisible = await this.isSearchBarVisible();

    // If we're on traces page and search bar is visible, click was handled by the UI
    return isOnTracesPage && searchBarVisible;
  }

  /**
   * Get the traces error state text (if visible).
   * @returns {Promise<string>}
   */
  async getVisibleErrorMessage() {
    const el = this.page.locator(this.errorMessage).first();
    if (await el.isVisible({ timeout: 1000 }).catch(() => false)) {
      return (await el.textContent().catch(() => '')) || '';
    }
    return '';
  }

  /**
   * Click 1 minute time range button
   */
  async clickTimeRange1m() {
    await this.page.locator(this.dateTimeButton).click();
    try {
      await this.page.locator(this.dateTimeRelative1mButton).click({ timeout: 5000 });
    } catch {
      // Fallback to custom range if 1m not available
      await this.page.locator(this.dateTimeRelativeCustomButton).click();
    }
  }

  /**
   * Click 15 minute time range button directly
   */
  async clickTimeRange15mDirect() {
    await this.page.locator(this.dateTimeButton).click();
    await this.page.locator(this.dateTimeRelative15mButton).click();
  }

  /**
   * Get current page URL
   * @returns {string}
   */
  getPageUrl() {
    return this.page.url();
  }

  /**
   * Reload the page
   */
  async reloadPage() {
    await this.page.reload();
    await this.page.waitForLoadState('domcontentloaded', { timeout: 10000 }).catch(() => {});
    await this.page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    // After SPA hydrates, wait for any traces page anchor (search bar, error,
    // or the stream selector) to mount. The traces SPA can land on the
    // `/traces` route even if the layout has not fully mounted yet.
    await Promise.any([
      this.page.locator(this.searchBar).waitFor({ state: 'visible', timeout: 20000 }),
      this.page.locator(this.streamSelect).waitFor({ state: 'visible', timeout: 20000 }),
      this.page.locator('[data-test="traces-search-mode-spans-btn"]').waitFor({ state: 'visible', timeout: 20000 }),
    ]).catch(() => {});
    // Give Vue a tick to render the rest of the layout.
    await this.page.waitForTimeout(500);
  }

  /**
   * Click a search-toolbar control by its data-test slug.
   * The traces SearchBar.vue exposes stable data-tests for every button:
   *   refresh, reset-filters, sql-mode-toggle, error-only-toggle,
   *   metrics-toggle, share-link, etc.
   * @param {string} dataTest - Data-test attribute value
   * @returns {Promise<boolean>}
   */
  async clickButtonWithText(dataTest) {
    const button = this.page.locator(`[data-test="${dataTest}"]`).first();
    if (await button.isVisible({ timeout: 2000 }).catch(() => false)) {
      await button.click();
      await this.page.waitForTimeout(1000);
      return true;
    }
    return false;
  }

  // ===== Error Trace POM Methods =====

  /**
   * Check if any error trace is visible in results
   * @returns {Promise<boolean>}
   */
  async isErrorTraceVisible() {
    return await this.getErrorTraces().first().isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Get count of error traces in results
   * @returns {Promise<number>}
   */
  async getErrorTraceCount() {
    return await this.getErrorTraces().count();
  }

  /**
   * Get text content of first error trace
   * @returns {Promise<string|null>}
   */
  async getFirstErrorTraceText() {
    const errorTrace = this.getErrorTraces().first();
    if (await errorTrace.isVisible({ timeout: 5000 }).catch(() => false)) {
      return await errorTrace.textContent();
    }
    return null;
  }

  /**
   * Get text content of error trace at specific index
   * @param {number} index - Zero-based index
   * @returns {Promise<string|null>}
   */
  async getErrorTraceTextAt(index) {
    const errorTrace = this.getErrorTraces().nth(index);
    if (await errorTrace.isVisible({ timeout: 5000 }).catch(() => false)) {
      return await errorTrace.textContent();
    }
    return null;
  }

  /**
   * Click on error trace and verify trace details opened
   * @returns {Promise<boolean>} True if trace details opened successfully
   */
  async clickErrorTraceAndVerify() {
    const errorTrace = this.getErrorTraces().first();
    if (await errorTrace.isVisible({ timeout: 5000 }).catch(() => false)) {
      await errorTrace.click();
      await this.page.waitForTimeout(2000);
      return await this.isTraceDetailsTreeVisible() || await this.isAnyTraceDetailVisible();
    }
    return false;
  }

  // ===== ANALYZE DIMENSIONS POM METHODS =====
  // Selectors verified against actual Vue source code

  // --- Drill down tab (Traces SearchBar.vue view toggle) ---

  /**
   * Check if the Drill down tab is visible.
   * It shows whenever the org has a trace stream; it is enabled once a search is applied.
   * @returns {Promise<boolean>}
   */
  async isInsightsButtonVisible() {
    return await this.page.locator(this.insightsButton).isVisible({ timeout: 5000 }).catch(() => false);
  }

  async openComparison() {
    await this.page.locator(this.insightsButton).click();
    return await this.waitForComparisonState();
  }

  // Returns the selector of the terminal state reached, loaded or empty, so callers branch on it.
  async waitForComparisonState(expected = null) {
    const states = [this.comparisonPage, this.comparisonError, this.comparisonSideEmpty, this.comparisonNoFields];
    // The rows container also shows mid-run: Cancel marks a running analysis, card loaders a run about to start.
    const busy = [this.cancelSearchButton, this.comparisonCardLoading].join(', ');
    let settled = '';
    const readSettled = async () => {
      settled = await this.page.evaluate(([busySelector, selectors]) => {
        if (document.querySelector(busySelector)) return '';
        const isShown = (el) => el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().height > 0;
        return selectors.find((selector) => [...document.querySelectorAll(selector)].some(isShown)) ?? '';
      }, [busy, states]);
      return settled;
    };
    const poll = expect.poll(readSettled, { timeout: 120000, message: 'Drill down must finish its analysis' });
    await (expected ? poll.toBe(expected) : poll.not.toBe(''));
    return settled;
  }

  /** Leave the Drill down tab for the Spans view and wait for it to hide. */
  async closeComparison() {
    await this.page.locator(this.spansToggle).click();
    await this.page.locator(this.drillDownPage).waitFor({ state: 'hidden', timeout: 15000 });
  }

  /** @returns {Promise<{ name: string, kind: string }[]>} the field panels in render order, most different first */
  async getComparisonCards() {
    // Panels draw just after the grid appears, so read them once the first one is there.
    await this.page.locator(this.comparisonFieldCards).first().waitFor({ state: 'visible', timeout: 60000 }).catch(() => {});
    return await this.page.locator(this.comparisonFieldCards).evaluateAll((cards) =>
      cards.map((c) => ({ name: c.getAttribute('data-field') || '', kind: c.getAttribute('data-kind') || '' })),
    );
  }

  /** Include the first value listed in a field panel's menu. */
  async includeFirstComparisonValue(field) {
    await this.page.locator(this.drillDownCardFor(field)).locator(this.drillDownCardMenu).click();
    await this.page.locator(this.drillDownValueEntry).first().click();
    await this.page.locator(this.drillDownInclude).click();
  }

  /** Pick the baseline: "rest" of the range or the window "before" the selection. */
  async pickDrillDownBaseline(mode) {
    await this.page.locator(this.drillDownPresetButton).click();
    await this.page.locator(this.drillDownBaselineOption(mode)).click();
  }

  // --- Error Only Toggle (SearchResult.vue — error-count badge) ---

  /**
   * Check if Error Only toggle is visible
   * @returns {Promise<boolean>}
   */
  async isErrorOnlyToggleVisible() {
    return await this.page.locator(this.errorOnlyToggle).isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Deterministically wait for the error-count badge (which doubles as the
   * error-only toggle) to appear. The badge renders only when the current search
   * returns at least one error span (SearchResult.vue: v-if errorCount>0), so
   * freshly-ingested error traces may not show on the first search due to backend
   * indexing latency. Re-run the search until the badge appears. Used by tests
   * that ingest guaranteed error traces in beforeAll — this converts a
   * data/timing dependency into a bounded wait for backend processing.
   * @param {number} [maxAttempts=8]
   * @returns {Promise<boolean>} true once the badge is visible
   */
  async waitForErrorBadgeAfterSearch(maxAttempts = 8) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await this.setupTraceSearch();
      await this.waitForTraceSearchResults();
      if (await this.isErrorOnlyToggleVisible()) {
        return true;
      }
      // Give the backend a moment to index the just-ingested error traces
      // before re-running the search.
      await this.page.waitForTimeout(3000);
    }
    return false;
  }

  /**
   * Toggle Error Only filter
   */
  async toggleErrorOnlyFilter() {
    await this.page.locator(this.errorOnlyToggle).click();
    await this.page.waitForTimeout(1000);
  }

  /**
   * Whether the error-only filter is currently active. The badge (SearchResult.vue)
   * swaps its fill class when showErrorOnly is true, so this reads that class as the
   * state guard for the toggle.
   * @returns {Promise<boolean>}
   */
  async isErrorOnlyFilterActive() {
    const badge = this.page.locator(this.errorOnlyToggle);
    const shown = await badge
      .waitFor({ state: 'visible', timeout: 3000 })
      .then(() => true)
      .catch(() => false);
    if (!shown) return false;
    const cls = (await badge.getAttribute('class').catch(() => '')) || '';
    return cls.includes('bg-badge-error-solid-bg');
  }

  // --- Metrics Dashboard ---

  /**
   * Check if Traces Metrics Dashboard is visible
   * @returns {Promise<boolean>}
   */
  async isTracesMetricsDashboardVisible() {
    return await this.page.locator(this.tracesMetricsDashboard).isVisible({ timeout: 10000 }).catch(() => false);
  }

  // --- RED Metrics Charts (TracesMetricsDashboard.vue + PanelContainer.vue) ---

  /**
   * Locator for a RED metrics panel by its title.
   * @param {string} title - Panel title: 'Rate', 'Errors' or 'Duration'
   */
  metricsPanelLocator(title) {
    if (title === 'Duration') {
      return this.page.locator(`${this.tracesMetricsDashboard} ${this.latencyHeatmap}`);
    }
    return this.page.locator(
      `${this.tracesMetricsDashboard} [data-test-panel-title="${title}"]`
    );
  }

  /**
   * Wait for every RED metrics panel to finish rendering its ECharts canvas.
   * @returns {Promise<string[]>} Titles of the panels that rendered a canvas
   */
  async waitForMetricsPanels(timeout = 30000) {
    await this.page
      .locator(this.tracesMetricsDashboard)
      .waitFor({ state: 'visible', timeout })
      .catch(() => {});

    const rendered = [];
    for (const title of TRACES_METRICS_PANELS) {
      const canvas = this.metricsPanelLocator(title).locator('canvas').first();
      const ok = await canvas.waitFor({ state: 'visible', timeout }).then(() => true).catch(() => false);
      if (ok) rendered.push(title);
    }
    return rendered;
  }

  /**
   * Assert the no-stream prompt is absent, i.e. a stream was auto-selected.
   * @param {string} message - Assertion message
   */
  async expectNoStreamCardHidden(message) {
    await expect(this.page.locator(this.tracesNoStreamCard), message)
      .toBeHidden({ timeout: 15000 });
  }

  /**
   * Bounding box of a metrics panel's ECharts canvas.
   * @param {string} title - Panel title
   */
  async getMetricsPanelCanvasBox(title) {
    const canvas = this.metricsPanelLocator(title).locator('canvas').first();
    if (!(await canvas.isVisible({ timeout: 10000 }).catch(() => false))) return null;
    return await canvas.boundingBox();
  }

  /**
   * Drag-select a band on a panel's chart, which ECharts treats as a zoom because
   * ChartRenderer arms `dataZoomSelect` on every render.
   * @param {string} title - Panel title
   * @param {{ startRatio?: number, endRatio?: number, yStartRatio?: number, yEndRatio?: number }} [range]
   * @returns {Promise<boolean>} true when the drag was performed
   */
  async zoomOnMetricsPanel(title, range = {}) {
    const {
      startRatio = CHART_ZOOM_START_RATIO,
      endRatio = CHART_ZOOM_END_RATIO,
      yStartRatio = 0.5,
      yEndRatio = 0.5,
    } = range;
    const box = await this.getMetricsPanelCanvasBox(title);
    if (!box) return false;

    // Coordinates only after this point — ECharts re-renders detach the canvas element.
    const startX = box.x + box.width * startRatio;
    const endX = box.x + box.width * endRatio;
    const startY = box.y + box.height * yStartRatio;
    const endY = box.y + box.height * yEndRatio;

    await this.page.mouse.move(startX, startY);
    await this.page.mouse.down();
    for (let i = 1; i <= CHART_DRAG_STEPS; i++) {
      const p = i / CHART_DRAG_STEPS;
      await this.page.mouse.move(startX + (endX - startX) * p, startY + (endY - startY) * p);
      await this.page.waitForTimeout(20);
    }
    await this.page.mouse.up();
    await this.page.waitForTimeout(1500);
    return true;
  }

  /**
   * Draw a box on the Duration heatmap and wait for its popover; the box alone writes nothing.
   * @param {{ startRatio?: number, endRatio?: number, yStartRatio?: number, yEndRatio?: number }} [range]
   * @returns {Promise<boolean>} true when the box was drawn and its popover opened
   */
  async boxDurationBand(range = { startRatio: 0.25, endRatio: 0.8, yStartRatio: 0.15, yEndRatio: 0.85 }) {
    if (!(await this.zoomOnMetricsPanel('Duration', range))) return false;
    return await this.page
      .locator(this.heatmapSelectionCount)
      .waitFor({ state: 'visible', timeout: 15000 })
      .then(() => true)
      .catch(() => false);
  }

  /** Click "Filter to selection" in the open heatmap popover and wait for the popover to close. */
  async filterToHeatmapSelection() {
    await this.page.locator(this.heatmapSelectionFilter).click();
    await this.page.locator(this.heatmapSelectionCount).waitFor({ state: 'hidden', timeout: 15000 });
    await this.page.waitForTimeout(1000);
  }

  /** Click "Drill down" in the open heatmap popover; returns the comparison's terminal state. */
  async drillDownHeatmapSelection() {
    await this.page.locator(this.heatmapSelectionDrillDown).click();
    return await this.waitForComparisonState();
  }

  /**
   * Box a real duration band on the Duration heatmap and apply it with "Filter to selection",
   * which writes the band into the editor.
   * @returns {Promise<boolean>} true when the box was drawn and applied
   */
  async zoomDurationBand() {
    if (!(await this.boxDurationBand())) return false;
    await this.filterToHeatmapSelection();
    return true;
  }

  /**
   * Click a chart without dragging, which must not register as a zoom selection.
   * @param {string} title - Panel title
   * @returns {Promise<boolean>} true when the click landed
   */
  async clickMetricsPanelWithoutDrag(title) {
    const box = await this.getMetricsPanelCanvasBox(title);
    if (!box) return false;
    await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await this.page.mouse.down();
    await this.page.mouse.up();
    await this.page.waitForTimeout(1500);
    return true;
  }

  /**
   * Composite every ECharts layer of a panel into one offscreen canvas and keep the
   * pixels under `slot`; canvas pixels exclude the DOM tooltip that floats over the chart.
   * @param {string} title - Panel title
   * @param {string} slot - Key to store the snapshot under
   * @returns {Promise<boolean>} true when a snapshot was taken
   */
  async snapshotMetricsPanelPixels(title, slot) {
    return await this.page.evaluate(
      ({ title, slot }) => {
        const panel = document.querySelector(
          `[data-test="traces-metrics-dashboard"] [data-test-panel-title="${title}"]`
        );
        const canvases = panel ? [...panel.querySelectorAll('canvas')] : [];
        if (!canvases.length) return false;
        const w = canvases[0].width;
        const h = canvases[0].height;
        const off = document.createElement('canvas');
        off.width = w;
        off.height = h;
        const ctx = off.getContext('2d');
        for (const c of canvases) ctx.drawImage(c, 0, 0, w, h);
        const win = window;
        win.__o2ChartSnaps = win.__o2ChartSnaps || {};
        win.__o2ChartSnaps[slot] = ctx.getImageData(0, 0, w, h);
        return true;
      },
      { title, slot }
    );
  }

  /**
   * Compare the two stored snapshots inside the zoom selection rectangle, which is
   * located from the flat fill the drag paints rather than from drag coordinates.
   * @returns {Promise<{ rect: object, beforeInk: number, duringInk: number, inkRatio: number } | null>}
   */
  async measureChartInkUnderSelection() {
    return await this.page.evaluate(() => {
      const snaps = window.__o2ChartSnaps || {};
      const before = snaps.before;
      const during = snaps.during;
      if (!before || !during) return null;

      const { width: w, height: h } = during;
      const key = (d, i) => `${d[i]},${d[i + 1]},${d[i + 2]},${d[i + 3]}`;
      const tally = (img) => {
        const counts = new Map();
        for (let i = 0; i < img.data.length; i += 4) {
          const k = key(img.data, i);
          counts.set(k, (counts.get(k) || 0) + 1);
        }
        return counts;
      };

      const beforeCounts = tally(before);
      const duringCounts = tally(during);
      let beforeBg = '';
      let beforeBgN = 0;
      for (const [k, n] of beforeCounts) if (n > beforeBgN) [beforeBg, beforeBgN] = [k, n];

      // The fill is whatever the drag added: most common colour that barely existed before.
      let fill = '';
      let fillN = 0;
      for (const [k, n] of duringCounts) {
        if (n > fillN && n > (beforeCounts.get(k) || 0) * 2) [fill, fillN] = [k, n];
      }
      if (!fill || fillN < 200) return null;

      let x0 = w;
      let x1 = -1;
      let y0 = h;
      let y1 = -1;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (key(during.data, (y * w + x) * 4) !== fill) continue;
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
      // Inset past the selection border, which is drawn in its own colour.
      x0 += 3;
      x1 -= 3;
      y0 += 3;
      y1 -= 3;
      if (x1 - x0 < 10 || y1 - y0 < 10) return null;

      let beforeInk = 0;
      let duringInk = 0;
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const i = (y * w + x) * 4;
          if (key(before.data, i) !== beforeBg) beforeInk++;
          const d = key(during.data, i);
          if (d !== fill && d !== beforeBg) duringInk++;
        }
      }
      return {
        rect: { x0, y0, x1, y1 },
        beforeInk,
        duringInk,
        inkRatio: beforeInk ? duringInk / beforeInk : 1,
      };
    });
  }

  /**
   * Hold a zoom drag open on a panel, snapshotting its canvas before and during, then release.
   * @param {string} title - Panel title
   * @returns {Promise<boolean>} true when both snapshots were taken
   */
  async zoomWithCanvasSnapshots(title) {
    const box = await this.getMetricsPanelCanvasBox(title);
    if (!box) return false;

    const startX = box.x + box.width * CHART_ZOOM_START_RATIO;
    const endX = box.x + box.width * CHART_ZOOM_END_RATIO;
    const y = box.y + box.height / 2;

    // Hover first so the axis pointer is already painted into the baseline snapshot.
    await this.page.mouse.move(startX, y);
    await this.page.waitForTimeout(600);
    const before = await this.snapshotMetricsPanelPixels(title, 'before');

    await this.page.mouse.down();
    for (let i = 1; i <= CHART_DRAG_STEPS; i++) {
      await this.page.mouse.move(startX + (endX - startX) * (i / CHART_DRAG_STEPS), y);
      await this.page.waitForTimeout(20);
    }
    await this.page.waitForTimeout(400);
    const during = await this.snapshotMetricsPanelPixels(title, 'during');

    await this.page.mouse.up();
    await this.page.waitForTimeout(1000);
    return before && during;
  }

  /**
   * Clear the traces query editor with real keystrokes, retrying until Monaco is empty.
   * @returns {Promise<boolean>} true once the editor holds no text
   */
  async clearTraceQueryByKeyboard() {
    const monaco = new MonacoEditorHelper(this.page);
    for (let attempt = 0; attempt < QUERY_CLEAR_ATTEMPTS; attempt++) {
      // Focus, not a forced click: Firefox renders Monaco's textarea 0px wide, so a click on it lands outside the viewport.
      await monaco.focus(this.page.locator(this.queryEditor));
      await this.page.waitForTimeout(250);
      await this.page.keyboard.press('ControlOrMeta+A');
      await this.page.waitForTimeout(200);
      await this.page.keyboard.press('Delete');
      await this.page.waitForTimeout(400);
      if ((await this.getQueryEditorContent()).trim() === '') return true;
    }
    return false;
  }

  /**
   * Type a query with real keystrokes. Monaco's setValue() never reaches the app's
   * search state, so a programmatically set query is dropped from the request.
   * @param {string} query - Query text to type
   * @returns {Promise<boolean>} true when the editor holds exactly this query
   */
  async typeTraceQuery(query) {
    if (!(await this.clearTraceQueryByKeyboard())) return false;
    if (query) {
      // Focus, not a forced click: Firefox renders Monaco's textarea 0px wide, so a click on it lands outside the viewport.
      await new MonacoEditorHelper(this.page).focus(this.page.locator(this.queryEditor));
      await this.page.keyboard.type(query, { delay: 25 });
      await this.page.waitForTimeout(600);
    }
    return (await this.getQueryEditorContent()).trim() === query.trim();
  }

  /**
   * Whether the traces search error banner is on screen.
   * @returns {Promise<boolean>}
   */
  async isSearchErrorVisible(timeout = 10000) {
    return await this.page
      .locator(this.errorMessage)
      .isVisible({ timeout })
      .catch(() => false);
  }

  /**
   * Error text surfaced by any RED metrics panel, or '' when every panel is clean.
   * @returns {Promise<string>}
   */
  async getMetricsPanelErrorText() {
    const errors = this.page.locator(
      `${this.tracesMetricsDashboard} [data-test="panel-schema-renderer-error-message"]`
    );
    if (!(await errors.first().isVisible({ timeout: 2000 }).catch(() => false))) return '';
    return (await errors.first().textContent().catch(() => '')) || '';
  }

  /**
   * Whether any RED metrics panel reports no data for the current query.
   * @returns {Promise<boolean>}
   */
  async hasMetricsPanelNoData() {
    return await this.page
      .locator(`${this.tracesMetricsDashboard} [data-test="no-data"]`)
      .first()
      .isVisible({ timeout: 10000 })
      .catch(() => false);
  }

  // --- Auto Run (live mode) ---

  /** Switch Auto Run on or off; resolves false when auto_query_enabled is off, so live mode cannot be turned on. */
  async setLiveMode(on) {
    const enabled = await this.page.evaluate(async () => {
      try {
        const org = new URLSearchParams(location.search).get('org_identifier') || 'default';
        const res = await fetch(`/api/${org}/config`, { credentials: 'include' });
        return res.ok && (await res.json())?.auto_query_enabled === true;
      } catch {
        return false;
      }
    });
    if (!enabled) return !on;
    await this.page.locator(this.refreshButton).locator('xpath=following::button[1]').click();
    const item = this.page.locator(this.liveModeToggleItem);
    await expect(item).toBeVisible({ timeout: 5000 });
    const wanted = on ? 'Turn on' : 'Turn off';
    if (((await item.textContent()) || '').includes(wanted)) await item.click();
    else await this.page.keyboard.press('Escape');
    await item.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    return true;
  }

  // --- Percentile Refresh (Latency tab only) ---

  // --- Composite Helper Methods ---

  /**
   * Wait for trace search results to load after running search.
   */
  // Charts re-render after a search, and a drag landing mid-render is dropped; wait until no search has gone out for a while.
  async waitForQuietSearches(list) {
    await this.page.waitForLoadState('networkidle');
    let seen = -1;
    await expect
      .poll(() => {
        const quiet = list.length === seen;
        seen = list.length;
        return quiet;
      }, { intervals: [1000], timeout: 30000 })
      .toBe(true);
  }

  async waitForTraceSearchResults() {
    try {
      await this.page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
      const resultSelectors = [
        this.page.locator(this.searchResultItem).first(),
        this.page.locator(this.resultNotFoundText),
        this.page.locator(this.errorMessage)
      ];
      await Promise.race(
        resultSelectors.map(s => s.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {}))
      );
    } catch {
      // timed out
    }
  }

  /**
   * Ensure metrics dashboard is visible, toggle if needed
   * @returns {Promise<boolean>}
   */
  async ensureMetricsDashboardVisible() {
    let visible = await this.isTracesMetricsDashboardVisible();
    if (!visible) {
      await this.toggleMetricsDashboard();
      await this.page.waitForTimeout(1000);
      visible = await this.isTracesMetricsDashboardVisible();
    }
    return visible;
  }

  // ============================================
  // TRACES SEARCH TEST METHODS (Bug fixes)
  // ============================================

  /**
   * Get run query button
   * @returns {Locator}
   */
  getRunQueryButton() {
    return this.page.locator('[data-test="logs-search-bar-refresh-btn"]');
  }

  /**
   * Get column headers from trace results table.
   * Source: web/src/components/TenstackTable.vue — each header has
   *   data-test=`o2-table-th-${header.id}`
   * @returns {Locator}
   */
  getTraceResultColumnHeaders() {
    return this.page.locator('[data-test^="o2-table-th-"]');
  }

  /**
   * Get duration column header — id is the column key in TenstackTable.
   * @returns {Locator}
   */
  getDurationHeader() {
    return this.page.locator('[data-test="o2-table-th-duration"]');
  }

  /**
   * Get timestamp column header. The traces table uses
   * `store.state.zoConfig.timestamp_column` (usually `_timestamp`) as the
   * column id, but accept either `start_time` or `_timestamp`.
   * @returns {Locator}
   */
  getTimestampHeader() {
    return this.page.locator(
      '[data-test="o2-table-th-_timestamp"], [data-test="o2-table-th-start_time"]'
    );
  }

  /**
   * Get sort indicator element rendered inside the active sort column header.
   * TenstackTable now exposes per-column sort icons via
   * `data-test="o2-table-sort-icon-${columnId}"` with state attributes
   * `data-test-sort-state="active|inactive"` and `data-test-sort-direction`.
   * Targeting any cell in active state is sufficient for the "is sorted" check.
   * @returns {Locator}
   */
  getSortIndicator() {
    return this.page.locator('[data-test-sort-state="active"]');
  }

  /**
   * Get stream selector dropdown
   * @returns {Locator}
   */
  getStreamSelector() {
    return this.page.locator('[data-test="log-search-index-list-select-stream"]');
  }

  /**
   * Get selected/active stream indicator
   * For traces, checks if stream dropdown has a selected value
   * Uses stable selectors that don't rely on framework-internal CSS classes
   * @returns {Locator}
   */
  getSelectedStreamToggle() {
    // Look for selected stream toggles or chips (indicated by 'truthy' class or stream-chip data-test)
    // Also check for stream selector with non-empty aria-label as fallback
    return this.page.locator('[data-test*="stream-toggle-"][class*="truthy"], [data-test*="stream-chip"], [data-test="log-search-index-list-select-stream"][aria-label]:not([aria-label=""])');
  }

  // ===== Regression Test Helper Methods =====

  /**
   * Get PromQL tab/mode element on the current page.
   * Targets the QueryTypeSelector button (used in metrics page and PanelEditor):
   *   data-test="dashboard-promql-query-type"
   * @returns {import('@playwright/test').Locator}
   */
  getPromQLTab() {
    return this.page.locator('[data-test="dashboard-promql-query-type"]').first();
  }

  /**
   * Check if PromQL tab is visible
   * @returns {Promise<boolean>}
   */
  async isPromQLTabVisible() {
    return await this.getPromQLTab().isVisible({ timeout: 5000 }).catch(() => false);
  }

  /**
   * Get logs-specific query mode toggles (Quick/SQL mode)
   * @returns {{ quickMode: import('@playwright/test').Locator, sqlMode: import('@playwright/test').Locator }}
   */
  getLogsQueryModeToggles() {
    return {
      quickMode: this.page.locator('[data-test="logs-search-bar-quick-mode-toggle-btn"]'),
      sqlMode: this.page.locator('[data-test="logs-search-bar-sql-mode-toggle-btn"]'),
    };
  }

  /**
   * Check if any logs query mode toggle is visible.
   * These toggles live inside the utilities dropdown menu, so we open the menu first.
   * Also checks for the always-visible OToggleGroup items (logs-logs-toggle, etc.)
   * as a fallback indicator that logs-specific UI is active.
   * @returns {Promise<{quickMode: boolean, sqlMode: boolean}>}
   */
  async isAnyLogsQueryToggleVisible() {
    // First check the always-visible OToggleGroup items (not in any dropdown)
    const logsToggle = this.page.locator('[data-test="logs-logs-toggle"]');
    const logsToggleVisible = await logsToggle.isVisible({ timeout: 3000 }).catch(() => false);
    if (logsToggleVisible) {
      return { quickMode: true, sqlMode: true };
    }

    // Fallback: open the utilities menu and check dropdown items
    try {
      const utilsBtn = this.page.locator('[data-test="logs-search-bar-utilities-menu-btn"]');
      if (await utilsBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        await utilsBtn.click();
        await this.page.waitForTimeout(500);
      }
    } catch {}

    const toggles = this.getLogsQueryModeToggles();
    return {
      quickMode: await toggles.quickMode.isVisible({ timeout: 3000 }).catch(() => false),
      sqlMode: await toggles.sqlMode.isVisible({ timeout: 3000 }).catch(() => false),
    };
  }

  /**
   * Check if autocomplete/suggestion widget is visible in the Monaco editor.
   * Uses page.evaluate() to check Monaco's internal `visible` CSS class,
   * because the app CSS forces display:flex !important on .suggest-widget,
   * which makes Playwright's .isVisible() always return true.
   * @returns {Promise<boolean>}
   */
  async isSuggestionWidgetVisible() {
    return await this.page.evaluate(() => {
      const widget = document.querySelector('.monaco-editor .suggest-widget');
      if (!widget) return false;
      return widget.classList.contains('visible') || widget.classList.contains('focused');
    });
  }

  /**
   * Get log detail traces tab
   * @returns {Locator}
   */
  getLogDetailTracesTab() {
    return this.page.locator('[name="correlated-traces"]');
  }

  /**
   * Get dialog/modal box
   * @returns {Locator}
   */
  getDialogBox() {
    return this.page.locator('[data-test="dialog-box"]');
  }

  /**
   * Get navbar organization selector
   * @returns {Locator}
   */
  getNavbarOrgSelector() {
    return this.page.locator('[data-test="navbar-organizations-select"]');
  }

  /**
   * Get span blocks in trace details
   * @returns {Locator}
   */
  getSpanBlocks() {
    return this.page.locator('[data-test="span-block"]');
  }

  /**
   * Get span block detail container
   * @returns {Locator}
   */
  getSpanBlockDetail() {
    return this.page.locator('[data-test="span-block-container"]');
  }

  /**
   * Get search bar element
   * @returns {Locator}
   */
  getSearchBarElement() {
    return this.page.locator('[data-test="logs-search-bar"]');
  }

  /**
   * Get timestamp column header (logs table variant, for cross-feature tests)
   * @returns {Locator}
   */
  getLogsTimestampHeader() {
    return this.page.locator('[data-test="o2-table-th-timestamp"]');
  }

  /**
   * Get first log row's timestamp cell (for cross-feature tests)
   * @returns {Locator}
   */
  getFirstLogTimestampCell() {
    return this.page.locator('[data-test="logs-search-result-logs-table"] tbody tr[data-test^="o2-table-row-"]').first().locator('[data-test^="o2-table-cell-"]').first();
  }

  /**
   * Get error indicator elements
   * @returns {Locator}
   */
  getErrorElements() {
    return this.page.locator('.error, .text-negative, [class*="error"]').first();
  }

  /**
   * Get hover/tooltip/popup elements
   * @returns {Locator}
   */
  getHoverElements() {
    return this.page.locator('[class*="hover"], [class*="tooltip"], [class*="popup"]');
  }

  /**
   * Get SQL mode toggle button
   * @returns {Locator}
   */
  getSqlModeToggle() {
    return this.page.locator(this.sqlModeButton);
  }

  /**
   * Get query editor locator
   * @returns {Locator}
   */
  getQueryEditorLocator() {
    return this.page.locator(this.queryEditor);
  }

  /**
   * Get the traces field list table
   * @returns {Locator}
   */
  getFieldsTableLocator() {
    return this.page.locator(this.fieldsTable);
  }

  /**
   * Get field expansion headers in the traces field list
   * @returns {Locator}
   */
  getFieldExpansionHeaders() {
    return this.page.locator(`${this.fieldsTable} [data-test^="log-search-expand-"][data-test$="-field-btn"]`);
  }

  /**
   * Get the traces search bar "More" dropdown menu button
   * @returns {Locator}
   */
  getMoreMenuButton() {
    return this.page.locator('[data-test="traces-search-bar-more-menu-btn"]');
  }

  /**
   * Get the page body (used to dismiss open menus/popups by clicking a corner)
   * @returns {Locator}
   */
  getPageBody() {
    return this.page.locator('body');
  }

  /**
   * Get organization menu item labels in the org selector dropdown
   * @returns {Locator}
   */
  getOrgMenuItemLabels() {
    return this.page.locator('[data-test="organization-menu-item-label-item-label"]');
  }

  // ===== LLM PREVIEW PANE (GenAI v5 parts) METHODS =====

  /**
   * Locate the Input pane of the LLM preview (first `.io-section` inside the
   * sidebar's `.io-container`).
   */
  getLlmInputPane() {
    return this.page.locator(this.llmIoSection).first();
  }

  /**
   * Locate the Output pane of the LLM preview (second `.io-section`).
   */
  getLlmOutputPane() {
    return this.page.locator(this.llmIoSection).nth(1);
  }

  getLlmInputJsonMessages() {
    return this.getLlmInputPane().locator('.message-content-json');
  }

  /** Monaco editors mounted inside `scope` (default: the whole LLM Input pane). */
  getLlmInputEditors(scope = this.getLlmInputPane()) {
    return scope.locator('.monaco-editor');
  }

  getLlmInputJsonPlaceholders() {
    return this.getLlmInputPane().locator('[data-test="traces-llm-content-renderer-json-placeholder"]');
  }

  getLlmInputScriptTags() {
    return this.getLlmInputPane().locator('script');
  }

  /**
   * Open the sidebar for the span whose trace-tree operation name contains
   * `operationName`, by clicking that span row's select button.
   * @param {string} operationName - span name (e.g. "chat <suffix>")
   * @returns {Promise<boolean>} true if a matching span was found and clicked
   */
  async clickTraceTreeSpanByOperationName(operationName) {
    // Wait for at least one span row to render before scanning (the tree data
    // arrives async after the trace result is clicked).
    await this.page
      .locator(this.traceTreeSpanContainer)
      .first()
      .waitFor({ state: 'visible', timeout: 15000 })
      .catch(() => {});
    const containers = this.page.locator(this.traceTreeSpanContainer);
    const count = await containers.count();
    for (let i = 0; i < count; i++) {
      const container = containers.nth(i);
      const nameEl = container.locator(
        '[data-test^="trace-tree-span-operation-name-"]:not([data-test*="container"])'
      );
      if ((await nameEl.count()) === 0) continue;
      const txt = (await nameEl.first().textContent().catch(() => '')) || '';
      if (txt.includes(operationName)) {
        const selectBtn = container.locator('[data-test^="trace-tree-span-select-btn-"]');
        await selectBtn.first().waitFor({ state: 'visible', timeout: 10000 });
        await selectBtn.first().click();
        return true;
      }
    }
    return false;
  }

  /**
   * Assert the LLM Preview tab is present (sidebar open on a span with
   * `hasTracePreview(span)`).
   */
  async expectPreviewTabVisible() {
    await expect(this.page.locator(this.llmPreviewTab)).toBeVisible({ timeout: 15000 });
  }

  /**
   * Assert the Input pane of the LLM preview contains `text`.
   */
  async expectLlmInputContains(text) {
    await expect(this.getLlmInputPane()).toContainText(text, { timeout: 15000 });
  }

  /**
   * Assert the Input pane of the LLM preview does NOT contain `text`.
   */
  async expectLlmInputNotContains(text) {
    await expect(this.getLlmInputPane()).not.toContainText(text);
  }

  /**
   * Assert the Output pane of the LLM preview contains `text`.
   */
  async expectLlmOutputContains(text) {
    await expect(this.getLlmOutputPane()).toContainText(text, { timeout: 15000 });
  }

  /**
   * Assert the tool-observation view (`.tool-content`) is visible for the
   * `execute_tool` span.
   */
  async expectToolContentVisible() {
    await expect(this.page.locator(this.llmToolContent).first()).toBeVisible({ timeout: 15000 });
  }

  /**
   * Assert the tool-observation view contains `text` (e.g. "Tool: calculator").
   */
  async expectToolContentContains(text) {
    await expect(this.page.locator(this.llmToolContent).first()).toContainText(text, { timeout: 15000 });
  }

  /**
   * Locate the "System Instructions" collapsible trigger (rendered above the
   * Input pane when `gen_ai_system_instructions` is present).
   */
  getSystemInstructionsTrigger() {
    return this.page.getByRole('button', { name: /system instructions/i }).first();
  }

  /**
   * Assert the "System Instructions" collapsible is present.
   */
  async expectSystemInstructionsVisible() {
    await expect(this.getSystemInstructionsTrigger()).toBeVisible({ timeout: 15000 });
  }

  /**
   * Expand the "System Instructions" collapsible.
   */
  async expandSystemInstructions() {
    await this.getSystemInstructionsTrigger().click();
  }

  /**
   * Assert the expanded "System Instructions" body shows `text` (visible, not
   * merely present in the DOM).
   */
  async expectSystemInstructionsContains(text) {
    await expect(this.getLlmInputPane().getByText(text, { exact: false }).first()).toBeVisible({ timeout: 15000 });
  }

  /**
   * Locate the truncation "expand" button inside the Input pane.
   */
  getLlmExpandButton() {
    return this.getLlmInputPane().locator(this.llmExpandBtn);
  }

  /**
   * Assert the truncation "expand" button is visible (content > 15 lines).
   */
  async expectLlmExpandButtonVisible() {
    await expect(this.getLlmExpandButton()).toBeVisible({ timeout: 15000 });
  }

  /**
   * Click the truncation "expand" button to reveal full content.
   */
  async clickLlmExpandButton() {
    await this.getLlmExpandButton().click();
  }

  /**
   * Locate the "collapse" button (rendered after expanding; it carries no
   * data-test, so target by its `traces.lLMContentRenderer.collapse` label).
   */
  getLlmCollapseButton() {
    return this.getLlmInputPane().getByRole('button', { name: /collapse/i });
  }

  /**
   * Assert the "collapse" button is visible (full content is shown).
   */
  async expectLlmCollapseButtonVisible() {
    await expect(this.getLlmCollapseButton()).toBeVisible({ timeout: 15000 });
  }

  /**
   * Click the "collapse" button to return to the truncated preview.
   */
  async clickLlmCollapseButton() {
    await this.getLlmCollapseButton().click();
  }

  /**
   * Assert the Thread tab transcript contains `text`.
   */
  async expectThreadViewContains(text) {
    await expect(this.page.locator(this.llmThreadView)).toContainText(text, { timeout: 15000 });
  }

  async getResultCountBadgeText() {
    return ((await this.page.locator(this.tracesCountBadge).first().textContent().catch(() => '')) || '').trim();
  }

  // The first run can fire before the editor commits a typed filter, and fresh spans lag ingestion.
  async searchUntilResultCount(expected, timeout = 90000) {
    await expect(async () => {
      await this.runTraceSearch();
      expect(await this.getResultCountBadgeText()).toContain(expected);
    }).toPass({ timeout, intervals: [2000, 3000, 5000] });
  }

  // A stream seconds old can answer the UI search with a transient error even after the API poll sees the span.
  async searchUntilTraceResultVisible(timeout = 60000) {
    const firstRow = this.page.locator(this.searchResultItem).first();
    await expect(async () => {
      await this.runTraceSearch();
      if (await this.page.locator(this.errorMessage).isVisible()) {
        const detail = await this.page.locator(this.errorMessage).textContent({ timeout: 2000 }).catch(() => '');
        testLogger.warn('Trace search returned an error; re-running', { detail: (detail || '').trim() });
      }
      await expect(firstRow).toBeVisible({ timeout: 5000 });
    }).toPass({ timeout, intervals: [2000, 3000, 5000] });
  }

  async getResultOperationNames() {
    return await this.page.locator(`${this.searchResultList} [data-test="trace-row-operation-name"]`).allInnerTexts();
  }

  async countResultOperationsStartingWith(prefix) {
    return (await this.getResultOperationNames()).filter((name) => name.startsWith(prefix)).length;
  }

  /** Resolves once the traces page has fetched `orgId`'s stream list, i.e. the app has entered that org. */
  waitForOrgStreamList(orgId, timeout = 30000) {
    return this.page.waitForResponse((res) => new URL(res.url()).pathname.startsWith(`/api/${orgId}/streams`), { timeout });
  }

  /** Wait until the result area stops loading and shows the empty-org panel, the no-stream card, the not-found text or rows. */
  async expectResultAreaSettled(timeout = 30000) {
    const state = async () => {
      if (await this.page.locator('[data-test="traces-search-loading"]').count()) return 'loading';
      if (await this.page.locator(this.tracesNoStreamsInOrg).isVisible()) return 'empty-org';
      if (await this.page.locator(this.tracesNoStreamCard).isVisible()) return 'no-stream';
      if (await this.page.locator(this.resultNotFoundText).isVisible()) return 'not-found';
      if (await this.page.locator(this.searchResultItem).count()) return 'rows';
      return 'blank';
    };
    await expect.poll(state, { timeout, message: 'the trace result area must settle after loading' }).toMatch(/^(empty-org|no-stream|not-found|rows)$/);
  }

  async getResultSpanStatuses() {
    return await this.page.locator(`${this.searchResultList} [data-test="span-row-status-pill"]`).allInnerTexts();
  }

  async getResultPageCount() {
    return await this.page.locator('[data-test^="traces-search-result-pagination-page-"]').count();
  }

  async goToResultPage(pageNumber) {
    await this.page.locator(`[data-test="traces-search-result-pagination-page-${pageNumber}"]`).click();
  }

  async clickResultPaginationNext() {
    await this.page.locator('[data-test="traces-search-result-pagination-next"]').click();
  }

  async clickResultPaginationPrev() {
    await this.page.locator('[data-test="traces-search-result-pagination-prev"]').click();
  }

  async setResultRecordsPerPage(size) {
    await this.page.locator('[data-test="traces-search-result-records-per-page-trigger"]').click();
    await this.page.getByRole('option', { name: String(size), exact: true }).click();
  }

  // J/K is ignored while the list's loading prop is true (TracesSearchResultList stepTraceRow).
  async expectTraceListIdle(timeout = 30000) {
    await expect(this.page.locator(`${this.searchResultList} [data-test="o2-table"]`))
      .toHaveAttribute('data-test-loading', 'false', { timeout });
  }

  // The pager comes from a separate count query; until it lands J on the last row reports the end instead of crossing a page.
  async expectTraceListPageCountAtLeast(pageNumber, timeout = 60000) {
    await expect(this.page.locator(`[data-test="traces-search-result-pagination-page-${pageNumber}"]`))
      .toBeVisible({ timeout });
  }

  async expectTraceListPageLoaded(prevLastIndex = 24, timeout = 30000) {
    await expect(this.page.locator(`${this.searchResultList} [data-test="o2-table-row-${prevLastIndex}"]`))
      .toHaveCount(0, { timeout });
    await this.expectTraceListIdle(timeout);
    await expect(this.page.locator(`${this.searchResultList} [data-test="o2-table-row-0"]`))
      .toBeAttached({ timeout });
  }

  // ----- Search windows, saved views and the shared error state (#15130) -----

  // Traces sends its SQL base64-encoded, so a request body is only searchable once decoded.
  trackSearchSql() {
    const sent = [];
    this.page.on('request', (request) => {
      if (request.method() !== 'POST' || !/\/_search/.test(request.url())) return;
      let body = null;
      try {
        body = JSON.parse(request.postData() || '{}');
      } catch {
        body = null;
      }
      if (body?.query?.sql) sent.push(decodeSearchSql(body));
    });
    return sent;
  }

  // Records every traces search the page sends; `panel` is the RED chart name or 'results'.
  captureSearchRequests() {
    const requests = [];
    const onRequest = (request) => {
      if (!request.url().includes('/_search')) return;
      let query = {};
      try { query = JSON.parse(request.postData() || '{}').query || {}; } catch { /* non-JSON body */ }
      // The results search sends its SQL base64-encoded; panels send it as plain text.
      let sql = String(query.sql || '');
      if (/^[A-Za-z0-9+/=_.-]+$/.test(sql)) sql = Buffer.from(sql, 'base64').toString();
      // The Duration heatmap has no panel_name and shares search_type=ui with the results, so match its SQL (latencyHeatmap.ts).
      const panel = (request.url().match(/panel_name=([^&]+)/) || [])[1]
        || (/\bAS duration_bucket\b/.test(sql) ? 'Duration' : null)
        || (request.url().includes('search_type=ui') ? 'results' : 'other');
      requests.push({ panel, startTime: query.start_time, endTime: query.end_time, from: query.from, sql });
    };
    this.page.on('request', onRequest);
    return { requests, stop: () => this.page.off('request', onRequest) };
  }

  // Only a catalog load totals requests per service without filtering on one service; all its queries share one window.
  servicesCatalogWindow(capture, service) {
    const loads = capture.requests.filter((r) => /\bAS total_requests\b/.test(r.sql) && !r.sql.includes(`'${service}'`));
    expect(loads.length, 'the catalog must have loaded its rows').toBeGreaterThan(0);
    const { startTime, endTime } = loads[loads.length - 1];
    return { startTime, endTime };
  }

  sidePanelRequests(capture, service) {
    return capture.requests.filter((r) => r.sql.includes(`'${service}'`));
  }

  /** Distinct windows the side panel has queried, oldest first. */
  serviceSidePanelWindows(capture, service) {
    const windows = this.sidePanelRequests(capture, service)
      .map(({ startTime, endTime }) => JSON.stringify({ startTime, endTime }));
    return [...new Set(windows)].map((w) => JSON.parse(w));
  }

  /** Waits until the operations search and the RED charts of the side panel last queried `window`. */
  async expectServiceSidePanelWindow(capture, service, window, message) {
    // On its default Operations tab the table is the panel's only UI search; panel names stay URL-encoded in the request.
    const names = ['results', 'Rate', 'Errors', 'Duration%20p95'];
    const lastWindows = () => Object.fromEntries(names.map((name) => {
      const last = this.sidePanelRequests(capture, service).filter((r) => r.panel === name).pop();
      return [name, last ? { startTime: last.startTime, endTime: last.endTime } : null];
    }));
    await expect.poll(lastWindows, { timeout: 30000, message })
      .toEqual(Object.fromEntries(names.map((name) => [name, window])));
  }

  // Traces searches are a span-list SQL POST or a traces/latest GET whose `filter` param carries the editor text.
  /** Live list of the filter text (latest GET) or decoded SQL (UI span-list POST, no counts) of each `stream` search sent from now on. */
  trackTraceSearchFilters(stream) {
    const sent = [];
    this.page.on('request', (req) => {
      const url = new URL(req.url());
      if (url.pathname.endsWith(`/${stream}/traces/latest_stream`) || url.pathname.endsWith(`/${stream}/traces/latest`)) {
        sent.push(url.searchParams.get('filter') ?? '');
        return;
      }
      if (req.method() !== 'POST' || !/\/_search(_stream)?$/.test(url.pathname) || url.searchParams.get('type') !== 'traces') return;
      if (url.searchParams.get('is_ui_histogram') === 'true') return;
      let sql = '';
      try {
        const body = JSON.parse(req.postData() || '{}');
        const q = body.query && typeof body.query === 'object' ? body.query : body;
        const raw = String(q.sql ?? '');
        sql = body.encoding === 'base64'
          ? Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/').replace(/\./g, '='), 'base64').toString('utf8')
          : raw;
      } catch {
        /* non-JSON body */
      }
      if (url.searchParams.get('search_type') === 'ui' && sql.includes(stream) && !/count\s*\(/i.test(sql)) sent.push(sql);
    });
    return sent;
  }

  /** Live `{ urls, lastSentAt }` of the trace list requests sent for `stream` from now on; `lastSentAt` starts as now. */
  trackTraceListRequests(stream) {
    const sent = { urls: [], lastSentAt: Date.now() };
    this.page.on('request', (request) => {
      if (!new URL(request.url()).pathname.endsWith(`/${stream}/traces/latest_stream`)) return;
      sent.urls.push(request.url());
      sent.lastSentAt = Date.now();
    });
    return sent;
  }

  /** Resolves to the next trace list request for `stream` sorted by `sortBy`, in `order` (asc or desc) when given. */
  waitForSortedTraceListRequest(stream, sortBy, order, timeout = 30000) {
    return this.page.waitForRequest((request) => {
      const url = new URL(request.url());
      return url.pathname.endsWith(`/${stream}/traces/latest_stream`)
        && url.searchParams.get('sort_by') === sortBy
        && (!order || url.searchParams.get('sort_order') === order);
    }, { timeout });
  }

  async applySavedView(viewName) {
    await this.applySavedViewFromMoreMenu(viewName);
  }

  // enterTraceQuery appends to existing text, so clear first and confirm the editor holds only `query`.
  async replaceTraceQuery(query) {
    expect(await this.clearTraceQueryByKeyboard(), 'query editor must clear').toBe(true);
    await this.enterTraceQuery(query);
    await expect.poll(async () => (await this.getQueryEditorContent()).trim(), { timeout: 5000 }).toBe(query);
  }

  // The list drops a sort click while a search runs; Run query is disabled (OSS) or hidden behind Cancel (ENT) until it ends.
  async clickResultColumnHeader(columnId) {
    await expect(this.page.locator(this.refreshButton), 'the running search must end before a sort click').toBeEnabled({ timeout: 30000 });
    await this.page.locator(`${this.searchResultList} th[data-test="o2-table-th-${columnId}"]`).first().click();
  }

  async switchToTracesMode() {
    await this.page.locator('[data-test="traces-search-mode-traces-btn"]').click();
    await expect(this.page.locator('[data-test="traces-search-mode-traces-btn"]'))
      .toHaveAttribute('data-state', 'on', { timeout: 10000 });
  }

  // The switch runs a search; its count query follows the list and the RED charts follow on their own timer.
  async switchToTracesModeAndSettle() {
    let lastSent = Date.now();
    const onRequest = (request) => {
      if (this.isTracesSearchRequest(request)) lastSent = Date.now();
    };
    this.page.on('request', onRequest);
    try {
      await this.switchToTracesMode();
      await expect(this.page.locator(this.tracesCountBadge))
        .toHaveText(/[1-9][\d.,]*\s*[KMB]?\s+traces?/i, { timeout: 60000 });
      await expect.poll(() => Date.now() - lastSent, { timeout: 15000 }).toBeGreaterThan(1000);
    } finally {
      this.page.off('request', onRequest);
    }
  }

  // The Traces view lists through latest_stream; the other list, count and chart searches use _search_stream.
  isTracesSearchRequest(request) {
    return /_search_stream|\/traces\/latest_stream/.test(request.url());
  }

  async expectGenericQueryError() {
    const errorState = this.page.locator(this.errorMessage);
    await expect(errorState).toBeVisible({ timeout: 15000 });
    await expect(errorState).toContainText('An error occurred while processing your query.');
  }

  async toggleQueryErrorDetail() {
    await this.page.locator(`${this.errorMessage} [data-test="error-detail-toggle-btn"]`).click();
  }

  // The raw DataFusion planner message, which must stay behind "Show details".
  queryErrorPlannerText() {
    return this.page.getByText('Error during planning');
  }

  async expectQueryErrorCleared() {
    await expect(this.page.locator(this.errorMessage)).toBeHidden({ timeout: 15000 });
  }

  queryErrorDetailBody() {
    return this.page.locator(`${this.errorMessage} [data-test="error-detail-body"]`);
  }

  // One catalog row per service and place, so the name can match several rows.
  servicesCatalogServiceLink(serviceName) {
    return this.page.locator(`[data-test="services-catalog-service-link-${serviceName}"]`).first();
  }

  async expectServicesCatalogServiceVisible(serviceName) {
    await expect(this.servicesCatalogServiceLink(serviceName)).toBeVisible({ timeout: 30000 });
  }

  async clickServicesCatalogService(serviceName) {
    await this.servicesCatalogServiceLink(serviceName).click();
  }

  async refreshServicesCatalog() {
    await this.page.locator(this.servicesCatalogRefreshButton).click();
  }

  async expectServiceSidePanelVisible() {
    await expect(this.page.locator('[data-test="service-graph-side-panel"]')).toBeVisible({ timeout: 15000 });
  }

  async openMoreMenu() {
    await this.page.locator(this.moreMenuButton).click();
    await expect(this.openDropdownMenu).toBeVisible({ timeout: 10000 });
  }

  async closeMoreMenu() {
    // A nested submenu consumes the first Escape, so repeat until no menu is left.
    await expect(async () => {
      if (await this.openDropdownMenu.count()) await this.page.keyboard.press('Escape');
      await expect(this.openDropdownMenu).toHaveCount(0, { timeout: 1000 });
    }).toPass({ timeout: 10000 });
  }

  // closeMoreMenu presses Escape, which closes every open toast too.
  async closeMoreMenuKeepingToasts() {
    const trigger = this.page.locator(this.moreMenuButton);
    await expect(async () => {
      if ((await trigger.getAttribute('aria-expanded')) === 'true') await trigger.click();
      await expect(this.openDropdownMenu).toHaveCount(0, { timeout: 1000 });
    }).toPass({ timeout: 10000 });
  }

  async expectMoreMenuSavedViewsEntriesVisible() {
    const trigger = this.page.locator(this.menuListSavedViewsButton);
    await expect(trigger).toBeVisible({ timeout: 10000 });
    await expect(this.page.locator(this.menuPinSavedViewsButton)).toBeVisible();
    await expect(trigger).toContainText(/saved views/i);
    await trigger.click();
    await expect(this.page.locator(this.menuCreateSavedViewButton)).toContainText(/create saved view/i);
  }

  /** Asserts on an open menu, so an unopened menu cannot pass for a missing group. */
  async expectMoreMenuSavedViewsEntriesHidden() {
    await expect(this.openDropdownMenu).toBeVisible({ timeout: 10000 });
    await expect(this.page.locator(this.menuListSavedViewsButton)).toHaveCount(0);
    await expect(this.page.locator(this.menuCreateSavedViewButton)).toHaveCount(0);
  }

  async toggleSavedViewsPinFromMoreMenu() {
    await this.openMoreMenu();
    await this.page.locator(this.menuPinSavedViewsButton).click();
  }

  async expectSavedViewsPinTitle(title) {
    await expect(this.page.locator(this.menuPinSavedViewsButton)).toHaveAttribute('aria-label', title);
  }

  async expectPinnedSavedViewsInToolbar() {
    await expect(this.page.locator(this.pinnedSavedViewsGroup)).toBeVisible({ timeout: 15000 });
    await expect(this.page.locator(this.pinnedSavedViewsGroup).locator(this.pinnedSavedViewsTrigger)).toBeVisible();
  }

  /** Waits for the toolbar's More button first, so a toolbar that never rendered cannot pass. */
  async expectPinnedSavedViewsNotInToolbar() {
    await expect(this.page.locator(this.moreMenuButton)).toBeVisible({ timeout: 15000 });
    await expect(this.page.locator(this.pinnedSavedViewsGroup)).toHaveCount(0);
  }

  async openCreateSavedViewFromMoreMenu() {
    await this.openMoreMenu();
    await this.page.locator(this.menuListSavedViewsButton).click();
    await this.page.locator(this.menuCreateSavedViewButton).click();
    await expect(this.page.locator(this.savedViewNameInput)).toBeVisible({ timeout: 10000 });
  }

  async applySavedViewFromPinnedGroup(viewName) {
    await this.page.locator(this.pinnedSavedViewsGroup).locator(this.pinnedSavedViewsTrigger).click();
    const view = this.page.locator(this.pinnedSavedViewItemPrefix).filter({ hasText: viewName });
    await expect(view).toHaveCount(1, { timeout: 15000 });
    await view.click();
  }

  async applySavedViewFromMoreMenu(viewName) {
    await this.openMoreMenu();
    await this.page.locator(this.menuListSavedViewsButton).click();
    const view = this.page
      .locator('[data-test^="traces-search-bar-menu-saved-views-apply-"]')
      .filter({ has: this.page.getByText(viewName, { exact: true }) });
    await expect(view).toBeVisible({ timeout: 15000 });
    await view.click();
  }

  async expectQueryEditorEventuallyContains(text) {
    await expect.poll(() => this.getQueryEditorContent(), { timeout: 15000 }).toContain(text);
  }

  /** Reads the axis end label (the last of the two labels in the final quarter) as milliseconds; NaN until it renders. */
  async getWaterfallAxisEndMs() {
    const text = await this.page.locator(this.waterfallAxisLastLabels).textContent({ timeout: 5000 }).catch(() => '');
    const matches = [...(text || '').matchAll(/(\d+(?:\.\d+)?)(us|ms|s|m)/g)];
    if (!matches.length) return NaN;
    const [, value, unit] = matches[matches.length - 1];
    const toMs = { us: 0.001, ms: 1, s: 1000, m: 60000 };
    return Number(value) * toMs[unit];
  }

  /** Width of a span's bar as a share of its row's timeline track, plus the bar's pixel width; zero until both lay out. */
  async getSpanBarShare(spanId) {
    const row = this.page.locator(`${this.spanRow}[id="${spanId}"]`);
    const bar = await row.locator(this.spanBar).boundingBox({ timeout: 5000 }).catch(() => null);
    const track = await row.locator(this.spanBarTrack).boundingBox({ timeout: 5000 }).catch(() => null);
    if (!bar || !track?.width) return { barPx: 0, share: 0 };
    return { barPx: bar.width, share: bar.width / track.width };
  }

  async expectWaterfallSpanRow(spanId) {
    await expect(this.page.locator(`${this.spanRow}[id="${spanId}"]`)).toBeVisible({ timeout: 30000 });
  }

  startCollectingPageErrors() {
    this.pageErrors = [];
    this.page.on('pageerror', (error) => this.pageErrors.push(error.message));
  }

  getPageErrors() {
    return [...(this.pageErrors || [])];
  }

  async navigateToTracesWithFilter({ filter, stream = 'default', period = '15m', org = process.env['ORGNAME'] || 'default' }) {
    const baseUrl = (process.env['ZO_BASE_URL'] || '').replace(/\/+$/, '');
    // Same url-safe base64 alphabet as b64EncodeUnicode in web/src/utils/formatters.ts.
    const query = Buffer.from(filter, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '.');
    await this.page.goto(`${baseUrl}/web/traces?stream=${encodeURIComponent(stream)}&period=${period}&query=${query}&org_identifier=${org}`);
  }

  async navigateToTraceDetailsSpanUrl({ traceId, spanId, fromUs, toUs, stream = 'default', org = process.env['ORGNAME'] || 'default' }) {
    const baseUrl = (process.env['ZO_BASE_URL'] || '').replace(/\/+$/, '');
    await this.page.goto(`${baseUrl}/web/traces/trace-details?stream=${encodeURIComponent(stream)}&trace_id=${traceId}&span_id=${spanId}&from=${fromUs}&to=${toUs}&org_identifier=${org}`);
  }

  async hardReload() {
    await this.page.reload({ waitUntil: 'load' });
  }

  async expectTracesListRendered() {
    await expect(this.page.locator(this.searchBar)).toBeVisible({ timeout: 30000 });
    await expect(this.page.locator(this.searchResultItem).first()).toBeVisible({ timeout: 30000 });
  }

  async expectTracesSearchBarRendered() {
    await expect(this.page.locator(this.searchBar)).toBeVisible({ timeout: 30000 });
    await expect(this.page.locator(this.queryEditor).first()).toBeVisible({ timeout: 30000 });
  }

  async expectTraceDetailsSelectedSpan(spanId) {
    await expect(this.page.locator(this.traceDetailsHeader)).toBeVisible({ timeout: 30000 });
    await expect(this.page.locator(this.traceDetailsSpanIdLabel).first()).toHaveAttribute('aria-label', new RegExp(spanId), { timeout: 30000 });
  }

  // The typewriter types each example once and rests on the last, so recording must start before navigation.
  async recordQueryPlaceholder() {
    await this.page.addInitScript((selector) => {
      const texts = [];
      window.__o2PlaceholderTexts = texts;
      window.__o2PlaceholderChangedAt = Date.now();
      new MutationObserver(() => {
        const text = document.querySelector(selector)?.textContent ?? '';
        if (text === texts[texts.length - 1]) return;
        texts.push(text);
        window.__o2PlaceholderChangedAt = Date.now();
      }).observe(document, { subtree: true, childList: true, characterData: true });
    }, `${this.searchBar} ${this.queryPlaceholderTypewriter}`);
  }

  // A text counts once the typewriter moves off it or rests on it, so a list change mid-typing can count a partial.
  async sampleQueryPlaceholder({ restMs = 3000, timeout = 60000 } = {}) {
    const read = () => this.page.evaluate(() => ({
      texts: [...(window.__o2PlaceholderTexts ?? [])],
      idleMs: Date.now() - (window.__o2PlaceholderChangedAt ?? Date.now()),
    }));
    // restMs exceeds the typewriter's 2s hold, so a still text is the final rest, not a pause between examples.
    await expect.poll(async () => {
      const { texts, idleMs } = await read();
      return Boolean(texts[texts.length - 1]?.trim()) && idleMs >= restMs;
    }, { timeout, message: 'the query placeholder must finish typing and rest' }).toBe(true);
    const { texts } = await read();
    const samples = [...new Set(texts)].filter((s) => s.trim());
    const peaks = texts.filter((t, i) => t.trim() && !(texts[i + 1] ?? '').startsWith(t));
    const examples = [...new Set(peaks)].filter((p) => !samples.some((o) => o !== p && o.startsWith(p)));
    return { samples, examples };
  }

  // ============================================
  // CREATE ALERT / ADD TO DASHBOARD (RED actions)
  // Source: web/src/plugins/traces/SearchBar.vue, PanelContainer.vue, metrics/TracesLatencyHeatmap.vue
  // ============================================

  async openMoreActionsMenu() {
    await this.page.locator('[data-test="traces-search-bar-more-actions-btn"]').click();
  }

  async clickAddRedChartsToDashboard() {
    await this.openMoreActionsMenu();
    await this.page.locator('[data-test="traces-add-red-to-dashboard-btn"]').click();
  }

  async createAlertFromChartMenu(title) {
    const panel = this.metricsPanelLocator(title);
    if (title === 'Duration') {
      await panel.hover();
      await this.page.locator('[data-test="traces-duration-actions-btn"]').click();
      await this.page.locator('[data-test="traces-duration-create-alert"]').click();
      return;
    }
    // Hovering the chart body opens its tooltip, which then covers this button.
    const actionsBtn = panel.locator('[data-test="panel-explore-actions-btn"]');
    await actionsBtn.hover();
    await actionsBtn.click();
    await this.page.locator('[data-test="panel-explore-create-alert"]').click();
  }

  /** The panel's assistant menu shows only while the gate is open, so the env's AI setup and licence are pinned open. */
  async pinAssistantAvailable() {
    await this.page.route(/\/api\/[^/]+\/config(\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const body = await response.json().catch(() => ({}));
      await route.fulfill({ response, json: { ...body, ai_enabled: true } });
    });
    await this.page.route(/\/api\/[^/]+\/ai\/capabilities(\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      await route.fulfill({ json: { gate: 'available', can_chat: true } });
    });
  }

  async expectSinglePanelMenuTrigger(title) {
    const panel = this.metricsPanelLocator(title);
    await expect(panel.locator('[data-test="panel-explore-actions-btn"]'), `${title}: one explore menu`)
      .toHaveCount(1, { timeout: 15000 });
    await expect(panel.locator('[data-test$="-ai-menu"]'), `${title}: no second assistant menu`)
      .toHaveCount(0);
  }

  async expectPanelMenuItems(title) {
    const actionsBtn = this.metricsPanelLocator(title).locator('[data-test="panel-explore-actions-btn"]');
    await actionsBtn.hover();
    await actionsBtn.click();
    // The assistant items prove the gate was open, so a passing count is not a vacuous one.
    for (const item of [
      'ai-entry-panel-explain',
      'ai-entry-panel-add',
      'panel-explore-create-alert',
      'panel-explore-add-to-dashboard',
    ]) {
      await expect(this.page.locator(`[data-test="${item}"]`), `${title} menu: ${item}`).toBeVisible();
    }
    await this.page.keyboard.press('Escape');
    await expect(this.page.locator('[data-test="panel-explore-create-alert"]')).toBeHidden();
  }

  async expectAddToDashboardPanels(count) {
    const dialog = this.page.locator('[data-test="add-to-dashboard-dialog"]');
    await expect(dialog).toBeVisible({ timeout: 15000 });
    await expect(this.page.locator('[data-test="add-to-dashboard-notice"]')).toBeVisible();
    await expect(this.page.locator('[data-test="add-to-dashboard-panel-title"]')).toHaveCount(count);
  }

  async selectDashboardInAddDialog(title) {
    await this.page.locator('[data-test="dashboard-dropdown-dashboard-selection-trigger"]').click();
    await this.page
      .locator('[data-test="dashboard-dropdown-dashboard-selection-option"]')
      .filter({ hasText: title })
      .first()
      .click();
  }

  async confirmAddToDashboard() {
    await this.page
      .locator('[data-test="add-to-dashboard-dialog"] [data-test="o-dialog-primary-btn"]')
      .click();
  }

  async expectAlertFormPrefilledFromTraces() {
    await expect(this.page).toHaveURL(/prefill=traces/, { timeout: 30000 });
    await expect(
      this.page.locator('[data-test="add-alert-stream-type-select-dropdown"]').first()
    ).toContainText(/traces/i, { timeout: 30000 });
    await expect(
      this.page.locator('[data-test="alert-trigger-threshold-input-field"]').first()
    ).toHaveValue('1');
    // The operator shows as words ("at least"), so check the stored value, not the label.
    await expect(
      this.page.locator('[data-test="alert-trigger-operator-select"] select').first()
    ).toHaveValue('>=');
  }

  /** Open the explorer for `streamName` on `tab`; the `stream` param makes the page search on load. */
  async navigateToTracesTab(streamName, tab = 'traces', period = '15m') {
    const org = process.env['ORGNAME'] || 'default';
    const baseUrl = (process.env['ZO_BASE_URL'] || '').replace(/\/+$/, '');
    await this.page.goto(
      `${baseUrl}/web/traces?org_identifier=${org}&stream=${encodeURIComponent(streamName)}&period=${period}&tab=${tab}`,
    );
  }

  async expectTraceResultWithOperationName(operationName, timeout = 30000) {
    await expect(
      this.page.locator(`${this.searchResultList} ${this.traceRowOperationName}`)
        .filter({ hasText: operationName })
        .first(),
    ).toBeVisible({ timeout });
  }

  async openTraceResultByOperationName(operationName, attempts = 3) {
    const onDetails = (url) => /\/traces\/trace-details\?/.test(url.toString());
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (onDetails(this.page.url())) return;
      await this.expectTraceResultWithOperationName(operationName);
      await this.page.locator(`${this.searchResultList} ${this.traceRowOperationName}`)
        .filter({ hasText: operationName })
        .first()
        .click();
      // The explorer's own URL sync after a search can supersede the row's push, so an early click can be lost.
      if (await this.page.waitForURL(onDetails, { timeout: 10000 }).then(() => true).catch(() => false)) return;
      testLogger.warn(`Trace row "${operationName}" did not open trace details (attempt ${attempt}/${attempts})`, { url: this.page.url() });
    }
    expect(onDetails(this.page.url()), `trace row "${operationName}" never opened trace details`).toBe(true);
  }

  async selectWaterfallSpan(operationName) {
    expect(await this.openTraceDetailsTab('waterfall'), 'the waterfall tab must exist').toBe(true);
    expect(
      await this.clickTraceTreeSpanByOperationName(operationName),
      `span "${operationName}" must be on the waterfall`,
    ).toBe(true);
  }

  async selectWaterfallSpanById(spanId) {
    expect(await this.openTraceDetailsTab('waterfall'), 'the waterfall tab must exist').toBe(true);
    const selectBtn = this.page.locator(`[data-test="trace-tree-span-select-btn-${spanId}"]`);
    await expect(selectBtn, `span ${spanId} must be on the waterfall`).toBeVisible({ timeout: 30000 });
    await selectBtn.click();
  }

  async openSidebarErrorTab() {
    const tab = this.page.locator('[data-test="trace-details-sidebar-tabs-error"]').filter({ visible: true }).first();
    await expect(tab, 'the span sidebar must offer an Error tab').toBeVisible({ timeout: 15000 });
    await tab.click();
  }

  async expectSidebarErrorSummaryContains(text) {
    const summary = this.page.locator('[data-test="trace-details-sidebar-error-summary"]').filter({ visible: true });
    await expect(summary.filter({ hasText: text }).first()).toBeVisible({ timeout: 15000 });
  }

  async expectSidebarErrorTitle(text) {
    const title = this.page.locator('[data-test="trace-details-sidebar-error-summary-title"]').filter({ visible: true });
    await expect(title.filter({ hasText: text }).first()).toBeVisible({ timeout: 15000 });
  }

  async expectSidebarErrorMessage(text) {
    const message = this.page.locator('[data-test="trace-details-sidebar-error-summary-message"]').filter({ visible: true }).first();
    await expect(message).toHaveText(text, { timeout: 15000 });
  }

  /** The flame graph is a canvas; its depth-0 bar is the root span and spans the full chart width at the top. */
  async selectFlameGraphRootSpan() {
    expect(await this.openTraceDetailsTab('flame-graph'), 'the flame graph tab must exist').toBe(true);
    const canvas = this.page.locator(this.flameGraphCanvas).first();
    await expect(canvas).toBeVisible({ timeout: 15000 });
    const box = await canvas.boundingBox();
    expect(box, 'the flame graph canvas must lay out').not.toBeNull();
    await this.page.mouse.click(box.x + box.width / 2, box.y + 14);
    await expect(this.page.locator(this.flameGraphSidebar)).toBeVisible({ timeout: 15000 });
  }

  async expectSidebarServiceName(serviceName) {
    await expect(this.page.locator(this.sidebarServiceName).filter({ visible: true }).first())
      .toHaveText(serviceName, { timeout: 15000 });
  }

  /** Attributes → Table or JSON → the field's value menu → Apply & Search with `operator`; waits for the explorer. */
  async applyAndSearchFromSpanAttributes({ field, operator = '=', view = 'table' }) {
    await this.page.locator(this.sidebarAttributesTab).filter({ visible: true }).first().click();
    if (view === 'table') {
      const toggle = this.page.locator(this.sidebarAttributesViewTable).filter({ visible: true }).first();
      await toggle.click();
      await expect(toggle).toHaveAttribute('data-state', 'on');
      const fieldCell = this.page.locator(this.sidebarAttributeFieldCell, {
        hasText: new RegExp(`^\\s*${field}\\s*$`),
      });
      const row = this.page.locator(`${this.sidebarAttributesTable} ${this.sidebarAttributeRow}`)
        .filter({ has: fieldCell })
        .first();
      await row.locator(this.attributeValueDropdownBtn).click();
      await this.page.locator(`[data-test="${this.attributeFilterActionPrefix}${operator}"]`).click();
    } else {
      const toggle = this.page.locator(this.sidebarAttributesViewJson).filter({ visible: true }).first();
      await toggle.click();
      await expect(toggle).toHaveAttribute('data-state', 'on');
      await this.page.locator(
        `${this.sidebarAttributesJson} div:has(> [data-test="${this.jsonPreviewKeyPrefix}${field}"]) ${this.jsonFieldDropdownBtn}`,
      ).first().click();
      await this.page.locator(`[data-test="${this.jsonFilterActionPrefix}${operator}"]`).click();
    }
    await this.page.waitForURL(/\/web\/traces\?/, { timeout: 30000 });
  }

  /** The explorer query carried in the URL's base64url `query` param, decoded. */
  getUrlQueryText() {
    const encoded = new URL(this.page.url()).searchParams.get('query') || '';
    const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/').replace(/\./g, '=');
    return Buffer.from(base64, 'base64').toString('utf8');
  }

  getUrlSearchTab() {
    return new URL(this.page.url()).searchParams.get('tab');
  }

  /** Hold every trace-list search until the returned release() runs, so a running search can be seen and cancelled. */
  async holdTraceListSearches() {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    await this.page.route(this.traceListStreamUrl, async (route) => {
      await gate;
      await route.continue().catch(() => {});
    });
    return async () => {
      release();
      await this.page.unroute(this.traceListStreamUrl);
    };
  }

  async startTraceSearch() {
    await this.page.locator(this.refreshButton).click();
  }

  async cancelRunningSearch() {
    const cancel = this.page.locator(this.cancelSearchButton);
    await expect(cancel).toBeVisible({ timeout: 15000 });
    await cancel.click();
    await expect(cancel).toBeHidden({ timeout: 15000 });
  }

  async getResultRowCount() {
    return await this.page.locator(this.searchResultItem).count();
  }

  async expectNoEventsStateHidden() {
    await expect(this.page.locator(this.resultNotFoundText)).toHaveCount(0);
  }

  async expectSearchCancelledStateVisible() {
    await expect(this.page.locator(this.searchCancelledState)).toBeVisible({ timeout: 15000 });
  }

  async expectSearchCancelledStateHidden() {
    await expect(this.page.locator(this.searchCancelledState)).toHaveCount(0);
  }

  /** The cancelled state's only button is its Run query card. */
  async runQueryFromCancelledState() {
    await this.page.locator(this.searchCancelledState).getByRole('button').click();
  }

  /** ZO_AUTO_QUERY_ENABLED is read once at server start and only the browser acts on it, so the config response is pinned instead of needing its own shard. */
  async pinAutoQueryEnabled(enabled = true) {
    await this.page.route(/\/api\/[^/]+\/config(\?.*)?$/, async (route) => {
      if (route.request().method() !== 'GET') return route.continue();
      const response = await route.fetch();
      const body = await response.json().catch(() => ({}));
      await route.fulfill({ response, json: { ...body, auto_query_enabled: enabled } });
    });
  }

  async storeAutoRunOffWithLastStream(stream, org = process.env['ORGNAME'] || 'default') {
    await this.page.evaluate(([name, orgId]) => {
      localStorage.setItem('oo_toggle_auto_run', 'false');
      localStorage.setItem(`oo_selected_stream_traces_${orgId}`, name);
    }, [stream, org]);
  }

  async expectSelectedStream(stream) {
    await expect.poll(() => this.getSelectedStreamName(), { timeout: 30000 }).toBe(stream);
  }

  async expectSearchNotStartedState() {
    await expect(this.page.locator(this.searchNotStartedState)).toBeVisible({ timeout: 30000 });
  }

  /** A search landing inside the quiet window fails the caller; a timeout here is the passing outcome. */
  async expectNoSearchRequest(requests, quietMs = 6000) {
    const late = await this.page
      .waitForRequest((request) => request.url().includes('/_search'), { timeout: quietMs })
      .then((request) => request.url())
      .catch(() => null);
    expect(late, 'no search may start while Auto Run is off').toBeNull();
    expect(requests.map((r) => r.panel), 'no search may have started while Auto Run is off').toEqual([]);
  }

  /** Scale and layout read from the chart itself, since canvas series have no DOM; null until it has data laid out. */
  async readRenderedChart(rootSelector) {
    return await this.page.evaluate((selector) => {
      const root = document.querySelector(selector);
      if (!root) return null;
      const findChart = (vnode, depth) => {
        if (!vnode || depth > 80) return null;
        const inst = vnode.component;
        if (inst) {
          const chart = inst.setupState?.chart;
          if (chart?.getDom && root.contains(chart.getDom())) return chart;
          const nested = findChart(inst.subTree, depth + 1);
          if (nested) return nested;
        }
        const children = [...(Array.isArray(vnode.children) ? vnode.children : []), ...(vnode.dynamicChildren || [])];
        for (const child of children) {
          if (child && typeof child === 'object') {
            const found = findChart(child, depth + 1);
            if (found) return found;
          }
        }
        return null;
      };
      const chart = findChart(document.querySelector('#app')?._vnode, 0);
      const series = chart?.getModel?.()?.getSeriesByIndex(0);
      const data = series?.getData?.();
      if (!data || !data.count()) return null;
      const points = [];
      const names = [];
      for (let i = 0; i < data.count(); i++) {
        names.push(data.getName(i));
        const layout = data.getItemLayout(i);
        const xy = Array.isArray(layout) ? layout : layout && [layout.x, layout.y];
        if (xy && series.coordinateSystem) points.push(series.coordinateSystem.dataToPoint(xy));
      }
      let pixelSpan = 0;
      for (const a of points) {
        for (const b of points) pixelSpan = Math.max(pixelSpan, Math.hypot(a[0] - b[0], a[1] - b[1]));
      }
      const option = chart.getOption();
      const xAxis = option.xAxis?.[0];
      return {
        type: series.subType,
        names,
        links: (option.series?.[0]?.links || []).map((link) => `${link.source}->${link.target}`),
        pixelSpan,
        xMin: xAxis?.min ?? null,
        xMax: xAxis?.max ?? null,
      };
    }, rootSelector);
  }

  /** Resolves with the chart once two reads a moment apart agree, so a start-up animation is not taken as the baseline. */
  async waitForSettledChart(rootSelector) {
    let previous = null;
    let settled = null;
    await expect(async () => {
      const current = await this.readRenderedChart(rootSelector);
      expect(current, `the chart under ${rootSelector} must have laid out data`).not.toBeNull();
      const same = JSON.stringify(current) === JSON.stringify(previous);
      previous = current;
      expect(same, 'the chart must stop moving').toBe(true);
      settled = current;
    }).toPass({ timeout: 30000, intervals: [500] });
    return settled;
  }

  async clickChartZoomControl(prefix, kind) {
    await this.page.locator(`[data-test="${prefix}-${kind}"]`).click();
  }

  async expectNodeChartZoomCycle(rootSelector, prefix) {
    const baseline = await this.waitForSettledChart(rootSelector);
    expect(baseline.pixelSpan, 'the chart needs at least two separated nodes to measure scale').toBeGreaterThan(0);
    const span = async () => (await this.readRenderedChart(rootSelector))?.pixelSpan ?? 0;

    await this.clickChartZoomControl(prefix, 'zoom-in');
    await expect.poll(span, { timeout: 10000, message: 'zoom in must enlarge the rendered graph' })
      .toBeGreaterThan(baseline.pixelSpan * 1.1);

    await this.clickChartZoomControl(prefix, 'zoom-out');
    await this.clickChartZoomControl(prefix, 'zoom-out');
    await expect.poll(span, { timeout: 10000, message: 'zoom out must shrink the rendered graph below its first size' })
      .toBeLessThan(baseline.pixelSpan * 0.9);

    await this.clickChartZoomControl(prefix, 'fit-screen');
    await expect.poll(async () => Math.abs((await span()) - baseline.pixelSpan), {
      timeout: 15000,
      message: 'fit must restore the first rendered size',
    }).toBeLessThan(baseline.pixelSpan * 0.02);
  }

  async getFlameRulerLabels() {
    return await this.page.locator(this.flameGraphRulerLabel).allInnerTexts();
  }

  async getFlameVisibleRange() {
    const chart = await this.readRenderedChart(this.flameGraphChartScroll);
    return chart.xMax - chart.xMin;
  }

  async openTraceGraphView(view) {
    expect(await this.openTraceDetailsTab('map'), 'the Trace Graph tab must exist').toBe(true);
    const toggle = this.page.locator(`[data-test="trace-graph-${view}-view-btn"]`);
    await toggle.click();
    await expect(toggle).toHaveAttribute('data-state', 'on');
    await expect(this.page.locator(this.traceGraphChart)).toBeVisible({ timeout: 30000 });
  }

  async expectSidebarAttributeValue(field, value) {
    await this.page.locator(this.sidebarAttributesTab).filter({ visible: true }).first().click();
    const toggle = this.page.locator(this.sidebarAttributesViewTable).filter({ visible: true }).first();
    await toggle.click();
    await expect(toggle).toHaveAttribute('data-state', 'on');
    const fieldCell = this.page.locator(this.sidebarAttributeFieldCell, { hasText: new RegExp(`^\\s*${field}\\s*$`) });
    const row = this.page.locator(`${this.sidebarAttributesTable} ${this.sidebarAttributeRow}`).filter({ has: fieldCell }).first();
    await expect(row).toContainText(value, { timeout: 15000 });
  }

  /** The ingest window is only 5 hours, so the user's timezone is what puts midnight between two recent spans; call before the page loads. */
  async pinTimezoneWithMidnightBefore(ms) {
    const utcHour = new Date(ms).getUTCHours();
    const offsetHours = utcHour <= 12 ? -utcHour : 24 - utcHour;
    const zone = offsetHours === 0 ? 'Etc/UTC' : `Etc/GMT${offsetHours > 0 ? '-' : '+'}${Math.abs(offsetHours)}`;
    await this.page.addInitScript((tz) => localStorage.setItem('timezone', tz), zone);
    return { zone, offsetHours };
  }

  /** `ms` as the list prints it, to the second, in a whole-hour zone `offsetHours` from UTC. */
  formatInZoneOffset(ms, offsetHours) {
    return new Date(ms + offsetHours * 60 * 60 * 1000).toISOString().slice(0, 19).replace('T', ' ');
  }

  async getResultTimestamps() {
    return await this.page.locator(`${this.searchResultList} ${this.traceRowTimestamp}`).allInnerTexts();
  }

  async expectResultRowCount(count) {
    await expect(this.page.locator(`${this.searchResultList} ${this.traceRowTimestamp}`)).toHaveCount(count, { timeout: 60000 });
  }

  /** Per-node box and text geometry; the text's painted edge is cut at the label only when the label really clips its overflow. */
  async measureDagNodeLabels() {
    return await this.page.locator(this.dagNodeLabel).evaluateAll((labels) => labels.map((label) => {
      const style = getComputedStyle(label);
      const box = label.parentElement.getBoundingClientRect();
      const rect = label.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(label);
      const text = range.getBoundingClientRect();
      const clipped = style.overflowX !== 'visible';
      return {
        text: label.textContent.trim(),
        fullTextWidth: text.width,
        labelWidth: rect.width,
        textOverflow: style.textOverflow,
        paintedLeft: clipped ? Math.max(text.left, rect.left) : text.left,
        paintedRight: clipped ? Math.min(text.right, rect.right) : text.right,
        paintedTop: clipped ? Math.max(text.top, rect.top) : text.top,
        paintedBottom: clipped ? Math.min(text.bottom, rect.bottom) : text.bottom,
        boxLeft: box.left,
        boxRight: box.right,
        boxTop: box.top,
        boxBottom: box.bottom,
      };
    }));
  }

  /** Discovery takes minutes, so the `_correlate` answer is fixed; callers prove how the UI uses it, not what the endpoint returns. */
  async stubSpanCorrelation({ serviceName, logStreams }) {
    await this.page.route('**/service_streams/_correlate', (route) =>
      route.fulfill({
        json: {
          service_name: serviceName,
          matched_dimensions: { service: serviceName },
          additional_dimensions: {},
          related_streams: { logs: logStreams, traces: [], metrics: [], profiles: [] },
        },
      }),
    );
  }

  async clickSpanViewLogs(spanId) {
    const row = this.page.locator(`[data-test="trace-tree-span-operation-name-container-${spanId}"]`);
    await row.waitFor({ state: 'visible', timeout: 30000 });
    // The action is revealed on hover, the way a user reaches it.
    await row.hover();
    await this.page.locator(`[data-test="trace-tree-span-view-logs-btn-${spanId}"]`).first().click();
  }

  async expectTraceTreeHasSpans() {
    await expect(this.page.locator('[data-test^="trace-tree-span-operation-name-container-"]').first()).toBeVisible({ timeout: 30000 });
  }

  async expectSpanNoLogsNotice(message) {
    const notice = this.page.locator('[data-test="traces-span-drawer-no-logs-notice"]');
    await expect(notice).toBeVisible({ timeout: 30000 });
    await expect(notice).toContainText(message);
  }

  // ===== SQL MODE =====

  getSqlModePinnedSwitch() {
    return this.page.locator('[data-test="traces-search-bar-sql-mode-pinned-btn"] [role="switch"]');
  }

  // SQL Mode is unpinned by default, so it is toggled from the More menu unless the user pinned it.
  async toggleSqlModeFromToolbar() {
    const pinned = this.page.locator('[data-test="traces-search-bar-sql-mode-pinned-btn"]');
    if (await pinned.isVisible()) {
      await pinned.click();
      return;
    }
    await this.page.locator(this.moreMenuButton).click();
    await this.page.locator(this.sqlModeSwitch).click();
    await this.closeMoreMenuKeepingToasts();
  }

  async expectSqlMode(on) {
    const pinned = this.page.locator('[data-test="traces-search-bar-sql-mode-pinned-btn"]');
    if (await pinned.isVisible()) {
      await expect(this.getSqlModePinnedSwitch()).toHaveAttribute('aria-checked', String(on), {
        timeout: 10000,
      });
      return;
    }
    await this.page.locator(this.moreMenuButton).click();
    await expect(this.page.locator(this.sqlModeSwitch))
      .toHaveAttribute('aria-checked', String(on), { timeout: 10000 });
    await this.closeMoreMenuKeepingToasts();
  }

  // Monaco auto-closes quotes and brackets on typed input, so SQL is set through its API.
  async setQueryEditorValue(text) {
    await expect(this.page.locator(this.queryEditor)).toBeVisible({ timeout: 10000 });
    await expect
      .poll(() => this.page.evaluate(() => !!(/** @type {any} */ (window)).monaco?.editor), {
        timeout: 10000,
      })
      .toBe(true);
    await this.page.evaluate((value) => {
      const editors = /** @type {any} */ (window).monaco.editor.getEditors();
      const target =
        editors.find((e) => e.getDomNode?.()?.closest('#traces-query-editor')) || editors[0];
      target.setValue(value);
    }, text);
    await this.expectQueryEditorValue(text);
    // The app reads the editor after a 100 ms debounce that only a text blur flushes, and its state has no DOM signal in production builds.
    await this.page.waitForTimeout(400);
  }

  async expectQueryEditorValue(text) {
    await expect.poll(() => this.getQueryEditorContent(), { timeout: 10000 }).toBe(text);
  }

  getSqlModeConfirmDialog() {
    return this.page.locator('[data-test="confirm-dialog-provider"]');
  }

  getSqlResultTable() {
    return this.page.locator('[data-test="traces-sql-result-table"]');
  }

  getSqlResultFirstCell() {
    return this.getSqlResultTable().locator('[data-test^="o2-table-row-"]').first().locator('td').first();
  }

  // The caption lives in the tooltip of the info icon after the Rate chart title.
  async openRedRateCaption() {
    await this.page.locator('[data-test="traces-red-caption-info-rate"]').hover({ timeout: 20000 });
    return this.page.locator('[data-test="traces-red-caption-rate"]');
  }

  getRedMetricsDashboard() {
    return this.page.locator('[data-test="traces-metrics-dashboard"]');
  }

  getSqlResultCap() {
    return this.page.locator('[data-test="traces-sql-result-cap"]');
  }

  async openFirstSqlResultRow() {
    await this.getSqlResultTable().locator('[data-test^="o2-table-row-"]').first().click();
  }

  getSqlAwaitingRun() {
    return this.page.locator('[data-test="traces-sql-awaiting-run"]');
  }

  /** The card a Run shows for a SELECT typed in the Traces view filter. */
  getStatementInTracesCard() {
    return this.page.locator('[data-test="traces-statement-in-traces"]');
  }

  getSidebarValueRows(field) {
    return this.page.locator(`[data-test^="logs-search-subfield-add-${field}-"]`);
  }

  // Ticks or unticks a sidebar value of an expanded field, by row index or by value, and returns its value.
  async toggleSidebarValue(field, indexOrValue) {
    const row =
      typeof indexOrValue === 'number'
        ? this.getSidebarValueRows(field).nth(indexOrValue)
        : this.page.locator(`[data-test="logs-search-subfield-add-${field}-${indexOrValue}"]`);
    await expect(row).toBeVisible({ timeout: 15000 });
    const dataTest = (await row.getAttribute('data-test')) ?? '';
    await row.getByRole('checkbox').click();
    return dataTest.replace(`logs-search-subfield-add-${field}-`, '');
  }

  // Counts search requests sent while `action` runs, until `settled` sees the page at rest and 1.5 s after.
  async countSearchStreams(action, settled) {
    let searches = 0;
    const onRequest = (request) => {
      if (this.isTracesSearchRequest(request)) searches++;
    };
    this.page.on('request', onRequest);
    try {
      await action();
      await settled();
      // A search the action set off can start after the prompt shows, so counting goes on a little longer.
      await this.page.waitForTimeout(1500);
    } finally {
      this.page.off('request', onRequest);
    }
    return searches;
  }

  async openStatementInSpans() {
    await this.getStatementInTracesCard().getByRole('button').click();
  }

  getToastMessage(text) {
    return this.page.locator('[data-test="o-toast-message"]', { hasText: text });
  }

  async clickToastAction(label) {
    await this.page.locator('[data-test="o-toast-action-btn"]', { hasText: label }).click();
  }

  getTraceResultRows() {
    return this.page.locator(this.searchResultItem);
  }

  getSqlErrorState() {
    return this.page.locator('[data-test="traces-sql-error-state"]');
  }

  getSqlSuggestionFixCard() {
    return this.page.locator('[data-test="traces-sql-fix-suggestion-card"]');
  }

  // ===== SCOPE SWITCH (results bar; the e2e viewport is wide enough for the switch) =====

  getScopeSelect() {
    return this.page.locator('[data-test="traces-scope-switch"]');
  }

  getScopeValue() {
    return this.page.locator('[data-test^="traces-scope-option-"][data-state="on"]');
  }

  // scope: all | root | entrypoint
  async pickScope(scope) {
    await this.page.locator(`[data-test="traces-scope-option-${scope}"]`).click();
  }

  getListHeaderCell(columnId) {
    return this.page.locator(`${this.searchResultList} [data-test="o2-table-th-${columnId}"]`);
  }

  // ===== GROUP BY AND GROUPS TABLE =====

  getGroupBySelect() {
    return this.page.locator('[data-test="traces-group-by-chip-trigger"]');
  }

  // "Group by" when ungrouped, "Grouped by <field> · N groups" when grouped
  getGroupByValue() {
    return this.page.locator('[data-test="traces-group-by-chip-value"]');
  }

  // field: a stream field name, or null to clear Group by
  async pickGroupBy(field) {
    if (field === null) {
      await this.page.locator('[data-test="traces-group-by-clear"]').click();
      return;
    }
    await this.getGroupBySelect().click();
    await this.page.locator('[data-test="traces-group-by-chip-search"]').fill(field);
    await this.page
      .locator(`[data-test="traces-group-by-chip-option"][data-test-value="${field}"]`)
      .click();
  }

  getGroupsTable() {
    return this.page.locator('[data-test="traces-groups"]');
  }

  getSearchResultList() {
    return this.page.locator(this.searchResultList);
  }

  getResultPagination() {
    return this.page.locator('[data-test="traces-search-result-pagination"]');
  }

  getGroupsValues() {
    return this.page.locator('[data-test="traces-groups"] [data-test="traces-groups-value"]');
  }

  getGroupsRowByValue(value) {
    return this.page
      .locator('[data-test="traces-groups"] tr[data-test^="o2-table-row-"]')
      .filter({ has: this.page.locator('[data-test="traces-groups-value"]', { hasText: value }) })
      .first();
  }

  async openGroupsRowMenu(value) {
    await this.getGroupsRowByValue(value)
      .locator('td[data-test="o2-table-cell-spans"]')
      .click({ button: 'right' });
  }

  getGroupsMenuItem(item) {
    // item: include-term | exclude-term | open-traces
    return this.page.locator(`[data-test="traces-groups-context-${item}"]`);
  }

  // ===== QUERY FAILURE NOTICES =====

  // Starts a run without waiting, so a test can hold or watch the routed answer.
  async clickRunQuery() {
    await this.page.locator(this.refreshButton).click();
  }

  // A direct link skips the nav rail, whose hover flyout can cover the stream picker.
  async openSpansTab(streamName, period = '15m') {
    await this.page.goto(
      `${process.env.ZO_BASE_URL}/web/traces?org_identifier=${orgId()}&stream=${encodeURIComponent(streamName)}&period=${period}&tab=spans`,
    );
    // A cold dev server can take longer than the 10 s toggle check to mount the page.
    await expect(this.page.locator(this.queryEditor)).toBeVisible({ timeout: 30000 });
    await this.expectSpansModeActive();
    await expect(this.page.locator('[data-test="log-search-index-list-select-stream-trigger"]')).toHaveAttribute(
      'data-test-selected-value',
      streamName,
      { timeout: 20000 },
    );
    this.sqlModeOn = false;
  }

  // A null range keeps the picker as it is.
  async runSqlQuery(sql, range = '1h') {
    if (!this.sqlModeOn) {
      await this.toggleSqlModeFromToolbar();
      await this.expectSqlMode(true);
      this.sqlModeOn = true;
    }
    await this.setQueryEditorValue(sql);
    if (range) await this.setTimeRange(range);
    await this.clickRunQuery();
  }

  getDateTimeButton() {
    return this.page.locator(this.dateTimeDropdown);
  }

  getNoEventsQueryError() {
    return this.page.locator('[data-test="traces-no-events-query-error"]');
  }

  getNoEventsState() {
    return this.page.locator('[data-test="traces-no-events-state"]');
  }

  getFunctionErrorStrip() {
    return this.page.locator('[data-test="traces-search-result-function-error"]');
  }

  getFunctionErrorToggle() {
    return this.page.locator('[data-test="traces-function-error-toggle"]');
  }

  getSqlPartialIcon() {
    return this.page.locator('[data-test="traces-sql-partial-icon"]');
  }

  getSearchErrorMessage() {
    return this.page.locator(this.errorMessage);
  }

  getSearchErrorAlert() {
    return this.page.locator('[data-test="traces-search-error-alert"]');
  }

  getQueryErrorTitle() {
    return this.page.locator('[data-test="query-error-title"]');
  }

  getLastHourFixCard() {
    return this.page.locator('[data-test="traces-sql-fix-last-hour-card"]');
  }

  getSectionHeader() {
    return this.page.locator('[data-test="traces-section-header"]');
  }

  getCountUnavailableNote() {
    return this.page.locator('[data-test="traces-count-unavailable-note"]');
  }

  getPaginationPage(pageNumber) {
    return this.page.locator(`[data-test="traces-search-result-pagination-page-${pageNumber}"]`);
  }

  // The app-wide polite live region that speaks "N rows found" after a run.
  getRegionAnnouncer() {
    return this.page.locator('[data-test="region-announcer"]');
  }

  getQueryErrorTroubleshootDoor() {
    return this.page.locator('[data-test="ai-entry-query-error-troubleshoot"]');
  }
}
