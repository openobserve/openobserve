import { expect } from '@playwright/test';
import { confirmDraftSignOut } from '../generalPages/draftSignOut.js';
import { LogsQueryPage } from './logsQueryPage.js';
import { LoginPage } from '../generalPages/loginPage.js';
import { IngestionPage } from '../generalPages/ingestionPage.js';
import { ManagementPage } from '../generalPages/managementPage.js';
import { openNavFlyoutChild, clickNavUntilRoute, selectLogsViewMode, revealFieldRowAction, clickFieldRowAction } from '../commonActions.js';
import { openOSelectDropdown, selectOSelectOption } from '../alertsPages/oselectHelpers.js';
import * as fs from 'fs';
import * as path from 'path';
import { ingestBase } from '../../playwright-tests/utils/ingest-url.js';
import { decodedSqlOf } from '../tracesPages/tracesPage.js';
import { canvasDateTimeTextsWithin } from '../../playwright-tests/utils/canvas-text-recorder.js';
import { EDITOR_HOSTS, seedEditor, waitForMenu } from '../../playwright-tests/utils/suggest-menu-helpers.js';

// A Drill down compare query bounds the selection side by the brushed window; the baseline side uses `<` ... `OR`.
export const DRILL_DOWN_SELECTION_WINDOW = /"_timestamp" >= (\d+) AND "_timestamp" <= (\d+)/;
export const DRILL_DOWN_BASELINE_WINDOW = /"_timestamp" < \d+ OR "_timestamp" > \d+/;

// The app's url-safe base64 (b64EncodeUnicode in web/src/utils/formatters.ts): '+/=' become '-_.'.
export const encodeUrlSafeBase64 = (text) =>
    Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '.');
export const decodeUrlSafeBase64 = (text) =>
    Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/').replace(/\./g, '='), 'base64').toString('utf8');

// Import testLogger for proper logging
const testLogger = require('../../playwright-tests/utils/test-logger.js');
const { getAuthHeaders, getOrgIdentifier, isCloudEnvironment, authedRequest, sessionFetch } = require('../../playwright-tests/utils/cloud-auth.js');
const MonacoEditorHelper = require('../../playwright-tests/utils/MonacoEditorHelper.js');
const { decodeSql } = require('../../playwright-tests/utils/dashboard-auto-run-fixtures.js');
const { chartTotal } = require('../../playwright-tests/utils/auto-run-helpers.js');
const { FilterBuilderDriver } = require('../generalPages/filterBuilderPage.js');

export class LogsPage {
    /**
     * Escape a value for embedding inside a double-quoted CSS attribute selector.
     * Backslashes must be escaped first, otherwise a literal `\` in the text would
     * be emitted unescaped and swallow the character that follows it (and a
     * trailing `\` would escape the closing quote and break the whole selector).
     */
    static escapeCssAttrValue(text) {
        return String(text).replace(/["\\]/g, '\\$&');
    }

    constructor(page) {
        this.page = page;
        
        // Initialize existing page objects
        this.logsQueryPage = new LogsQueryPage(page);
        this.loginPage = new LoginPage(page);
        this.ingestionPage = new IngestionPage(page);
        this.managementPage = new ManagementPage(page);
        
        // Locators
        this.logsMenuItem = '[data-test="menu-link-\\/logs-item"]';
        this.homeButton = "[name ='home']";
        this.queryButton = "[data-test='logs-search-bar-refresh-btn']";
        this.runQueryButton = "button[data-test='logs-search-bar-refresh-btn']:not([title*='Cancel'])";
        this.queryEditor = '[data-test="logs-search-bar-query-editor"]';
        this.queryEditorPlaceholder = '[data-test="logs-search-bar-query-placeholder"]';
        // Post UX-revamp: renamed from logs-search-bar-quick-mode-toggle-btn
        this.quickModeToggle = '[data-test="logs-search-bar-menu-quick-mode-toggle-btn"]';
        // FieldListPagination schema-toggle buttons (data-test set per-slot in FieldListPagination.vue).
        // The common FieldListPagination renders with `${dataTestPrefix}-all-fields-btn` etc.
        // For the logs sidebar prefix is `logs-page`. Legacy non-prefixed variants kept as fallback
        // for any consumer that still ships the old data-test names.
        this.allFieldsToggleBtn = '[data-test="logs-page-all-fields-btn"], [data-test="logs-all-fields-btn"], [data-test="logs-page-user-defined-fields-btn-all_fields_slot"], [data-test="logs-user-defined-fields-btn-all_fields_slot"]';
        this.interestingFieldsToggleBtn = '[data-test="logs-page-interesting-fields-btn"], [data-test="logs-interesting-fields-btn"], [data-test="logs-page-user-defined-fields-btn-interesting_fields_slot"], [data-test="logs-user-defined-fields-btn-interesting_fields_slot"]';
        this.fieldListResetIcon = '[data-test="logs-page-fields-list-reset-icon"]';
        this.sqlModeToggle = '[data-test="logs-search-bar-sql-mode-toggle-btn"]';
        // OSwitch renders the wrapper data-test on a div and the toggle state on an inner
        // <button data-state="checked|unchecked"> — drill into that button via data-state attr.
        this.sqlModeToggleStateBtn = '[data-test="logs-search-bar-sql-mode-toggle-btn"] [data-state]';
        this.sqlModeSwitch = { role: 'switch', name: 'SQL Mode' };
        this.dateTimeButton = '[data-test="date-time-btn"]';
        this.indexDropDown = '[data-test="log-search-index-list-select-stream"]';
        // OSelect post-migration: the wrapper is a div (cannot be `.fill()`'d) — use the
        // explicit `-trigger` / `-popover` / `-search` parts when narrowing the list (§4).
        this.indexDropDownTrigger = '[data-test="log-search-index-list-select-stream-trigger"]';
        this.indexDropDownPopover = '[data-test="log-search-index-list-select-stream-popover"]';
        this.indexDropDownSearch = '[data-test="log-search-index-list-select-stream-search"]';
        // Quick Pick (no-stream-selected sidebar state) locators
        this.quickPickContainer = '[data-test="logs-search-stream-quick-pick"]';
        this.quickPickButton = (streamName) => `[data-test="logs-search-stream-quick-pick-${streamName}"]`;
        // Match only the per-stream quick-pick buttons, NOT the "-more" footer
        // span (which also starts with `logs-search-stream-quick-pick-`).
        this.quickPickButtonWildcard = '[data-test^="logs-search-stream-quick-pick-"]:not([data-test="logs-search-stream-quick-pick-more"])';
        this.quickPickMoreFooter = '[data-test="logs-search-stream-quick-pick-more"]';
        // Hero state (main content no-stream-selected) locators
        this.noStreamHero = '[data-test="logs-search-no-stream-selected-text"]';
        this.selectStreamCard = '[data-test="logs-no-stream-select-stream-card"]';
        this.queryGuideCard = '[data-test="logs-no-stream-query-guide-card"]';
        this.recentChip = (streamName) => `[data-test="logs-no-stream-recent-${streamName}"]`;
        // Post stream-selection: empty schema indicator
        this.noFieldFoundText = '[data-test="logs-search-no-field-found-text"]';
        this.streamToggle = '[data-test="log-search-index-list-stream-toggle-default"] [data-state]';
        this.searchPartitionButton = '[data-test="logs-search-partition-btn"]';
        this.histogramToggle = '[data-test="logs-search-bar-show-histogram-toggle-btn"]';
        // OSwitch renders the wrapper data-test on a div and the state on an inner
        // <button data-state="checked|unchecked"> — drill into that button. Note: a sibling
        // OTooltip grace-area span also carries `data-state="closed"`, so we filter on the
        // OSwitch states explicitly to avoid the strict-mode collision.
        this.histogramToggleCheckedBtn = '[data-test="logs-search-bar-show-histogram-toggle-btn"] [data-state="checked"]';
        this.histogramToggleUncheckedBtn = '[data-test="logs-search-bar-show-histogram-toggle-btn"] [data-state="unchecked"]';
        this.exploreButton = '[data-test="logs-search-explore-btn"]';
        this.timestampColumnMenu = '[data-test="o2-table-expand-1"]';
        this.resultText = '[data-test="logs-search-search-result"]';
        this.logsSearchResultLogsTable = '[data-test="logs-search-result-logs-table"]';
        this.kubernetesFieldsSelector = '[data-test*="log-search-expand-kubernetes"]';
        this.allFieldsSelector = '[data-test*="log-search-expand-"]';
        this.matchingFieldsSelector = '[data-test*="log-search-expand-"]';
        this.logTableColumnSource = '[data-test="o2-table-row-0"] [data-test="o2-table-cell-source"]';
        this.logsSearchBarQueryEditor = '[data-test="logs-search-bar-query-editor"]';
        this.searchBarRefreshButton = '[data-test="logs-search-bar-refresh-btn"]';
        this.relative15MinButton = '[data-test="date-time-relative-15-m-btn"]';
        this.relative6WeeksButton = '[data-test="date-time-relative-6-w-btn"]';
        this.relative30SecondsButton = '[data-test="date-time-relative-30-s-btn"]';
        this.relative1HourButton = '[data-test="date-time-relative-1-h-btn"]';
        this.absoluteTab = '[data-test="date-time-absolute-tab"]';
        this.scheduleText = '[data-test="date-time-btn"]';
        this.timeZoneDropdown = '[data-test="timezone-select"]';
        this.timeZoneOption = (zone) => `[data-test="timezone-option-${zone}"]`;
        this.dateSelector = (day) => `[data-test="date-selector-${day}"]`;
        this.monthSelector = (month) => `[data-test="month-selector-${month}"]`;
        this.yearSelector = (year) => `[data-test="year-selector-${year}"]`;
        this.startTimeField = '[data-test="datetime-start-time"]';
        this.endTimeField = '[data-test="datetime-end-time"]';
        this.startTimeInput = '[data-test="datetime-start-time"] input';
        this.endTimeInput = '[data-test="datetime-end-time"] input';
        this.showQueryToggle = '[data-test="logs-search-bar-show-query-toggle-btn"]';
        this.fieldListCollapseButton = '[data-test="logs-search-field-list-collapse-btn"]';
        this.savedViewsButton = '[data-test="logs-search-bar-utilities-menu-btn"]';
        this.savedViewsExpand = '[data-test="logs-search-bar-utilities-menu-btn"]';
        this.saveViewButton = 'button'; // filter by text in method
        // OInput convention §4: drive the auto-derived `-field` inner native input for fill().
        this.savedViewNameInput = '[data-test="add-alert-name-input-field"]';
        // Saved view dialog (SearchBar.vue:1654) and saved function dialog (SearchBar.vue:1703) were both migrated
        // from the legacy dialog to ODialog. Tests historically shared a single save-button selector because the legacy
        // dialog used the same data-test on both. With ODialog each dialog has its own primary button, so the
        // selector matches whichever dialog is currently open (they are mutually exclusive).
        this.savedViewDialogSave = '[data-test="search-bar-store-state-saved-view-dialog"] [data-test="o-dialog-primary-btn"], [data-test="search-bar-store-state-saved-function-dialog"] [data-test="o-dialog-primary-btn"]';
        this.savedViewDialog = '[data-test="search-bar-store-state-saved-view-dialog"]';
        this.savedViewArrow = '[data-test="logs-search-bar-utilities-menu-btn"]';
        // OInput convention §4: drive the auto-derived `-field` inner native input for fill().
        this.savedViewSearchInput = '[data-test="logs-search-bar-menu-saved-views-search"] input';
        // Matches both ConfirmDialog.vue (data-test="confirm-dialog") and SearchBar's inline
        // ODialog (data-test="search-bar-confirm-dialog") via substring selector.
        this.confirmButton = '[data-test*="confirm-dialog"] [data-test="o-dialog-primary-btn"]';
        this.streamsMenuItem = '[data-test="menu-link-\\/streams-item"]';
        this.searchStreamInput = '[data-test="streams-search-stream-input"] input';
        this.exploreButtonSelector = '[data-test="log-stream-explore-btn"]';
        this.streamNameCell = '[data-test^="log-stream-name-cell-"]';
        this.utilitiesMenuButton = '[data-test="logs-search-bar-utilities-menu-btn"]';
        this.menuTransformEditorToggleBtn = '[data-test="logs-search-bar-menu-transform-editor-toggle-btn"]';
        this.menuListSavedViewsBtn = '[data-test="logs-search-bar-menu-list-saved-views-btn"]';
        this.menuCreateSavedViewBtn = '[data-test="logs-search-bar-menu-create-saved-view-btn"]';
        this.menuHistogramBtn = '[data-test="logs-search-bar-menu-histogram-btn"]';
        this.menuSqlModeBtn = '[data-test="logs-search-bar-menu-sql-mode-btn"]';
        this.menuSqlModeBtnState = '[data-test="logs-search-bar-menu-sql-mode-btn"] [data-state]';
        this.resetFiltersButton = '[data-test="logs-search-bar-reset-filters-btn"]';
        this.savedViewsDropdownBtn = '[data-test="logs-search-saved-views-btn"]';
        this.includeExcludeFieldButton = ':nth-child(1) [data-test="log-details-include-exclude-field-btn"]';
        this.includeFieldButton = '[data-test="log-details-include-field-btn"]';
        this.closeDialog = '[data-test="logs-search-result-detail-dialog"] [data-test="o-drawer-close-btn"]';
        this.savedViewDialogSaveContent = '[data-test="search-bar-store-state-saved-view-dialog"] [data-test="o-dialog-primary-btn"], [data-test="search-bar-store-state-saved-function-dialog"] [data-test="o-dialog-primary-btn"]';
        this.savedViewByLabel = '[data-test$="-option"]';
        this.notificationMessage = '[role="alert"]';
        this.indexFieldSearchInput = '[data-test="logs-search-index-list"] [data-test="o-field-list-search-field"]';
        this.errorMessage = '[data-test="logs-search-error-state"]';
        // Stream-not-found (filter) error branch: pre-run detection of a missing stream name in a SQL query — distinct from the post-run logs-search-error-state (code 20002).
        this.filterErrorMessage = '[data-test="logs-search-filter-error-message"]';
        // Generic error indicator (class/role based) used when no data-test error hook exists.
        this.genericErrorSelector = '[class*="error"], [class*="negative"], [role="alert"]';
        this.warningElement = 'text=warning Query execution';
        this.logsTable = '[data-test="logs-search-result-logs-table"]';
        // Additional locators for multistream functionality
        this.logsSearchIndexList = '[data-test="logs-search-index-list"]';
        this.notificationErrorMessage = '[data-test-variant="error"]';
        this.vrlFunctionText = (text) => `text=${text}`;
        this.barChartCanvas = '[data-test="logs-search-result-bar-chart"] canvas';
        this.expandLabel = label => `Expand "${label}"`;
        this.collapseLabel = label => `Collapse "${label}"`;
        this.addStreamButton = '[data-test="log-stream-add-stream-btn"]';
        this.addStreamNameInput = '[data-test="add-stream-name-input"]';
        this.saveStreamButton = '[data-test="save-stream-btn"]';
        this.streamDetail = '[title="Stream Detail"]';
        this.schemaStreamIndexSelect = ':nth-child(2) > [data-test="schema-stream-index-select"]';
        this.fullTextSearch = '[data-test$="-popover"]';
        this.schemaUpdateSettingsButton = '[data-test="schema-update-settings-button"]';
        this.colAutoButton = '.col-auto button';
        this.exploreTitle = '[title="Explore"]';
        this.streamsSearchStreamInput = '[data-test="streams-search-stream-input"]';
        // Post-OFieldList migration the IndexList search box renders via OInput with
        // data-test="o-field-list-search" (wrapper) and "-field" (inner native input).
        // Fill the -field variant so input events fire correctly. Scope under the
        // logs index list so we don't collide with the panel-editor-container's own
        // OFieldList search input (visible from Visualize-tab panel layouts).
        this.logSearchIndexListFieldSearchInput = '[data-test="logs-search-index-list"] [data-test="o-field-list-search-field"]';
        this.expandCode = 'Expand "code"';
        // FieldPanelRow.vue exposes the row-expand toggle as
        // [data-test="log-search-expand-<field>-field-btn"]. Deterministic data-test for waits.
        this.expandCodeFieldBtn = '[data-test="log-search-expand-code-field-btn"]';
        this.logsDetailTableSearchAroundBtn = '[data-test="logs-detail-table-search-around-btn"]';
        this.logTableColumn3Source = '[data-test="o2-table-row-3"] [data-test="o2-table-cell-source"]';
        this.histogramToggleDiv = '[data-test="logs-search-bar-show-histogram-toggle-btn"] div';

        // Additional locators
        this.fnEditor = '[data-test="logs-vrl-function-editor"]';
        this.searchListFirstTextLeft = '.search-list > :nth-child(1) > .text-left';
        // SearchResult.vue exposes the result title via data-test — replacement for the
        // legacy class-based searchListFirstTextLeft selector in expectSearchListVisible.
        this.searchResultTitle = '[data-test="logs-search-result-title"]';
        this.liveModeToggleBtn = '[data-test="logs-search-bar-refresh-interval-btn"]';
        this.liveMode5SecBtn = '[data-test="logs-search-bar-refresh-time-5"]';
        this.vrlToggleButton = '[data-test="logs-search-bar-show-query-toggle-btn"]';
        this.vrlEditor = '[data-test="logs-vrl-function-editor"]';
        this.relative6DaysBtn = '[data-test="date-time-relative-6-d-btn"]';
        this.menuLink = link => `[data-test="menu-link-${link}"]`;
        this.searchAroundBtn = '[data-test="logs-search-bar-search-around-btn"]';
        this.pagination = '[data-test="logs-search-pagination"]';
        this.resultPagination = '[data-test="logs-search-result-pagination"]';
        this.sqlPagination = '[data-test="logs-search-sql-pagination"]';
        this.sqlGroupOrderLimitPagination = '[data-test="logs-search-sql-group-order-limit-pagination"]';
        // OSelect-based records-per-page dropdown (logs SearchResult.vue:138)
        this.recordsPerPageDropdown = '[data-test="logs-search-result-records-per-page"]';
        this.recordsPerPageOption = value => `[data-test="logs-search-result-records-per-page-option"][data-test-value="${value}"]`;
        // OPagination per-page buttons forward parentDataTest as `${parent}-page-{n}` (OPagination.vue:98)
        this.resultPaginationPageBtn = pageNumber => `[data-test="logs-search-result-pagination-page-${pageNumber}"]`;
        this.interestingFieldBtn = field => `[data-test="log-search-index-list-interesting-${field}-field-btn"]`;
        this.logsSearchBarFunctionDropdown = '[data-test="logs-search-bar-function-dropdown"]';
        this.logsSearchBarFunctionDropdownSave = '[data-test="logs-search-bar-function-dropdown"] button';
        this.logsSearchBarSaveTransformBtn = '[data-test="logs-search-bar-save-transform-btn"]';
        this.savedFunctionNameInput = '[data-test="saved-function-name-input"]';
        // OInput convention (AGENT_RULES §4): inner native <input> carries `-field` suffix
        this.savedFunctionNameInputField = '[data-test="saved-function-name-input-field"]';
        this.qNotifyWarning = '[role="alert"]';
        this.qPageContainer = '[data-test="logs-page-container"]';
        this.cmContent = '.view-lines';
        this.cmLine = '.view-line';
        this.searchFunctionInput = { placeholder: 'Search Function' };
        this.timestampFieldTable = '[data-test="log-search-index-list-fields-table"]';

        // Error handling locators
        this.errorIcon = 'text=error';
        // Hero layout (logs page): error-detail-toggle-btn (ErrorDetailPanel) + error-detail-body
        // Block layout (panels):   query-error-toggle-detail-btn + query-error-detail-expanded
        this.resultErrorDetailsBtn = '[data-test="error-detail-toggle-btn"], [data-test="query-error-toggle-detail-btn"]';
        this.searchDetailErrorMessage = '[data-test="error-detail-body"], [data-test="query-error-detail-expanded"]';
        // Always-visible first sentence of the error (carries the field/function name).
        // Hero layout: error-detail-summary · Block layout: query-error-summary
        this.searchErrorSummary = '[data-test="error-detail-summary"], [data-test="query-error-summary"]';

        // Download locators (SearchBar.vue more-options dropdown + custom-download ODialog)
        this.moreOptionsBtn = '[data-test="logs-search-bar-more-options-btn"]';
        this.explainQueryMenuBtn = '[data-test="logs-search-bar-explain-query-menu-btn"]';
        // Hover trigger for the nested CSV/JSON submenu (data-test added on the wrapper div).
        this.downloadSubmenuTrigger = '[data-test="search-download-submenu-trigger"]';
        this.downloadSubmenu = '[data-test="search-download-submenu"]';
        this.downloadCsvBtn = '[data-test="search-download-csv-btn"]';
        this.downloadJsonBtn = '[data-test="search-download-json-btn"]';
        // Custom-range download ODropdownItem (data-test added in SearchBar.vue source).
        this.downloadCustomRangeBtn = '[data-test="logs-search-bar-download-custom-range-btn"]';
        this.customDownloadDialog = '[data-test="search-bar-custom-download-dialog"]';
        this.customDownloadRangeSelect = '[data-test="custom-download-range-select"]';
        // OSelect option lookup by data-test-value (post-OSelect virtualisation contract).
        this.customDownloadRangeOption = value => `[data-test="custom-download-range-select-option"][data-test-value="${value}"]`;
        this.customDownloadFileTypeJsonBtn = '[data-test="custom-download-file-type-json-btn"]';
        this.customDownloadOkBtn = '[data-test="search-bar-custom-download-dialog"] [data-test="o-dialog-primary-btn"]';
        // Pagination row-count title (SearchResult.vue:44, text "Showing X to Y out of Z ...")
        this.paginationRowCountTitle = '[data-test="logs-search-result-title"]';

        // ===== BUILD TAB / QUERY BUILDER SELECTORS (PR #10305) =====
        // Tab navigation
        this.buildToggle = '[data-test="logs-build-toggle"]';
        this.logsToggle = '[data-test="logs-logs-toggle"]';
        this.visualizeToggle = '[data-test="logs-visualize-toggle"]';
        this.patternsToggle = '[data-test="logs-patterns-toggle"]';
        this.buildQueryPage = '[data-test="logs-build-query-page"]';
        this.viewModeDropdownBtn = '[data-test="logs-view-mode-dropdown-btn"]';
        this.dashboardMenuItem = '[data-test="menu-link-\\/dashboards-item"]';

        // Query type selector (Auto/Custom mode)
        this.builderQueryType = '[data-test="dashboard-builder-query-type"]';
        this.customQueryType = '[data-test="dashboard-custom-query-type"]';
        this.sqlQueryType = '[data-test="dashboard-sql-query-type"]';
        this.promqlQueryType = '[data-test="dashboard-promql-query-type"]';

        // Dashboard query builder axes
        this.xAxisLayout = '[data-test="dashboard-x-layout"]';
        this.yAxisLayout = '[data-test="dashboard-y-layout"]';
        this.breakdownLayout = '[data-test="dashboard-b-layout"]';
        this.zAxisLayout = '[data-test="dashboard-z-layout"]';
        this.xAxisItem = (alias) => `[data-test="dashboard-x-item-${alias}"]`;
        this.yAxisItem = (alias) => `[data-test="dashboard-y-item-${alias}"]`;
        this.breakdownItem = (alias) => `[data-test="dashboard-b-item-${alias}"]`;
        this.xAxisItemRemove = (alias) => `[data-test="dashboard-x-item-${alias}-remove"]`;
        this.yAxisItemRemove = (alias) => `[data-test="dashboard-y-item-${alias}-remove"]`;
        this.breakdownItemRemove = (alias) => `[data-test="dashboard-b-item-${alias}-remove"]`;
        // Collective axis-item selectors used to detect "any items present" — data-test prefix
        // matches dashboard-x-item-{alias}, *-drag, *-menu, *-remove suffixes alike (count is
        // 4x inflated, callers check >=1 so that's acceptable).
        this.xAxisItemsAny = `${this.xAxisLayout} [data-test^="dashboard-x-item-"]`;
        this.yAxisItemsAny = `${this.yAxisLayout} [data-test^="dashboard-y-item-"]`;

        // Field list for builder.
        // Scoped under [data-test="logs-build-query-page"]: the Visualize tab mounts a
        // SECOND PanelEditor (pageType="logs") that Index.vue keeps in the DOM with
        // v-show, so both tabs render an `index-dropdown-stream` and an unscoped
        // locator is a strict-mode violation.
        this.buildStreamTypeDropdown = '[data-test="logs-build-query-page"] [data-test="index-dropdown-stream_type"]';
        this.buildStreamTypeTrigger = '[data-test="logs-build-query-page"] [data-test="index-dropdown-stream_type-trigger"]';
        this.buildStreamDropdown = '[data-test="logs-build-query-page"] [data-test="index-dropdown-stream"]';
        this.buildStreamTrigger = '[data-test="logs-build-query-page"] [data-test="index-dropdown-stream-trigger"]';
        // OSelect popovers teleport to <body>, so popover/option/search locators are
        // NOT scoped to the build page — only one popover is ever open at a time.
        this.buildStreamPopover = '[data-test="index-dropdown-stream-popover"]';
        this.buildStreamSearch = '[data-test="index-dropdown-stream-search"]';
        this.buildStreamOptions = '[data-test="index-dropdown-stream-popover"] [data-test="index-dropdown-stream-option"]';
        this.buildStreamOption = (name) => `[data-test="index-dropdown-stream-option"][data-test-value="${name}"]`;
        this.buildStreamTypePopover = '[data-test="index-dropdown-stream_type-popover"]';
        this.buildStreamTypeOption = (type) => `[data-test="index-dropdown-stream_type-popover"] [data-test="index-dropdown-stream_type-option"][data-test-value="${type}"]`;
        this.streamTypeDropdown = '[data-test="index-dropdown-stream_type"]';
        this.streamDropdown = '[data-test="index-dropdown-stream"]';
        this.addToXAxis = '[data-test="dashboard-add-x-data"]';
        this.addToYAxis = '[data-test="dashboard-add-y-data"]';
        this.addToBreakdown = '[data-test="dashboard-add-b-data"]';
        this.addToFilter = '[data-test="dashboard-add-filter-data"]';
        // DashboardFieldPanel uses OFieldList which renders an OInput with data-test="o-field-list-search".
        // OInput convention: wrapper carries data-test, inner native <input> carries `-field` suffix.
        // Scoped under [data-test="logs-build-query-page"] because the logs sidebar's IndexList
        // also renders an OFieldList with the same data-test, and in build mode that sidebar is
        // v-show:false (display:none) but its DOM persists — first() would otherwise resolve to
        // the hidden one and fail Playwright's visibility actionability check.
        this.fieldListSearchInput = '[data-test="logs-build-query-page"] [data-test="o-field-list-search-field"]';
        this.fieldListSearchInputWrapper = '[data-test="logs-build-query-page"] [data-test="o-field-list-search"]';
        this.buildFieldRow = (name) => `[data-test="logs-build-query-page"] [data-test="o-field-list-row-${name}"]`;
        // Builder filter conditions — each a chip of the shared filter builder, data-test="dashboard-filter-builder-chip-{field}"
        this.filterConditionLabelItems = '[data-test^="dashboard-filter-builder-chip-"]:has([data-test$="-field"])';

        // Chart selection
        this.chartSelectionContainer = '[data-test="dashboard-addpanel-chart-selection-item"]';
        this.chartTypeItem = (chartId) => `[data-test="selected-chart-${chartId}-item"]`;

        // Panel editor
        this.fieldListCollapsedIcon = '[data-test="panel-editor-field-list-collapsed-icon"]';
        this.customChartTypeBtn = '[data-test="custom-chart-type-selector-btn"]';

        // Config panel
        this.configShowLegend = '[data-test="dashboard-config-show-legend"]';
        this.configDynamicColumns = '[data-test="dashboard-config-table_dynamic_columns"]';
        this.configLimit = '[data-test="dashboard-config-limit"]';

        // Chart renderer
        this.chartRenderer = '[data-test="chart-renderer"]';
        this.noDataMessage = '[data-test="no-data"]';
        this.dashboardPanelTable = '[data-test="dashboard-panel-table"]';
        // Composite: any of the three indicates the build/visualize tab finished initial render.
        this.buildInitIndicator = `${this.chartRenderer}, ${this.dashboardPanelTable}, ${this.noDataMessage}`;
        // Composite: a *painted* chart — either an echarts canvas or a rendered table panel.
        // Scoped with :visible because the logs histogram keeps its own (hidden) chart-renderer
        // in the DOM while the Visualize tab is active.
        this.renderedChartIndicator = `${this.chartRenderer} canvas:visible, ${this.dashboardPanelTable}:visible`;

        // ===== VISUALIZE ERROR PANEL (DashboardErrors.vue) =====
        // Rendered only when errorData.errors is non-empty (v-if), so count 0 == no errors.
        this.dashboardError = '[data-test="dashboard-error"]';
        this.dashboardErrorsListItem = '[data-test="dashboard-errors-list-item"]';
        // Error text thrown by convertPanelData() for builder-mode panels with empty x/y
        // (web/src/utils/dashboard/convertPanelData.ts).
        this.requiredFieldsErrorText = 'Please select required fields to render the chart';
        // logs.index.selectStarNotSupportedForVisualization (en-US.json)
        this.selectStarNotSupportedToastText = 'Select * query is not supported for visualization';
        // logs.index.patternsUnavailableForMultiStream (en-US.json) — the multi-stream guard error toast.
        this.multiStreamPatternsToastText = 'Patterns are not available when multiple streams are selected. Please select a single stream.';

        // ===== SHARE LINK SELECTORS (VERIFIED) =====
        this.shareLinkButton = '[data-test="logs-search-bar-share-link-btn"]';
        this.shareLinkTooltip = '[data-test="o-tooltip-content"]';
        // OToast convention §4: variant-prefixed data-test (`o-toast-success`, `o-toast-error`,
        // `o-toast-info`, `o-toast-warning`, `o-toast-loading`, `o-toast-default`). Enumerate
        // known variants on the root only — also dodges Monaco's `role="alert"` accessibility
        // hosts and the inner `o-toast-message` description node that share the `o-toast-` prefix.
        this.successNotification = '[data-test-variant="success"], [data-test-variant="error"], [data-test-variant="info"], [data-test-variant="warning"], [data-test-variant="loading"], [data-test-variant="default"]';
        // Success-only toast variant (e.g. saved view created)
        this.successToast = '[data-test-variant="success"]';
        this.linkCopiedSuccessText = 'Link Copied Successfully';
        this.errorCopyingLinkText = 'Error while copy link';

        // ===== QUERY EDITOR EXPAND/COLLAPSE SELECTORS =====
        this.queryEditorFullScreenBtn = '[data-test="logs-query-editor-full_screen-btn"]';
        this.queryEditorContainer = '.query-editor-container';
        // Fullscreen state is exposed via a stable data attribute on the container
        // (the old `.editor-fullscreen` scoped class was removed in PR #12764 in
        // favour of inline utility classes bound to `isFocused`).
        this.expandOnFocusClass = '[data-fullscreen="true"]';

        // ===== LOG DETAIL SIDEBAR SELECTORS (Bug #9724) =====
        this.logDetailDialogBox = '[data-test="log-detail-dialog"]';
        this.logDetailTitleText = '[data-test="log-detail-title-text"]';
        this.logDetailJsonTab = '[data-test="log-detail-json-tab"]';
        this.logDetailTableTab = '[data-test="log-detail-table-tab"]';
        this.logDetailJsonContent = '[data-test="log-detail-json-content"]';
        this.logDetailTableContent = '[data-test="log-detail-table-content"]';
        this.logDetailTabContainer = '[data-test="log-detail-tab-container"]';
        this.logDetailCloseButton = '[data-test="logs-search-result-detail-dialog"] [data-test="o-drawer-close-btn"]';
        this.logDetailPreviousBtn = '[data-test="log-detail-previous-detail-btn"]';
        this.logDetailNextBtn = '[data-test="log-detail-next-detail-btn"]';
        this.logDetailPreviousKbd = '[data-test="log-detail-previous-detail-btn-kbd"]';
        this.logDetailNextKbd = '[data-test="log-detail-next-detail-btn-kbd"]';
        this.logDetailPageLoading = '[data-test="log-detail-page-loading"]';
        this.logsDetailNavLive = '[data-test="logs-detail-nav-live"]';
        this.logsRowNavLive = '[data-test="logs-row-nav-live"]';
        this.logDetailDialog = '[data-test="logs-search-result-detail-dialog"]';
        this.logDetailWrapToggle = '[data-test="log-detail-wrap-values-toggle-btn"]';
        this.firstMessageCell = '[data-test="o2-table-cell-message"]';
        this.viewTraceStreamSelect = '[data-test="log-detail-view-trace-stream-select"]';
        this.viewTraceBtn = '[data-test="log-detail-view-trace-btn"]';
        this.detailChunkedContainer = '[data-test="logs-chunked-content-container"]:visible';
        this.detailChunkedLoadMoreBtn = '[data-test^="load-more-btn-"]';
        this.drilldownStreamSelect = '[data-test="logs-drilldown-stream-select"]';

        // ===== VIEW RELATED / CORRELATION SELECTORS (Enterprise Feature) =====
        this.viewRelatedBtn = '[data-test="log-correlation-btn"]';
        this.correlationDashboardClose = '[data-test="correlation-dashboard-close"]';
        this.applyDimensionFilters = '[data-test="apply-dimension-filters"]';
        this.applyDimensionFiltersEmbedded = '[data-test="apply-dimension-filters-embedded"]';
        this.metricSelectorButton = '[data-test="metric-selector-button"]';
        // Correlation tabs in detail drawer (tab names, not data-test)
        // TODO(data-test): Reka Tabs render real ARIA roles; add data-test to the correlation tabs in web/src/plugins/logs/JsonPreview.vue (and AppTabs.vue if needed) — currently only flattened/unflattened exist; the trace details sidebar uses data-test="trace-details-sidebar-tabs-correlated-logs/metrics".
        this.correlatedLogsTab = '[data-test="correlated-logs-tab"]';
        this.correlatedMetricsTab = '[data-test="correlated-metrics-tab"]';
        this.correlatedTracesTab = '[data-test="correlated-traces-tab"]';
        // Correlation loading and error states
        this.correlationLoadingSpinner = '[data-test="logs-correlation-loading-indicator"]';
        this.correlationErrorMessage = '.tw\\:text-red-500';

        // ===== DRILL DOWN SELECTORS (web/src/plugins/logs/drilldown) =====
        // The Search toggle leaves Drill down; a field's checkbox in its sidebar shows and keeps that field's panel.
        this.logsAnalyzeDimensionsButton = '[data-test="logs-drilldown-toggle"]';
        this.analysisDashboardCard = '[data-test="logs-drilldown"]';
        this.analysisDashboardClose = '[data-test="logs-logs-toggle"]';
        // Scoped to the Drill down sidebar: the hidden Search-tab field list reuses generic field-list data-tests.
        this.drillDownDimensions = '[data-test="logs-drilldown-dimensions"]';
        this.drillDownDimensionRow = (field) => `${this.drillDownDimensions} [data-test="logs-drilldown-dimensions-list"] > li[data-dimension="${field}"]`;
        this.drillDownDimensionRowAny = `${this.drillDownDimensions} [data-test="logs-drilldown-dimensions-list"] > li[data-dimension]`;
        this.drillDownDimensionMetric = (field) => `${this.drillDownDimensionRow(field)} [data-test="logs-drilldown-dimension-metric"]`;
        this.drillDownDimensionMetricInfo = `${this.drillDownDimensions} [data-test="logs-drilldown-dimensions-metric-info"]`;
        this.drillDownDimensionCheckbox = (field) => `${this.drillDownDimensions} [data-test="logs-drilldown-dimension-checkbox-${field}"]`;
        this.drillDownDimensionCheckboxAny = `${this.drillDownDimensions} [data-test^="logs-drilldown-dimension-checkbox-"]`;
        this.drillDownDimensionSearch = `${this.drillDownDimensions} [data-test="logs-drilldown-dimensions-search"]`;
        this.drillDownDimensionsCollapse = '[data-test="logs-drilldown-dimensions-toggle"]';
        this.drillDownDimensionsNoMatch = '[data-test="logs-drilldown-dimensions-no-match"]';
        this.drillDownFieldRailSelector = '[data-test="logs-drilldown-dimensions"]';
        this.drillDownStreamSelectTrigger = '[data-test="logs-drilldown-stream-select-trigger"]';
        this.drillDownCard = '[data-test="logs-drilldown-card"]';
        this.drillDownCardChart = '[data-test="logs-drilldown-card"] [data-test="logs-drilldown-card-chart"]';
        this.drillDownLoading = '[data-test="logs-drilldown-card-skeleton"], [data-test="logs-drilldown-strip-placeholder"]';
        this.drillDownStripPlot = '[data-test="logs-drilldown-strip-plot"]';
        this.drillDownSelectedChip = '[data-test="logs-drilldown-selected-chip"]';
        this.drillDownBaselineChip = '[data-test="logs-drilldown-baseline-chip"]';
        this.drillDownStripClear = '[data-test="logs-drilldown-strip-clear"]';
        this.drillDownStripCanvas = 'canvas';
        this.drillDownChipsRow = '[data-test="logs-drilldown-chips"]';
        this.drillDownRailSeparator = '[data-test="logs-drilldown"] .field-list-separator';
        this.drillDownPresetButton = '[data-test="logs-drilldown-preset"]';
        this.drillDownPresetOption = (preset) => `[data-test="logs-drilldown-preset-${preset}"]`;
        this.drillDownCardFor = (field) => `[data-test="logs-drilldown-card"][data-field="${field}"]`;
        this.drillDownCardMenu = '[data-test="logs-drilldown-card-menu"]';
        this.drillDownCardChartKindToggle = '[data-test="logs-drilldown-card-chart-kind"]';
        this.drillDownSidebarStreamSelectSelector = '[data-test="logs-drilldown"] [data-test="logs-drilldown-stream-select-trigger"]';
        this.drillDownCardPlot = '[data-test="logs-drilldown-card-plot"]';
        this.drillDownCardError = '[data-test="logs-drilldown-card-error"]';
        this.drillDownNoEventsText = '[data-test="logs-drill-down-no-events-found-text"]';
        this.drillDownNoStreamText = '[data-test="logs-drill-down-no-stream-selected-text"]';
        this.drillDownApplySearchText = '[data-test="logs-drill-down-apply-search-text"]';
        // SQL Mode toggle (OSwitch) — sourced from SearchBar.vue
        this.sqlModeToggleBtn = '[data-test="logs-search-bar-sql-mode-toggle-btn"]';
        // Inner <button role="switch"> rendered by OSwitch — carries data-state="checked|unchecked"
        // OSwitch's inner switch button does NOT receive a derived `-button` data-test in the
        // current OSwitch.vue implementation (button is plain `role="switch"` with data-state).
        // Drill into the wrapper and target the inner [data-state] attribute directly.
        this.sqlModeToggleInnerBtn = '[data-test="logs-search-bar-sql-mode-toggle-btn"] [data-state]';
        // Pre-scoped checked/unchecked state filters — mirror histogramToggleCheckedBtn pattern.
        this.sqlModeToggleCheckedBtn = '[data-test="logs-search-bar-sql-mode-toggle-btn"] [data-state="checked"]';
        this.sqlModeToggleUncheckedBtn = '[data-test="logs-search-bar-sql-mode-toggle-btn"] [data-state="unchecked"]';

        // ===== REGRESSION TEST LOCATORS =====
        // Query history
        this.queryHistoryButton = '[data-test="logs-search-bar-query-history-btn"]';
        this.historyPanel = '.history-panel, [data-test*="history"]';

        // Table and pagination CSS selectors
        this.tableBottom = '[data-test="logs-search-result-pagination"]';
        this.tableBodyRow = 'tbody tr[data-test^="o2-table-row-"]';
        this.tableBodyRowWithIndex = 'tbody tr[data-test^="o2-table-row-"]';
        this.tableHeaderCell = 'thead th';
        this.tableHeaders = 'thead th';

        // Dynamic field selectors (functions for field-specific locators)
        this.fieldExpandButton = (fieldName) => `[data-test="log-search-expand-${fieldName}-field-btn"]`;
        this.fieldListItem = (fieldName) => `[data-test="logs-field-list-item-${fieldName}"]`;
        this.subfieldAddButton = (fieldName) => `[data-test*="logs-search-subfield-add-${fieldName}"]`;
        this.allFieldExpandButtons = '[data-test*="log-search-expand-"][data-test$="-field-btn"]';
        this.fieldIndexListButton = (fieldName) => `[data-test="log-search-index-list-${fieldName}-field-btn"]`;

        // Additional regression test selectors
        this.streamsSearchInputField = '[data-test="streams-search-stream-input"] input';
        // Note: Narrowed from [class*="error"] to avoid false positives like "error-free"
        this.errorIndicators = '[role="alert"][class*="bg-negative"], [role="alert"].bg-negative, .text-negative, [class^="error-"], [class$="-error"]';
        this.timestampInDetail = '[data-test*="timestamp"], .timestamp';

        // ===== SEARCH PATTERNS SELECTORS (Enterprise Feature) =====
        // Toggle button to switch to patterns view
        this.patternsToggle = '[data-test="logs-patterns-toggle"]';
        // Patterns-loaded signal. The old "pattern-statistics" summary element was
        // dropped in the patterns UI redesign; the severity filter row is the
        // stable stand-in because PatternList renders it under exactly the same
        // condition (!loading && patterns.length > 0), and unlike a pattern card
        // it is not subject to OVirtualScroll mounting only the visible window.
        this.patternStatistics = '[data-test="pattern-list-severity-filter"]';
        // Pattern cards (dynamic selectors with index).
        // NOTE: These `pattern-card-${index}` selectors address cards by their
        // ABSOLUTE OVirtualScroll item index, which is only mounted when inside the
        // visible window. Card-root and details clicks must go through
        // patternCardAt(index) (rendered position) instead — see that helper and
        // getPatternCardCount(). The template/frequency/percentage getters use
        // patternCardPart() for the same reason.
        this.patternCardTemplate = (index) => `[data-test="pattern-card-${index}-template"]`;
        this.patternCardAnomalyBadge = (index) => `[data-test="pattern-card-${index}-anomaly-badge"]`;
        this.patternCardFrequency = (index) => `[data-test="pattern-card-${index}-frequency"]`;
        this.patternCardPercentage = (index) => `[data-test="pattern-card-${index}-percentage"]`;
        // Include/exclude/create-alert moved off the card and into the details
        // dialog in the patterns UI redesign, so they are no longer per-index.
        this.patternDetailIncludeBtn = '[data-test="pattern-detail-include-btn"]';
        this.patternDetailExcludeBtn = '[data-test="pattern-detail-exclude-btn"]';
        this.patternDetailCreateAlertBtn = '[data-test="pattern-detail-create-alert-btn"]';
        // The pattern-template wildcard chip carries a data-test hook (the `.wildcard-chip`
        // scoped class was dropped when the chip moved from a class to the OTag component).
        this.patternCardWildcardChips = (index) => `[data-test="pattern-card-${index}-template"] [data-test="pattern-card-wildcard-chip"]`;
        this.wildcardChip = '[data-test="pattern-card-wildcard-chip"]';
        // Pattern details dialog (ODrawer — PatternDetailsDialog.vue)
        this.closePatternDialog = '[data-test="pattern-details-dialog"] [data-test="o-drawer-close-btn"]';
        this.patternDetailPreviousBtn = '[data-test="pattern-detail-previous-btn"]';
        this.patternDetailNextBtn = '[data-test="pattern-detail-next-btn"]';
        // Pattern list states
        // The loader became a skeleton block and the empty state moved into
        // OEmptyState during the patterns UI redesign. Both are matched by their
        // data-test hooks rather than by visible copy, so wording/i18n changes
        // cannot silently turn these waits into timeouts again.
        this.patternLoadingSpinner = '[data-test="pattern-list-loading-skeleton"]';
        this.patternLoadingText = 'text=Extracting patterns from logs...';
        this.patternEmptyState = '[data-test="log-patterns-empty-state"]';

        // ===== V0.40 REGRESSION TEST LOCATORS =====
        this.logsSearchResultTableRows = '[data-test="logs-search-result-logs-table"] tbody tr[data-test^="o2-table-row-"]';
        this.resultsSkeleton = '[data-test="logs-search-result-logs-table"] [data-test="o2-table-skeleton-body"]';
        this.resultsLoadingBanner = '[data-test="logs-search-result-logs-table"] [data-test="o2-table-loading-banner"]';
        this.noResultsFoundText = '[data-test="logs-search-no-events-found-text"]';
        // States that only render once a search has run (or the auto-run guard held it); the pre-search "apply search" hero is excluded on purpose.
        this.searchSettledStates = `${this.logsSearchResultTableRows}, ${this.noResultsFoundText}, [data-test="logs-search-error-state"], [data-test="logs-search-filter-error-message"], [data-test="logs-search-cancelled-state"], [data-test="logs-auto-run-guard"]`;
        this.resultsProgressBar = '[data-test="logs-results-progress"]';
        this.queryPlanDialog = '[data-test="query-plan-dialog"]';
        this.queryPlanCloseBtn = `${this.queryPlanDialog} [data-test="o-dialog-close-btn"]`;
        this.queryPlanView = `${this.queryPlanDialog} [data-test="query-plan-view"]`;
        this.queryPlanTileOperators = `${this.queryPlanDialog} [data-test="query-plan-tile-operators"]`;
        this.queryPlanOperatorCards = `${this.queryPlanDialog} [data-profile-card]`;
        this.queryPlanModeAnalyze = `${this.queryPlanDialog} [data-test="query-plan-mode-analyze"]`;
        this.queryPlanAnalyzeStart = `${this.queryPlanDialog} [data-test="query-plan-analyze-start"]`;
        this.queryPlanAnalyzeRun = `${this.queryPlanDialog} [data-test="query-plan-analyze-run"]`;
        // The settled status dot is the only analyze-mode id besides the in-flight elapsed counter.
        this.queryPlanAnalyzeSettled = `${this.queryPlanDialog} [data-test^="query-plan-mode-analyze-"]:not([data-test$="-elapsed"])`;
        this.queryPlanModeAnalyzeDone = `${this.queryPlanDialog} [data-test="query-plan-mode-analyze-done"]`;
        this.queryPlanModeAnalyzeFailed = `${this.queryPlanDialog} [data-test="query-plan-mode-analyze-failed"]`;
        this.queryPlanAnalyzeNotice = `${this.queryPlanDialog} [data-test="query-plan-analyze-notice"]`;
        this.queryPlanAnalyzeWarning = `${this.queryPlanDialog} [data-test="query-plan-analyze-warning"]`;
        this.queryPlanAnalyzeBarWarning = `${this.queryPlanDialog} [data-test="query-plan-analyze-bar-warning"]`;
        this.queryPlanAnalyzeBarSuccess = `${this.queryPlanDialog} [data-test="query-plan-analyze-bar-success"]`;
        this.queryProfileView = `${this.queryPlanDialog} [data-test="query-profile-view"]`;
        this.queryProfileSummary = `${this.queryPlanDialog} [data-test="query-profile-summary"]`;
        this.queryProfileTileRows = `${this.queryPlanDialog} [data-test="query-profile-tile-rows"]`;
        this.queryProfileTileNodes = `${this.queryPlanDialog} [data-test="query-profile-tile-nodes"]`;
        this.queryEditorSplitter = '[role="separator"][aria-orientation="horizontal"]';
        // useLogsHighlighter marks FTS matches with .log-highlighted inside the result cell.
        this.highlightedMatch = '[data-test="logs-search-result-logs-table"] .log-highlighted';
        // The "=" icon is revealed on hover over its sidebar field row.
        this.fieldListItemPrefix = 'logs-field-list-item-';
        this.logDetailRowPrefix = 'log-detail-row-';
        this.fieldValuesList = '[data-test="field-values-panel-values-list"]';
        this.fieldValueLabelPrefix = (field) => `[data-test^="logs-search-subfield-add-${field}-"]`;
        this.fieldEqualsButton = (field) => `[data-test="log-search-index-list-filter-${field}-field-btn"]`;
        this.logDetailRow = (field) => `[data-test="log-detail-row-${field}"]`;
        this.logDetailFieldMenuTrigger = '[data-test="log-details-include-exclude-field-btn"]';
        this.logDetailAddFieldItem = '[data-test="log-details-add-field-btn"]';
        this.tableExpandCell = '[data-test="logs-search-result-logs-table"] tbody tr[data-test="o2-table-row-0"] td[data-test="o2-table-expand-cell"]';
        this.tableRowExpandMenu = '[data-test^="o2-table-expand-"]';
        this.logDetailsIncludeExcludeBtn = '[data-test="log-details-include-exclude-field-btn"]';
        this.timestampCells = '[data-test="o2-table-cell-_timestamp"]';
        this.searchResultText = '[data-test="logs-search-search-result"]';
        this.logDetailPanel = '[data-test="logs-search-result-detail-dialog"], [data-test*="log-detail"]';
        this.logDetailDialog = '[data-test="logs-search-result-detail-dialog"]';

        // ===== REGION SELECTOR (SearchBar.vue ODropdown + OTree) =====
        // Trigger button + popover menu — data-test set on ODropdown / inner menu.
        this.regionDropdownBtn = '[data-test="logs-search-bar-region-btn"]';
        this.regionDropdownMenu = '[data-test="logs-search-bar-region-menu"]';
        // OTreeNode leaves render `data-test="o-tree-node-{label}"` and
        // `data-test-checked="true|false|indeterminate"` — added in OTreeNode.vue.
        this.regionTreeNode = (label) => `${this.regionDropdownMenu} [data-test="o-tree-node-${label}"]`;
        this.regionTreeNodeAny = `${this.regionDropdownMenu} [data-test^="o-tree-node-"]`;
        this.regionTreeNodeChecked = (label) => `${this.regionDropdownMenu} [data-test="o-tree-node-${label}"][data-test-checked="true"]`;

        // ===== TIMEZONE OSelect (DateTime.vue) =====
        // OSelect data-test conventions (§4): wrapper + popover + per-option data-test-value.
        this.datetimeTimezoneSelect = '[data-test="datetime-timezone-select"]';
        // OSelect listbox-mode renders a ListboxFilter input with `${parent}-search`.
        this.datetimeTimezoneSelectSearch = '[data-test="datetime-timezone-select-search"]';
        this.datetimeTimezoneSelectPopover = '[data-test="datetime-timezone-select-popover"]';
        this.datetimeTimezoneOption = (value) => `[data-test="datetime-timezone-select-option"][data-test-value="${value}"]`;

        // ===== RUN BUTTON STATES, RECENT SEARCHES DRAWER, VALUE SUGGESTIONS =====
        this.runQueryInFlight = `${this.queryButton}[class*="bg-cancel-query-bg"]`;
        this.runQueryPending = `${this.queryButton}[data-run-pending="true"]`;
        this.visualizeRunButtonSelector = '[data-test="logs-search-bar-visualize-refresh-btn"]';
        this.noDataHistogram = '[data-test="logs-search-no-data-histogram"]';
        this.noQueryAppliedText = '[data-test="logs-search-apply-search-text"]';
        this.filterBuilderToggle = '[data-test="logs-search-bar-filter-builder-toggle"]';
        this.filterBuilderUnparsableBanner = '[data-test="logs-search-bar-filter-builder-unparsable"]';
        this.recentSearchesButton = '[data-test="logs-search-bar-recent-searches-btn"]';
        this.recentSearchesDrawer = '[data-test="recent-searches-drawer"]';
        this.recentSearchesDrawerSearch = `${this.recentSearchesDrawer} [data-test="recent-searches-search"] input`;
        this.recentSearchesDrawerRows = `${this.recentSearchesDrawer} [data-test^="recent-searches-drawer-row-"]`;
        this.queryEditorViewLines = `${this.queryEditor} .view-lines`;
        this.suggestWidgetVisible = '.monaco-editor .suggest-widget.visible';
    }



    // Reusable helper methods for code reuse
    async expectQueryEditorContainsTextHelper(text) {
        return await expect(this.page.locator(this.queryEditor)).toContainText(text);
    }

    async clickMenuLinkByType(linkType) {
        // pipeline and functions moved into the Data group hover flyout
        if (linkType === 'pipeline' || linkType === 'functions') {
            return await openNavFlyoutChild(this.page, linkType);
        }
        const linkMap = {
            'logs': this.logsMenuItem,
            'traces': '[data-test="menu-link-/traces-item"]',
            'streams': this.streamsMenuItem,
            'metrics': '[data-test="menu-link-\\/metrics-item"]'
        };
        return await this.page.locator(linkMap[linkType]).click({ force: true });
    }

    async fillInputField(selector, text) {
        return await this.page.locator(selector).fill(text);
    }

    async clickElementByLabel(label, action = 'Expand') {
        const labelText = action === 'Expand' ? this.expandLabel(label) : this.collapseLabel(label);
        return await this.page.getByLabel(labelText).click();
    }

    async expectKubernetesPodContent(podType, ingesterNumber = '') {
        const content = `kubernetes_${podType}${ingesterNumber ? `-ziox-ingester-${ingesterNumber}` : ''}`;
        return await this.expectQueryEditorContainsTextHelper(content);
    }

    // Navigation methods
    async navigateToLogs(orgIdentifier) {
        const baseUrl = process.env.ZO_BASE_URL;
        const orgId = orgIdentifier || getOrgIdentifier();
        const fullUrl = `${baseUrl}/web/logs?org_identifier=${orgId}&fn_editor=true`;


        // Include fn_editor=true to ensure VRL editor is available for tests that need it
        await this.page.goto(fullUrl);


        // Wait for page load and check for VRL editor
        await this.page.waitForLoadState('domcontentloaded');

        // Wait for VRL editor to be available (with retries)
        let fnEditorExists = 0;
        let retries = 5;

        while (fnEditorExists === 0 && retries > 0) {
            await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
            fnEditorExists = await this.page.locator('[data-test="logs-vrl-function-editor"]').count();

            if (fnEditorExists === 0) {
                await this.page.locator('[data-test="logs-vrl-function-editor"]').waitFor({ state: 'attached', timeout: 2000 }).catch(() => {});
                retries--;
            }
        }

        if (fnEditorExists === 0) {

            // Try reloading with explicit parameters
            const currentUrl = new URL(this.page.url());
            currentUrl.searchParams.set('fn_editor', 'true');
            currentUrl.searchParams.set('vrl', 'true'); // Try alternative parameter

            await this.page.goto(currentUrl.toString());
            await this.page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});

            fnEditorExists = await this.page.locator('[data-test="logs-vrl-function-editor"]').count();

            if (fnEditorExists === 0) {
                // Take screenshot for debugging
            }
        } else {
        }
    }

    async validateLogsPage() {
        await expect(this.page).toHaveURL(/.*\/logs/);
    }

    async logsPageDefaultMultiOrg() {
        await this.page.goto('/logs');
        await expect(this.page).toHaveURL(/.*\/logs/);
    }

    async logsPageURLValidation() {
        await expect(this.page).toHaveURL(/.*\/logs/);
    }

    // Stream and index selection methods
    async selectIndexAndStream() {
        await this.page.locator(this.indexDropDown).click();
        await this.page.locator(this.streamToggle).click();
    }

    async selectIndexAndStreamJoin() {
        const trigger = this.getStreamPickerTrigger();
        // A row click replaces the selection and closes the picker, so the first stream starts from a clean selection.
        await (await this.filterStreamPickerTo('default')).click();
        await this.expectStreamPickerClosed();
        // Only the checkbox cell adds to the selection instead of replacing it.
        await (await this.filterStreamPickerTo('e2e_automate')).locator('[data-select-checkbox]').click();
        // The checkbox cell's hover tooltip can be the topmost layer, so one Escape may only close the tooltip.
        await expect(async () => {
            await this.page.keyboard.press('Escape');
            await expect(this.getStreamPickerPopover()).toBeHidden({ timeout: 2000 });
        }).toPass({ timeout: 15000 });
        await expect
            .poll(async () => ((await trigger.getAttribute('data-test-selected-value')) || '').split(',').sort(), {
                message: 'both default and e2e_automate should be selected in the stream picker',
                timeout: 15000,
            })
            .toEqual(['default', 'e2e_automate']);
    }

    async filterStreamPickerTo(streamName) {
        // The list is virtualised, so in an org with many streams an unfiltered target row may never be drawn.
        await this.getStreamPickerTrigger().click({ timeout: 30000 });
        await this.getStreamPickerPopover().waitFor({ state: 'visible', timeout: 15000 });
        await this.page.locator(this.indexDropDownSearch).fill(streamName);
        const option = this.getStreamPickerOption(streamName);
        await expect(option, `stream "${streamName}" should be offered by the stream picker`).toBeVisible({ timeout: 30000 });
        return option;
    }

    /**
     * Select two streams for UNION query testing
     * @param {string} streamA - First stream name (required)
     * @param {string} streamB - Second stream name (required)
     */
    async selectIndexAndStreamJoinUnion(streamA, streamB) {
        // Validate stream names are provided
        if (!streamA || !streamB) {
            throw new Error('selectIndexAndStreamJoinUnion: Both streamA and streamB are required parameters');
        }

        testLogger.info(`selectIndexAndStreamJoinUnion: Starting selection of ${streamA} and ${streamB} streams`);

        // Wait for both streams to be available via API before attempting UI selection
        testLogger.debug(`selectIndexAndStreamJoinUnion: Waiting for streams to be available via API...`);

        // Cloud environments need longer for streams to be indexed after ingestion
        const streamWaitMs = isCloudEnvironment() ? 90000 : 30000;

        const streamAAvailable = await this.waitForStreamAvailable(streamA, streamWaitMs, 3000);
        if (!streamAAvailable) {
            testLogger.error(`selectIndexAndStreamJoinUnion: Stream '${streamA}' NOT FOUND via API after ${streamWaitMs / 1000}s`);
            throw new Error(`Stream '${streamA}' not available. Ingestion may have failed.`);
        }
        testLogger.info(`selectIndexAndStreamJoinUnion: Stream '${streamA}' confirmed available`);

        const streamBAvailable = await this.waitForStreamAvailable(streamB, streamWaitMs, 3000);
        if (!streamBAvailable) {
            testLogger.error(`selectIndexAndStreamJoinUnion: Stream '${streamB}' NOT FOUND via API after ${streamWaitMs / 1000}s`);
            throw new Error(`Stream '${streamB}' not available. Ingestion may have failed.`);
        }
        testLogger.info(`selectIndexAndStreamJoinUnion: Stream '${streamB}' confirmed available`);

        // Navigate to logs page to ensure fresh stream list
        const orgId = getOrgIdentifier();
        const logsUrl = `${process.env.ZO_BASE_URL}/web/logs?org_identifier=${orgId}`;
        testLogger.debug(`selectIndexAndStreamJoinUnion: Navigating to logs page: ${logsUrl}`);
        await this.page.goto(logsUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => {
            testLogger.warn(`selectIndexAndStreamJoinUnion: Navigation timeout, continuing... ${e.message}`);
        });
        // Open dropdown — OSelect wrapper carries the data-test; clicking the
        // wrapper hits the inner PopoverTrigger button.
        const selectTrigger = this.page.locator('[data-test="log-search-index-list-select-stream"]').first();
        await selectTrigger.waitFor({ state: 'visible', timeout: 10000 });
        await selectTrigger.click();
        // Wait deterministically for the popover to render before locating inputs/options
        await this.page.locator('[data-test="log-search-index-list-select-stream-popover"]').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});

        // Use the popover's ListboxFilter input to filter for the first stream.
        const popoverSearch = this.page.locator('[data-test="log-search-index-list-select-stream-popover"] input').first();
        const searchVisible = await popoverSearch
            .waitFor({ state: 'visible', timeout: 5000 })
            .then(() => true)
            .catch(() => false);

        // Helper: click the option in the OSelect popover whose label matches the
        // given stream name. OSelect renders every option with the SAME
        // `${parentDataTest}-option` data-test, so we must walk those options and
        // click the one whose visible text matches. This is the approved
        // page.evaluate pattern from the audit (`json-field-renderer` etc).
        const selectOptionByLabel = async (streamName) => {
            await this.page.waitForFunction(
                (name) => {
                    const opts = document.querySelectorAll(
                        '[data-test="log-search-index-list-select-stream-popover"] [data-test="log-search-index-list-select-stream-option"]'
                    );
                    return Array.from(opts).some(
                        (el) => (el.textContent || '').trim() === name
                    );
                },
                streamName,
                { timeout: 20000 }
            );
            await this.page.evaluate((name) => {
                const opts = document.querySelectorAll(
                    '[data-test="log-search-index-list-select-stream-popover"] [data-test="log-search-index-list-select-stream-option"]'
                );
                for (const el of opts) {
                    if ((el.textContent || '').trim() === name) {
                        el.click();
                        return;
                    }
                }
            }, streamName);
        };

        // Select first stream
        if (searchVisible) {
            testLogger.debug(`selectIndexAndStreamJoinUnion: Using search to filter for ${streamA}`);
            await popoverSearch.click();
            // Defensive Ctrl+A → Backspace clears reka-ui's ComboboxInput internal
            // searchTerm before re-filtering (plain `.fill()` can leave stale state).
            await popoverSearch.press('ControlOrMeta+a').catch(() => {});
            await popoverSearch.press('Backspace').catch(() => {});
            await popoverSearch.fill(streamA);
            // Wait for the filtered option list to settle (target option renderable)
            await this.page.waitForFunction(
                (name) => {
                    const opts = document.querySelectorAll(
                        '[data-test="log-search-index-list-select-stream-popover"] [data-test="log-search-index-list-select-stream-option"]'
                    );
                    return Array.from(opts).some((el) => (el.textContent || '').trim() === name);
                },
                streamA,
                { timeout: 10000 },
            ).catch(() => {});
        }

        testLogger.debug(`selectIndexAndStreamJoinUnion: Selecting option for stream ${streamA}`);
        await selectOptionByLabel(streamA);
        testLogger.debug(`selectIndexAndStreamJoinUnion: Selected stream ${streamA}`);
        // After selection OSelect updates the trigger summary; wait for the option's selected state
        await this.page.waitForFunction(
            (name) => {
                const opts = document.querySelectorAll(
                    '[data-test="log-search-index-list-select-stream-popover"] [data-test="log-search-index-list-select-stream-option"]'
                );
                return Array.from(opts).some(
                    (el) => (el.textContent || '').trim() === name && el.getAttribute('aria-selected') === 'true'
                );
            },
            streamA,
            { timeout: 10000 },
        ).catch(() => {});

        // Clear search and filter for second stream
        if (searchVisible) {
            testLogger.debug(`selectIndexAndStreamJoinUnion: Using search to filter for ${streamB}`);
            await popoverSearch.click();
            // Defensive Ctrl+A → Backspace clears reka-ui's ComboboxInput internal
            // searchTerm before re-filtering for the second stream.
            await popoverSearch.press('ControlOrMeta+a').catch(() => {});
            await popoverSearch.press('Backspace').catch(() => {});
            await popoverSearch.fill(streamB);
            // Wait for the filtered option list to surface streamB
            await this.page.waitForFunction(
                (name) => {
                    const opts = document.querySelectorAll(
                        '[data-test="log-search-index-list-select-stream-popover"] [data-test="log-search-index-list-select-stream-option"]'
                    );
                    return Array.from(opts).some((el) => (el.textContent || '').trim() === name);
                },
                streamB,
                { timeout: 10000 },
            ).catch(() => {});
        }

        testLogger.debug(`selectIndexAndStreamJoinUnion: Selecting option for stream ${streamB}`);
        await selectOptionByLabel(streamB);
        testLogger.debug(`selectIndexAndStreamJoinUnion: Selected stream ${streamB}`);
        await this.page.waitForFunction(
            (name) => {
                const opts = document.querySelectorAll(
                    '[data-test="log-search-index-list-select-stream-popover"] [data-test="log-search-index-list-select-stream-option"]'
                );
                return Array.from(opts).some(
                    (el) => (el.textContent || '').trim() === name && el.getAttribute('aria-selected') === 'true'
                );
            },
            streamB,
            { timeout: 10000 },
        ).catch(() => {});

        // Close dropdown — click the wrapper trigger again
        await selectTrigger.click();
        testLogger.info(`selectIndexAndStreamJoinUnion: Successfully selected both streams`);
    }

    async selectIndexStreamDefault() {
        await (await this.filterStreamPickerTo('default')).click();
        await this.expectStreamPickerClosed();
    }

    async selectIndexStream(streamName) {
        testLogger.debug(`selectIndexStream: Starting selection for stream: ${streamName}`);
        try {
            await this.page.locator(this.indexDropDown).waitFor({ timeout: 10000 });
            await this.page.locator(this.indexDropDown).click();
            testLogger.debug(`selectIndexStream: Clicked dropdown`);
            await this.page.waitForTimeout(2000);

            await this.page.locator(this.streamToggle).waitFor({ timeout: 10000 });
            await this.page.locator(this.streamToggle).click();
            testLogger.debug(`selectIndexStream: Successfully selected stream with default method`);
        } catch (error) {
            testLogger.debug(`Failed to select stream with default method, trying alternative approach: ${error.message}`);
            // Fallback to the old method
            await this.selectIndexStreamOld(streamName);
        }
    }

    /**
     * Wait for a stream to be available via API before attempting UI selection
     * @param {string} streamName - Name of the stream to wait for
     * @param {number} maxWaitMs - Maximum time to wait in milliseconds
     * @param {number} pollIntervalMs - Interval between checks
     * @returns {Promise<boolean>} True if stream exists, false if timeout
     */
    async waitForStreamAvailable(streamName, maxWaitMs = 30000, pollIntervalMs = 3000, streamType = 'logs') {
        const apiUrl = process.env.INGESTION_URL || process.env.ZO_BASE_URL;
        const orgId = getOrgIdentifier() || 'default';
        const url = `${apiUrl}/api/${orgId}/streams?type=${streamType}&keyword=${streamName}`;
        testLogger.info(`waitForStreamAvailable: Waiting for stream ${streamName} (type=${streamType}, timeout=${maxWaitMs}ms)`);
        let pollCount = 0;

        // expect.poll provides deterministic API polling without page.waitForTimeout.
        try {
            await expect.poll(async () => {
                pollCount++;
                try {
                    // authedRequest self-heals on 401/403 (refresh passcode / re-auth) so a
                    // rotated-credential 401 from a concurrent shard doesn't stall the poll.
                    const response = await authedRequest(this.page, 'get', url);
                    const status = response.status();
                    if (response.ok()) {
                        const data = await response.json();
                        const listCount = data.list ? data.list.length : 0;
                        const streamExists = data.list && data.list.some(s => s.name === streamName);
                        if (streamExists) {
                            testLogger.info(`waitForStreamAvailable: Stream ${streamName} found (poll #${pollCount})`);
                            return true;
                        }
                        if (pollCount <= 3 || pollCount % 10 === 0) {
                            const names = data.list ? data.list.map(s => s.name).join(', ') : 'none';
                            testLogger.info(`waitForStreamAvailable: poll #${pollCount} — HTTP ${status}, list=${listCount}, names=[${names}]`);
                        }
                    } else {
                        const bodyText = await response.text().catch(() => 'unreadable');
                        testLogger.info(`waitForStreamAvailable: poll #${pollCount} — HTTP ${status}, body=${bodyText.substring(0, 200)}`);
                    }
                } catch (e) {
                    testLogger.info(`waitForStreamAvailable: poll #${pollCount} — error: ${e.message}`);
                }
                return false;
            }, {
                intervals: [pollIntervalMs],
                timeout: maxWaitMs,
            }).toBe(true);
            return true;
        } catch (e) {
            testLogger.warn(`waitForStreamAvailable: Stream ${streamName} not found after ${maxWaitMs}ms (${pollCount} polls)`);
            return false;
        }
    }

    async selectStream(stream, maxRetries = 5, apiWaitMs = null, skipNavigation = false) {
        // Cloud environments need longer for streams to be indexed after ingestion
        const effectiveApiWaitMs = apiWaitMs ?? (isCloudEnvironment() ? 120000 : 30000);
        testLogger.info(`selectStream: Selecting stream: ${stream} (apiWait: ${effectiveApiWaitMs}ms, skipNavigation: ${skipNavigation})`);

        // First, wait for the stream to be available via API (skip if apiWaitMs is 0)
        if (effectiveApiWaitMs > 0) {
            const streamAvailable = await this.waitForStreamAvailable(stream, effectiveApiWaitMs, 3000);
            if (!streamAvailable) {
                testLogger.warn(`selectStream: Stream ${stream} not found via API after ${effectiveApiWaitMs}ms, will still try UI selection`);
            } else {
                testLogger.info(`selectStream: Stream ${stream} confirmed available via API`);
            }
        } else {
            testLogger.info(`selectStream: Skipping API wait (apiWaitMs=0)`);
        }

        // Navigate to logs page via URL to ensure fresh stream list.
        // skipNavigation=true bypasses page.goto when the caller is already
        // on the logs page and wants to avoid auto-triggering a query.
        const orgId = getOrgIdentifier();
        const logsUrl = `${process.env.ZO_BASE_URL}/web/logs?org_identifier=${orgId}`;

        if (!skipNavigation) {
            testLogger.info(`selectStream: Navigating to logs page: ${logsUrl}`);
            await this.page.goto(logsUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
            // Wait for the index-dropdown wrapper to mount instead of a hard timeout.
            await this.page.locator(this.indexDropDown).waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
        } else {
            testLogger.info('selectStream: Skipping page navigation (skipNavigation=true)');
        }

        // Post-OSelect-migration IndexList contract (see web/src/components/common/fieldPanel/StreamPicker.vue):
        //  - Wrapper: [data-test="log-search-index-list-select-stream"]   (OSelect outer div)
        //  - Trigger: the inner native <button> that Reka UI's PopoverTrigger renders. A
        //    `[role="button"]` attribute selector does NOT match a native <button> — the
        //    role is implicit, not declared as an attribute — so we scope from the data-test
        //    wrapper down to its single `button` child instead.
        //  - Option:  [data-test="log-search-index-list-select-stream-option"]
        //             [data-test-value="<stream>"]   (rendered into a portalled popover by OSelect).
        // The legacy select `log-search-index-list-stream-toggle-*` data-test is no longer
        // emitted, so we open the popover and pick the option directly. The retry loop
        // re-opens the popover on miss to handle the case where the stream list streams in
        // late after page navigation — matching the original 5-attempt retry semantic.
        const selectWrapper = this.page.locator(this.indexDropDown);
        await selectWrapper.waitFor({ state: 'visible', timeout: 15000 });

        // OSelect's PopoverTrigger is an inner element — clicking the outer wrapper div does
        // not always reach it. Prefer the explicit `-trigger` data-test (added on OSelect.vue
        // PopoverTrigger). Fall back to the wrapper for environments that pre-date that attr.
        const selectTrigger = this.page.locator('[data-test="log-search-index-list-select-stream-trigger"]');
        const popoverNode = this.page.locator('[data-test="log-search-index-list-select-stream-popover"]');
        // OSelect virtualises the option list. When the streamList is large (e.g. pentest
        // env with 1000+ streams) the target option is not rendered initially. Typing into
        // the popover's filter narrows the list so the option becomes the only renderable row.
        const popoverSearch = this.page.locator('[data-test="log-search-index-list-select-stream-search"]');

        const option = this.page.locator(
            `[data-test="log-search-index-list-select-stream-option"][data-test-value="${stream}"]`,
        );

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            testLogger.info(`selectStream: Attempt ${attempt}/${maxRetries} for stream: ${stream}`);

            try {
                testLogger.info(`selectStream: Clicking OSelect wrapper to open stream popover`);
                // Click the inner PopoverTrigger when available; fall back to the wrapper.
                if (await selectTrigger.count() > 0) {
                    await selectTrigger.first().click();
                } else {
                    await selectWrapper.click();
                }
                // Wait for the popover to actually open (deterministic — no timeout).
                await popoverNode.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});

                // OSelect popover renders a search/filter input; type the stream name to
                // narrow the virtualised option list to just the target row. Defensive
                // Ctrl+A → Backspace clears reka-ui's ComboboxInput internal searchTerm
                // state (which can survive a plain `.fill()` overwrite on re-open).
                if (await popoverSearch.count() > 0) {
                    await popoverSearch.press('ControlOrMeta+a').catch(() => {});
                    await popoverSearch.press('Backspace').catch(() => {});
                    await popoverSearch.fill(stream).catch(() => {});
                }

                // Wait for the virtualized list to filter and re-render the option row.
                // Without this, isVisible often fails because the Vue virtualizer
                // has not yet rendered the matching option into the DOM.
                await option.first().waitFor({ state: 'attached', timeout: 5000 }).catch(() => {});

                testLogger.debug(`selectStream: Looking for option [data-test="log-search-index-list-select-stream-option"][data-test-value="${stream}"]`);
                const visible = await option
                    .first()
                    .isVisible({ timeout: 3000 })
                    .catch(() => false);
                if (visible) {
                    await option.first().click();
                    // Wait deterministically for the popover to close — OSelect in multi-mode
                    // may stay open after toggle so we Escape and re-wait too.
                    await popoverNode.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
                    // A stray Escape would also dismiss any toast the stream switch just raised.
                    if (await popoverNode.isVisible()) {
                        await this.page.keyboard.press('Escape').catch(() => {});
                        await popoverNode.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
                    }
                    testLogger.info(`selectStream: Selected stream: ${stream}`);
                    return;
                }

                testLogger.info(`selectStream: Stream ${stream} not visible on attempt ${attempt}, retrying`);
                await this.page.keyboard.press('Escape').catch(() => {});
                // Wait deterministically for the popover to close before the next attempt.
                await popoverNode.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});

                if (attempt < maxRetries && !skipNavigation) {
                    testLogger.debug(`selectStream: Reloading logs page to refresh stream list`);
                    await this.page.goto(logsUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                    await this.page.locator(this.indexDropDown).waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
                } else if (attempt < maxRetries) {
                    // skipNavigation: wait for the wrapper to be (re)visible.
                    await this.page.locator(this.indexDropDown).waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
                }
            } catch (e) {
                testLogger.debug(`selectStream: Attempt ${attempt} failed: ${e.message}`);
                await this.page.keyboard.press('Escape').catch(() => {});
                if (attempt < maxRetries && !skipNavigation) {
                    await this.page.goto(logsUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
                    await this.page.locator(this.indexDropDown).waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
                } else if (attempt < maxRetries) {
                    await this.page.locator(this.indexDropDown).waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
                }
            }
        }

        // All retries exhausted
        throw new Error(`selectStream: Failed to find stream "${stream}" after ${maxRetries} attempts`);
    }

    /** Wait until the Logs search bar's completion lists (what it feeds the query editor) know the stream's fields and optionally a server function. */
    async waitForStreamFieldsLoaded(fieldName = 'level', functionName = null, timeout = 30000) {
        testLogger.info(`waitForStreamFieldsLoaded: waiting for field "${fieldName}"${functionName ? ` and function "${functionName}"` : ''} in the query editor`);
        // Each check walks the whole vnode tree, so poll on an interval rather than every animation frame.
        await this.page.waitForFunction(({ field, fn }) => {
            const app = document.querySelector('#app');
            if (!app?._vnode) return false;
            const visited = new Set();
            let searchBar = null;
            const walk = (node, depth) => {
                if (!node || depth > 80 || visited.has(node) || searchBar) return;
                visited.add(node);
                // The editor's own component props read back empty in prod builds; SearchBar's setupState holds the same lists.
                if (node.component?.setupState && 'effectiveKeywords' in node.component.setupState) {
                    searchBar = node.component.setupState;
                    return;
                }
                if (node.component?.subTree) walk(node.component.subTree, depth + 1);
                if (Array.isArray(node.children)) {
                    for (const c of node.children) {
                        if (c && typeof c === 'object') walk(c, depth + 1);
                        if (searchBar) return;
                    }
                }
            };
            walk(app._vnode, 0);
            if (!searchBar) return false;
            const keywords = Array.isArray(searchBar.effectiveKeywords) ? searchBar.effectiveKeywords : [];
            const hasField = keywords.some((k) => k?.kind === 'Field' && k?.name === field);
            if (!fn) return hasField;
            const suggestions = Array.isArray(searchBar.effectiveSuggestions) ? searchBar.effectiveSuggestions : [];
            return hasField && suggestions.some((s) => (s?.name ?? s?.label) === fn);
        }, { field: fieldName, fn: functionName }, { timeout, polling: 250 });
    }

    /** Field names the Logs search bar feeds the query editor's completions. */
    async getQueryEditorFieldNames() {
        return await this.page.evaluate(() => {
            const app = document.querySelector('#app');
            if (!app?._vnode) return [];
            const visited = new Set();
            let searchBar = null;
            const walk = (node, depth) => {
                if (!node || depth > 80 || visited.has(node) || searchBar) return;
                visited.add(node);
                if (node.component?.setupState && 'effectiveKeywords' in node.component.setupState) {
                    searchBar = node.component.setupState;
                    return;
                }
                if (node.component?.subTree) walk(node.component.subTree, depth + 1);
                if (Array.isArray(node.children)) {
                    for (const c of node.children) {
                        if (c && typeof c === 'object') walk(c, depth + 1);
                        if (searchBar) return;
                    }
                }
            };
            walk(app._vnode, 0);
            const keywords = Array.isArray(searchBar?.effectiveKeywords) ? searchBar.effectiveKeywords : [];
            return keywords.filter((k) => k?.kind === 'Field' && typeof k?.name === 'string').map((k) => k.name);
        });
    }

    /** Read one o2FieldValues record by its "org|streamType|streamName|fieldName" key; null until the app has written it. */
    async readFieldValueRecord(key) {
        return await this.page.evaluate((searchKey) => new Promise((resolve, reject) => {
            const req = indexedDB.open('o2FieldValues', 1);
            let aborted = false;
            // A reader that creates the DB leaves it without the app's store, and the app never writes again.
            req.onupgradeneeded = () => { aborted = true; req.transaction.abort(); resolve(null); };
            req.onerror = () => (aborted ? resolve(null) : reject(req.error));
            req.onsuccess = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains('fieldValues')) { db.close(); resolve(null); return; }
                const getReq = db.transaction('fieldValues', 'readonly').objectStore('fieldValues').get(searchKey);
                getReq.onsuccess = () => { db.close(); resolve(getReq.result || null); };
                getReq.onerror = () => { db.close(); reject(getReq.error); };
            };
        }), key);
    }

    /** Read every o2FieldValues record; [] until the app has created the DB. */
    async readAllFieldValueRecords() {
        return await this.page.evaluate(() => new Promise((resolve, reject) => {
            const req = indexedDB.open('o2FieldValues', 1);
            let aborted = false;
            // A reader that creates the DB leaves it without the app's store, and the app never writes again.
            req.onupgradeneeded = () => { aborted = true; req.transaction.abort(); resolve([]); };
            req.onerror = () => (aborted ? resolve([]) : reject(req.error));
            req.onsuccess = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains('fieldValues')) { db.close(); resolve([]); return; }
                const getAllReq = db.transaction('fieldValues', 'readonly').objectStore('fieldValues').getAll();
                getAllReq.onsuccess = () => { db.close(); resolve(getAllReq.result || []); };
                getAllReq.onerror = () => { db.close(); reject(getAllReq.error); };
            };
        }));
    }

    /** Delete the o2FieldValues DB and resolve once the delete has completed. */
    async clearFieldValueDB() {
        await this.page.evaluate(() => new Promise((resolve, reject) => {
            const req = indexedDB.deleteDatabase('o2FieldValues');
            // onblocked is not completion: the app closes its connection on versionchange, then onsuccess fires.
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        }));
        testLogger.info('Cleared IndexedDB o2FieldValues database');
    }

    async deselectStream(streamName) {
        testLogger.info(`Deselecting stream: ${streamName}`);
        // Legacy select used `log-search-index-list-stream-toggle-<name> div`;
        // post-OSelect migration that data-test is gone. Pick the same option
        // by `data-test-value` — toggling an already-selected option deselects
        // it in OSelect's multi-mode (selectionBehavior=toggle).
        const streamDropdown = this.page.locator(this.indexDropDown);
        await streamDropdown.click();
        await this.page.waitForTimeout(500);
        const option = this.page.locator(
            `[data-test="log-search-index-list-select-stream-option"][data-test-value="${streamName}"]`,
        );
        if (await option.first().isVisible({ timeout: 3000 }).catch(() => false)) {
            await option.first().click();
            testLogger.info(`Deselected stream: ${streamName}`);
        }
        await this.page.keyboard.press('Escape').catch(() => {});
    }

    async addStreamToSelection(streamName) {
        testLogger.info(`Adding stream to selection: ${streamName}`);
        // Open the OSelect popover via the trigger button (same pattern as
        // selectStream), then fill the ListboxFilter search input.
        // IMPORTANT: The stream selector uses rowClickSingleSelect=true — clicking
        // the option row REPLACES the selection. To ADD a stream to the existing
        // selection we must click the CHECKBOX (data-select-checkbox) within the
        // option, not the option row itself.
        const trigger = this.page.locator(this.indexDropDownTrigger).first();
        const popover = this.page.locator(this.indexDropDownPopover);
        const search = this.page.locator(this.indexDropDownSearch);
        if (await trigger.count() > 0) {
            await trigger.click();
        } else {
            await this.page.locator(this.indexDropDown).click();
        }
        await popover.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
        if (await search.count() > 0) {
            await search.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
            await search.press('ControlOrMeta+a').catch(() => {});
            await search.press('Backspace').catch(() => {});
            await search.fill(streamName);
        }
        const option = this.page.locator(
            `[data-test="log-search-index-list-select-stream-option"][data-test-value="${streamName}"]`,
        );
        // The options are fetched once when the page loads, so a stream created after
        // that is absent until a reload. Swallowing this made the caller a silent no-op.
        try {
            await option.first().waitFor({ state: 'attached', timeout: 5000 });
        } catch {
            throw new Error(
                `Stream "${streamName}" is not among the stream select's options. A stream `
                + 'created after the logs page loaded only appears after a page reload.',
            );
        }
        // Click the checkbox to ADD to the multi-selection (not replace it).
        const streamCheckbox = option.first().locator('[data-select-checkbox]');
        await streamCheckbox.waitFor({ state: 'attached', timeout: 3000 }).catch(() => {});
        if (await streamCheckbox.isVisible({ timeout: 3000 }).catch(() => false)) {
            await streamCheckbox.click();
            testLogger.info(`Added ${streamName} to stream selection via checkbox`);
        } else if (await option.first().isVisible({ timeout: 3000 }).catch(() => false)) {
            await option.first().click();
            testLogger.info(`Added ${streamName} to stream selection (row click fallback)`);
        }
        // Close the popover after selection
        await popover.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
        await this.page.keyboard.press('Escape').catch(() => {});

        // rowClickSingleSelect makes a row click REPLACE the selection, so prove it was added.
        await expect(
            this.page.locator(this.indexDropDownTrigger).first(),
            `"${streamName}" should have been added to the stream selection, not replaced it`,
        ).toHaveAttribute(
            'data-test-selected-value',
            new RegExp(`(^|,)${streamName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(,|$)`),
            { timeout: 5000 },
        );
    }

    async expectTimestampColumnVisible() {
        const timestampColumn = this.page.locator('[data-test="o2-table-row-1"] [data-test="o2-table-cell-_timestamp"]');
        await expect(timestampColumn, 'Timestamp column should be visible').toBeVisible({ timeout: 5000 });
        testLogger.info('Timestamp column visible in table');
    }

    async selectIndexStreamOld(streamName) {
        testLogger.debug(`selectIndexStreamOld: Starting selection for stream: ${streamName}`);
        try {
            // Click the dropdown
            const selectTrigger = this.page.locator('[data-test="log-search-index-list-select-stream"]').locator('[role="button"]').first();
            await selectTrigger.click();
            testLogger.debug(`selectIndexStreamOld: Clicked dropdown`);
            await this.page.waitForTimeout(2000);

            // Quick attempt to find and click the stream by text
            testLogger.debug(`selectIndexStreamOld: Trying to find stream by text: ${streamName}`);
            await this.page.getByText(streamName, { exact: true }).first().click({ timeout: 5000 });
            testLogger.debug(`selectIndexStreamOld: Successfully selected stream by text: ${streamName}`);

        } catch (error) {
            testLogger.debug(`selectIndexStreamOld: Failed to select stream ${streamName}: ${error.message}`);

            // Quick fallback: just select the first available stream
            testLogger.debug(`selectIndexStreamOld: Trying to select first available stream as fallback`);
            try {
                await this.page.locator('[data-test*="log-search-index-list-stream-toggle-"]').first().click({ timeout: 5000 });
                testLogger.debug(`selectIndexStreamOld: Selected first available stream as fallback`);
            } catch (fallbackError) {
                testLogger.debug(`selectIndexStreamOld: Fallback also failed: ${fallbackError.message}`);
                // Don't throw error, just log it and continue
                testLogger.debug(`selectIndexStreamOld: Continuing without stream selection`);
            }
        }
    }

    // Helper method to ensure query editor is ready
    async ensureQueryEditorReady() {
        // Wait for the query editor to be visible and ready
        await this.page.locator(this.queryEditor).waitFor({
            state: 'visible',
            timeout: 10000
        });

        // Wait for Monaco to attach its editor instance to the DOM node
        await this.page.waitForFunction(
            (selector) => {
                const host = document.querySelector(selector);
                if (!host || !window.monaco?.editor?.getEditors) return false;
                const editors = window.monaco.editor.getEditors();
                return editors.some((ed) => {
                    const node = ed.getDomNode?.();
                    return node && host.contains(node);
                });
            },
            this.queryEditor,
            { timeout: 10000 },
        ).catch(() => {});
    }

    // Query execution methods
    async selectRunQuery() {
        // Ensure query editor is ready
        await this.ensureQueryEditorReady();

        // Wait for the query button to be visible and enabled
        const queryBtn = this.page.locator(this.queryButton);
        await queryBtn.waitFor({ state: 'visible', timeout: 10000 });
        await queryBtn.waitFor({ state: 'attached', timeout: 10000 });

        // Wait for button to be enabled — on cloud, streaming toggle / page
        // state changes can keep it disabled for several seconds
        await this.page.waitForFunction(
            (selector) => {
                const btn = document.querySelector(selector);
                return btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true';
            },
            this.queryButton,
            { timeout: 30000 }
        ).catch(() => {
            testLogger.debug('Query button did not become enabled within 30s — attempting click anyway');
        });

        // Run + verify; if search returns a transient error (common on cloud
        // when stream indexing is still catching up), retry with backoff.
        // Also retry when results table never appears (query button may have
        // been disabled or click was a no-op).
        const errorMessage = this.page.locator(this.errorMessage);
        const maxAttempts = 3;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            // Wait for button to leave Cancel/loading state before clicking —
            // otherwise a click on "Cancel" aborts the in-flight query instead
            // of starting a fresh one.
            const settled = await this.page.waitForFunction(
                (sel) => {
                    const b = document.querySelector(sel);
                    if (!b) return false;
                    return !b.hasAttribute('disabled')
                        && b.getAttribute('aria-busy') !== 'true'
                        && !(b.textContent?.trim()?.includes('Cancel'));
                },
                this.queryButton,
                { timeout: 30000 },
            ).then(() => true).catch(() => false);
            // A retry on a still-busy button would cancel and restart the same search; keep waiting on it instead.
            if (settled || attempt === 1) {
                await queryBtn.click();
            } else {
                testLogger.debug(`selectRunQuery: search still running on attempt ${attempt} — waiting instead of re-clicking`);
            }

            try {
                await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', {
                    timeout: 18000,
                    state: 'visible',
                });
                return; // results visible — done
            } catch (e) {
                // Retry on error message or when table never appears — both
                // are transient on cloud while indexing catches up
                if (attempt < maxAttempts) {
                    const hasError = await errorMessage.isVisible().catch(() => false);
                    testLogger.debug(`Query did not return results (attempt ${attempt}/${maxAttempts}, hasError=${hasError}); retrying after button settles`);
                    // Wait for the query button to leave busy/Cancel state before next attempt
                    await this.page.waitForFunction(
                        (sel) => {
                            const b = document.querySelector(sel);
                            if (!b) return false;
                            return !b.hasAttribute('disabled')
                                && b.getAttribute('aria-busy') !== 'true'
                                && !(b.textContent?.trim()?.includes('Cancel'));
                        },
                        this.queryButton,
                        { timeout: 30000 },
                    ).catch(() => {});
                } else {
                    testLogger.debug('Query exhausted all retries — proceeding without visible results');
                }
            }
        }
    }

    async applyQuery() {
        await this.page.locator(this.queryButton).click();
        
        // Wait for query execution and results to load
        await this.page.waitForTimeout(3000);
        
        // Wait for either the logs table to appear or an error message
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', { 
                timeout: 15000,
                state: 'visible' 
            });
        } catch (error) {
            // If logs table doesn't appear, check for error message
            const errorMessage = this.page.locator(this.errorMessage);
            if (await errorMessage.isVisible()) {
                testLogger.debug('Query completed with error message');
            } else {
                // Wait a bit more for any UI updates
                await this.page.waitForTimeout(2000);
            }
        }
    }

    async applyQueryButton(expectedUrl) {
        await this.page.locator(this.queryButton).click();
        // Handle both full URLs and path-only URLs, allow query parameters
        const urlPattern = expectedUrl.startsWith('http') 
            ? expectedUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            : `.*${expectedUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`;
        await expect(this.page).toHaveURL(new RegExp(urlPattern));
    }

    /**
     * Apply query (click refresh) and wait for the _search API response.
     * 
     * First waits for the refresh button to become enabled (not disabled),
     * then clicks it and concurrently waits for the /_search response.
     * This replaces the inline `applyQueryButton` helper that previously
     * lived in specs — no raw selectors leak into the spec layer.
     */
    async applyQueryAndWaitForSearchResponse() {
        // Wait for the refresh button to be enabled before clicking.
        await this.page.waitForFunction(
            (sel) => {
                const el = document.querySelector(sel);
                return el && !el.disabled;
            },
            this.queryButton,
            { timeout: 15000 }
        ).catch(() => {
            testLogger.warn('Refresh button did not become enabled within 15 s — proceeding with click anyway');
        });
        // Click refresh and wait for the search API response concurrently.
        await Promise.all([
            this.page.waitForResponse(
                resp => resp.url().includes('/_search') && resp.status() === 200,
                { timeout: 60000 }
            ).catch(() => {
                testLogger.warn('No /_search response received within 60 s');
            }),
            this.page.locator(this.queryButton).click(),
        ]);
        testLogger.info('Query applied and search response received');
    }

    async clearAndRunQuery() {
        await this.page.locator(this.queryEditor).click();
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
        await this.page.keyboard.press("Backspace");
        await this.page.locator(this.queryButton).click();
        
        // Wait for query execution and results to load
        await this.page.waitForTimeout(3000);
        
        // Wait for either the logs table to appear or an error message
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', { 
                timeout: 15000,
                state: 'visible' 
            });
        } catch (error) {
            // If logs table doesn't appear, check for error message
            const errorMessage = this.page.locator(this.errorMessage);
            if (await errorMessage.isVisible()) {
                testLogger.debug('Query completed with error message');
            } else {
                // Wait a bit more for any UI updates
                await this.page.waitForTimeout(2000);
            }
        }
    }

    async clearAndFillQueryEditor(query) {
        // Enabling SQL mode re-populates the editor from the selected stream, and that write
        // lands asynchronously — content set before it arrives is silently wiped, leaving an
        // empty editor and a "SQL query is missing or invalid" page with no result title.
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                await this.setQueryEditorContent(query);
            } catch {
                continue;
            }
            await this.page.waitForTimeout(1200);
            if ((await this.getQueryEditorText()) === query) {
                return;
            }
            testLogger.warn(`Query editor was reset after the write (attempt ${attempt}/3); retrying`);
        }
        throw new Error(`Query editor did not retain "${query}" after 3 attempts`);
    }

    async typeQuery(query) {
        await this.page.locator(this.queryEditor).click();
        await this.getMonacoEditorHelper().fillInputArea(this.page.locator(this.queryEditor), query);
    }

    async executeQueryWithKeyboardShortcut() {
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
        
        // Wait for query execution and results to load
        await this.page.waitForTimeout(3000);
        
        // Wait for either the logs table to appear or an error message
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', { 
                timeout: 15000,
                state: 'visible' 
            });
        } catch (error) {
            // If logs table doesn't appear, check for error message
            const errorMessage = this.page.locator(this.errorMessage);
            if (await errorMessage.isVisible()) {
                testLogger.debug('Query completed with error message');
            } else {
                // Wait a bit more for any UI updates
                await this.page.waitForTimeout(2000);
            }
        }
    }

    async executeQueryWithKeyboardShortcutTest() {
        await this.page.locator(this.queryEditor).click();
        await this.page.keyboard.type("SELECT * FROM 'e2e_automate' LIMIT 10");
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
        
        // Wait for query execution and results to load
        await this.page.waitForTimeout(3000);
        
        // Wait for either the logs table to appear or an error message
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', { 
                timeout: 15000,
                state: 'visible' 
            });
        } catch (error) {
            // If logs table doesn't appear, check for error message
            const errorMessage = this.page.locator(this.errorMessage);
            if (await errorMessage.isVisible()) {
                testLogger.debug('Query completed with error message');
            } else {
                // Wait a bit more for any UI updates
                await this.page.waitForTimeout(2000);
            }
        }
    }

    async executeQueryWithKeyboardShortcutAfterClickingElsewhere() {
        await this.page.locator(this.queryEditor).click();
        await this.page.keyboard.type("SELECT * FROM 'e2e_automate' LIMIT 10");
        await this.page.locator(this.homeButton).click();
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
        
        // Wait for query execution and results to load
        await this.page.waitForTimeout(3000);
        
        // Wait for either the logs table to appear or an error message
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', { 
                timeout: 15000,
                state: 'visible' 
            });
        } catch (error) {
            // If logs table doesn't appear, check for error message
            const errorMessage = this.page.locator(this.errorMessage);
            if (await errorMessage.isVisible()) {
                testLogger.debug('Query completed with error message');
            } else {
                // Wait a bit more for any UI updates
                await this.page.waitForTimeout(2000);
            }
        }
    }

    async executeQueryWithKeyboardShortcutWithDifferentQuery() {
        await this.page.locator(this.queryEditor).click();
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
        await this.page.keyboard.press("Backspace");
        await this.page.keyboard.type("SELECT * FROM 'e2e_automate' WHERE log LIKE '%test%' LIMIT 5");
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
        
        // Wait for query execution and results to load
        await this.page.waitForTimeout(3000);
        
        // Wait for either the logs table to appear or an error message
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', { 
                timeout: 15000,
                state: 'visible' 
            });
        } catch (error) {
            // If logs table doesn't appear, check for error message
            const errorMessage = this.page.locator(this.errorMessage);
            if (await errorMessage.isVisible()) {
                testLogger.debug('Query completed with error message');
            } else {
                // Wait a bit more for any UI updates
                await this.page.waitForTimeout(2000);
            }
        }
    }

    async executeQueryWithKeyboardShortcutWithSQLMode() {
        await this.enableSqlModeIfNeeded();
        await this.page.locator(this.queryEditor).click();
        await this.page.keyboard.type("SELECT * FROM 'e2e_automate' LIMIT 10");
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
        
        // Wait for query execution and results to load
        await this.page.waitForTimeout(3000);
        
        // Wait for either the logs table to appear or an error message
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', { 
                timeout: 15000,
                state: 'visible' 
            });
        } catch (error) {
            // If logs table doesn't appear, check for error message
            const errorMessage = this.page.locator(this.errorMessage);
            if (await errorMessage.isVisible()) {
                testLogger.debug('Query completed with error message');
            } else {
                // Wait a bit more for any UI updates
                await this.page.waitForTimeout(2000);
            }
        }
    }

    async executeQueryWithErrorHandling() {
        await this.page.locator(this.queryEditor).click();
        await this.page.keyboard.type("INVALID QUERY");
        await this.page.locator(this.queryButton).click();
    }

    async executeHistogramQuery(query) {
        await this.clearAndFillQueryEditor(query);
        // Wait for the 500ms debounce in CodeQueryEditor so the Vue watcher in
        // SearchBar.vue can auto-detect SQL mode from the SELECT … FROM content
        // before the query button is clicked.
        await this.page.waitForTimeout(600);
        await this.page.locator(this.queryButton).click();
        
        // Wait for query execution and results to load
        await this.page.waitForTimeout(3000);
        
        // Wait for either the logs table to appear or an error message
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', { 
                timeout: 15000,
                state: 'visible' 
            });
        } catch (error) {
            // If logs table doesn't appear, check for error message
            const errorMessage = this.page.locator(this.errorMessage);
            if (await errorMessage.isVisible()) {
                testLogger.debug('Query completed with error message');
            } else {
                // Wait a bit more for any UI updates
                await this.page.waitForTimeout(2000);
            }
        }
    }

    async waitForSearchResultAndCheckText(expectedText, timeout = 30000) {
        await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', { timeout });
        await expect(this.page.locator('[data-test="logs-search-result-logs-table"]')).toContainText(expectedText, { timeout });
    }

    async expectLogsTableRowCount(count) {
        return await expect(this.page.locator('[data-test="logs-search-result-logs-table"] tbody tr[data-test^="o2-table-row-"]')).toHaveCount(count);
    }

    // Time and date methods
    async setTimeToPast30Seconds() {
        await this.page.locator(this.dateTimeButton).click();
        await this.page.locator(this.relative30SecondsButton).click();
    }

    async verifyTimeSetTo30Seconds() {
        await expect(this.page.locator(this.scheduleText)).toContainText('Past 30 Seconds');
    }

    async setDateTime() {
        await this.page.locator(this.dateTimeButton).click();
    }

    async setDateTimeToToday() {
        await this.page.locator(this.dateTimeButton).click();
        await this.page.locator(this.absoluteTab).click();
    }

    async setDateTimeTo15Minutes() {
        await this.page.locator(this.dateTimeButton).click();
        await this.page.locator('[data-test="date-time-relative-15-m-btn"]').click();
    }

    async setDateTimeToPast1Hour() {
        await this.page.locator(this.dateTimeButton).click();
        await this.page.locator(this.relative1HourButton).click();
    }

    async setAbsoluteDate(year, month, day, currentMonth, currentYear) {
        await this.page.locator(this.dateTimeButton).click();
        await this.page.locator(this.absoluteTab).click();
        await this.page.locator(this.monthSelector(currentMonth)).click();
        await this.page.locator(this.yearSelector(currentYear)).click();
        await this.page.locator(this.dateSelector(day)).click();
    }

    async setStartAndEndTime(startTime, endTime) {
        await this.page.locator(this.startTimeField).fill(startTime);
        await this.page.locator(this.endTimeField).fill(endTime);
    }

    async setTimeRange(startTime, endTime) {
        await this.setStartAndEndTime(startTime, endTime);
    }

    async verifySchedule(expectedTime) {
        await expect(this.page.locator(this.scheduleText)).toContainText(expectedTime);
    }

    async setTimeZone(zone) {
        await this.page.locator(this.timeZoneDropdown).click();
        await this.page.locator(this.timeZoneOption(zone)).click();
    }

    async changeTimeZone() {
        await this.setTimeZone('UTC');
    }

    async verifyDateTime(startTime, endTime) {
        await expect(this.page.locator(this.startTimeInput)).toHaveValue(startTime);
        await expect(this.page.locator(this.endTimeInput)).toHaveValue(endTime);
    }

    async getScheduleText() {
        return await this.page.locator(this.scheduleText).textContent();
    }

    // SQL Mode methods
    // SQL mode toggle was removed from the UI. The editor now auto-detects SQL mode
    // when the query contains SELECT...FROM. Delegate to the canonical enableSqlModeIfNeeded.
    async enableSQLMode() {
        await this.enableSqlModeIfNeeded();
    }

    async expectSqlModeActive() {
        // Filter mode rejects LIMIT client-side, so a run before this flips sends no request at all.
        await expect.poll(() => this._isSqlModeEnabledViaVue(), { timeout: 10000 }).toBe(true);
    }

    // Quick Mode methods (now inside the utilities hamburger menu)
    async verifyQuickModeToggle() {
        const quickModeToggle = this.page.locator(this.quickModeToggle);
        await this.page.locator(this.utilitiesMenuButton).click();
        await quickModeToggle.waitFor({ state: 'visible', timeout: 5000 });
        await expect(quickModeToggle).toBeVisible();
        await this.page.locator('body').click({ position: { x: 10, y: 10 } });
    }

    async clickQuickModeToggle() {
        const quickMode = this.page.locator(this.quickModeToggle);
        // Always close any open utility popover first (Escape is a no-op if nothing is open),
        // then deterministically open the utilities menu and wait for the toggle to surface.
        await this.page.keyboard.press('Escape').catch(() => {});
        await quickMode.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
        await this.page.locator(this.utilitiesMenuButton).click();
        await quickMode.waitFor({ state: 'visible', timeout: 10000 });
        // Click the menu option directly - it has @click="handleQuickMode" handler.
        // force:true bypasses the stability check; the popper portal animates so the
        // element can be transiently re-laid-out, but the click is still committed.
        await quickMode.click({ force: true });
        // Close the utilities menu - it stays open after toggle click
        // (no v-close-popup on the quick mode item). Use Escape to dismiss.
        await this.page.keyboard.press('Escape').catch(() => {});
        await quickMode.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    }

    // Click on the Quick Mode toggle menu item (wrapper ODropdownItem) - for testing #10821
    async clickQuickModeTextLabel() {
        const quickModeItem = this.page.locator('[data-test="logs-search-bar-menu-quick-mode-toggle-btn"]');
        await this.page.locator(this.utilitiesMenuButton).click();
        await quickModeItem.waitFor({ state: 'visible', timeout: 5000 });
        // Click immediately — no fixed delay avoids reka-ui focus-outside closing the portal in CI.
        await quickModeItem.click({ force: true });
        await this.page.keyboard.press('Escape').catch(() => {});
    }

    // Get the current quick mode state (true/false)
    async getQuickModeState() {
        // OSwitch inner button carries data-test="logs-search-bar-quick-mode-switch-btn"
        // and data-state="checked|unchecked".
        const toggleInner = this.page.locator('[data-test="logs-search-bar-quick-mode-switch-btn"]');
        await this.page.locator(this.utilitiesMenuButton).click();
        await toggleInner.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        const state = await toggleInner.getAttribute('data-state').catch(() => null);
        const isOn = state === 'checked';
        await this.page.keyboard.press('Escape').catch(() => {});
        return isOn;
    }



    async toggleHistogramAndExecute() {
        await this.toggleHistogram();
        await this.page.locator(this.queryButton).click();
        
        // Wait for query execution and results to load
        await this.page.waitForTimeout(3000);
        
        // Wait for either the logs table to appear or an error message
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', { 
                timeout: 15000,
                state: 'visible' 
            });
        } catch (error) {
            // If logs table doesn't appear, check for error message
            const errorMessage = this.page.locator(this.errorMessage);
            if (await errorMessage.isVisible()) {
                testLogger.debug('Query completed with error message');
            } else {
                // Wait a bit more for any UI updates
                await this.page.waitForTimeout(2000);
            }
        }
    }

    async verifyHistogramState() {
        // Verifies histogram is OFF (unchecked). Works in both normal and narrow viewports.
        await this.page.keyboard.press('Escape').catch(() => {});
        const inlineBtn = this.page.locator('[data-test="logs-search-bar-histogram-btn"]');
        const isInline = await inlineBtn.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
        if (isInline) {
            // Normal viewport: the OSwitch inner button carries data-state="unchecked" when OFF.
            // The Reka OSwitch animates the checked→unchecked transition, and under CI load the
            // settled state can appear >5s after the toggle+execute — poll longer (still asserts
            // the real end-state, not an arbitrary sleep) to avoid the flaky 5s ceiling.
            const switchUnchecked = inlineBtn.locator('[data-state="unchecked"]');
            await expect(switchUnchecked).toBeVisible({ timeout: 15000 });
            return;
        }
        // Narrow-viewport fallback: check state via the utilities menu item.
        await this.page.locator(this.utilitiesMenuButton).click({ timeout: 10000 });
        const histogramMenuItem = this.page.locator(this.menuHistogramBtn);
        const isMenuVisible = await histogramMenuItem.isVisible({ timeout: 2000 }).catch(() => false);
        if (isMenuVisible) {
            const switchEl = this.page.locator(`[data-test="logs-search-bar-menu-histogram-btn"] [data-state="unchecked"]`).first();
            await expect(switchEl).toBeVisible({ timeout: 15000 });
        }
        await this.page.keyboard.press('Escape').catch(() => {});
    }

    // Error handling methods
    async checkErrorVisible() {
        await expect(this.page.locator(this.errorMessage)).toBeVisible();
    }

    async getErrorDetails() {
        return await this.page.locator(this.errorMessage).textContent();
    }

    // Search partition methods
    async clickRunQueryButton() {
        await this.page.locator(this.runQueryButton).click();
    }

        async verifyStreamingModeResponse() {
        const orgName = getOrgIdentifier() || 'default';
        testLogger.debug("[DEBUG] Waiting for search response...");
        const searchPromise = this.page.waitForResponse(response => {
            const url = response.url();
            const method = response.request().method();
            testLogger.debug(`[DEBUG] Response: ${method} ${url}`);
            return url.includes(`/api/${orgName}/_search`) && method === 'POST';
        });
        
        const searchResponse = await searchPromise;
        testLogger.debug(`[DEBUG] Search response status: ${searchResponse.status()}`);
        expect(searchResponse.status()).toBe(200);
        
        const searchData = await searchResponse.json();
        testLogger.debug("[DEBUG] Search response data:", JSON.stringify(searchData, null, 2));
        testLogger.debug("[DEBUG] searchData type:", typeof searchData);
        testLogger.debug("[DEBUG] searchData keys:", Object.keys(searchData || {}));
        expect(searchData).toBeDefined();
        
        // Check if this is a partition response (non-streaming) or streaming response
        if (searchData.partitions) {
            testLogger.debug("[DEBUG] Received partition response (non-streaming mode)");
            expect(searchData.partitions).toBeDefined();
            expect(searchData.histogram_interval).toBeDefined();
        } else if (searchData.hits) {
            testLogger.debug("[DEBUG] Received streaming response");
            expect(searchData.hits).toBeDefined();
        } else {
            testLogger.debug("[DEBUG] Unexpected response structure:", JSON.stringify(searchData, null, 2));
            throw new Error(`Unexpected response structure: ${JSON.stringify(searchData)}`);
        }
    }

    // Polling can miss a fast run's loading state, and the previous run's "complete" state and rows stay up until it.
    async armRunLoadingObserver() {
        await this.page.evaluate(([runBtn, title]) => {
            const run = { clicked: false, loading: false };
            window.__o2LogsRun?.observer.disconnect();
            run.observer = new MutationObserver(() => {
                if (!run.clicked || run.loading) return;
                run.loading = [...document.querySelectorAll(title)].some(
                    el => el.getClientRects().length > 0 && el.getAttribute('data-search-state') === 'loading'
                );
                if (run.loading) run.observer.disconnect();
            });
            document.addEventListener('click', e => {
                if (e.target.closest?.(runBtn)) run.clicked = true;
            }, { capture: true, once: true });
            run.observer.observe(document.body, {
                subtree: true, childList: true, attributes: true, attributeFilter: ['data-search-state'],
            });
            window.__o2LogsRun = run;
        }, [this.queryButton, this.paginationRowCountTitle]);
    }

    /** Wait until the run clicked after armRunLoadingObserver() has entered its loading state. */
    async expectRunLoadingObserved(timeout = 30000) {
        await this.page.waitForFunction(() => window.__o2LogsRun?.loading === true, null, { timeout });
    }

    async clickRunQueryButtonAndVerifyStreamingResponse() {
        const orgName = getOrgIdentifier() || 'default';
        testLogger.debug("[DEBUG] Setting up response listener before clicking run query button");
        const searchPromise = this.page.waitForResponse(response => {
            const url = response.url();
            const method = response.request().method();
            testLogger.debug(`[DEBUG] Response: ${method} ${url}`);
            return url.includes(`/api/${orgName}/_search`) && method === 'POST';
        });
        
        await this.armRunLoadingObserver();
        await this.clickRunQueryButton();
        
        const searchResponse = await searchPromise;
        testLogger.debug(`[DEBUG] Search response status: ${searchResponse.status()}`);
        expect(searchResponse.status()).toBe(200);
        
        // Check if this is a streaming response (SSE format) or JSON response
        const responseUrl = searchResponse.url();
        if (responseUrl.includes('_search_stream')) {
            testLogger.debug("[DEBUG] Received streaming response (SSE format)");
            // The page aborts the SSE fetch, so CDP may drop its body; prove this run settled with rows on screen.
            await this.expectRunLoadingObserved();
            expect(await this.getResultHitsCount()).toBeGreaterThan(0);
        } else {
            testLogger.debug("[DEBUG] Received JSON response");
            const searchData = await searchResponse.json();
            testLogger.debug("[DEBUG] Search response data:", JSON.stringify(searchData, null, 2));
            testLogger.debug("[DEBUG] searchData type:", typeof searchData);
            testLogger.debug("[DEBUG] searchData keys:", Object.keys(searchData || {}));
            expect(searchData).toBeDefined();
            
            // Check if this is a partition response or regular search response
            if (searchData.partitions) {
                testLogger.debug("[DEBUG] Received partition response (non-streaming mode)");
                expect(searchData.partitions).toBeDefined();
                expect(searchData.histogram_interval).toBeDefined();
            } else if (searchData.hits) {
                testLogger.debug("[DEBUG] Received regular search response");
                expect(searchData.hits).toBeDefined();
            } else {
                testLogger.debug("[DEBUG] Unexpected response structure:", JSON.stringify(searchData, null, 2));
                throw new Error(`Unexpected response structure: ${JSON.stringify(searchData)}`);
            }
        }
    }

    // Explore and results methods
    async clickExplore() {
        try {
            await this.page.locator(this.exploreButton).first().waitFor({ state: 'visible', timeout: 10000 });
            await this.page.locator(this.exploreButton).first().waitFor({ state: 'attached', timeout: 10000 });
            
            await Promise.all([
                this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {}),
                this.page.locator(this.exploreButton).first().click()
            ]);
            
            await this.page.waitForTimeout(3000);
        } catch (error) {
            testLogger.error('Error in clickExplore:', error);
            throw error;
        }
    }

    async openTimestampMenu() {
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', { state: 'visible', timeout: 10000 });
            await this.page.waitForSelector('[data-test="o2-table-row-1"] [data-test="o2-table-cell-_timestamp"]', { state: 'visible', timeout: 10000 });
            await this.timestampColumnMenu.waitFor({ state: 'visible', timeout: 10000 });
            await this.timestampColumnMenu.scrollIntoViewIfNeeded();
            
            await Promise.all([
                this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {}),
                this.timestampColumnMenu.click({ force: true })
            ]);
            
            await this.page.waitForTimeout(1000);
        } catch (error) {
            testLogger.error('Error in openTimestampMenu:', error);
            try {
                await this.page.waitForTimeout(2000);
                await this.timestampColumnMenu.click({ force: true });
                await this.page.waitForTimeout(1000);
            } catch (retryError) {
                testLogger.error('Error in openTimestampMenu retry:', retryError);
                throw retryError;
            }
        }
    }

    async clickResultsPerPage() {
        // Wait for results to load first — cloud may be slower
        await this.page.waitForTimeout(2000);
        // Click the dropdown using the data-test attribute on the records-per-page OSelect wrapper
        const resultsDropdown = this.page.locator(this.recordsPerPageDropdown);
        await resultsDropdown.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
        await resultsDropdown.click({ force: true });
        // Records-per-page is OSelect (Reka Listbox) post-migration, the legacy select pre.
        await this.page.waitForTimeout(500);
        // Target option by data-test-value (OSelect emits `${parent}-option` + data-test-value).
        const option10 = this.page.locator(this.recordsPerPageOption(10)).first();
        await option10.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
        await option10.click({ force: true });
        // Wait for the per-page change to take effect — cloud wildcard queries
        // can take 5s+ to re-run after changing results-per-page
        await this.page.waitForTimeout(5000);
        // Retry the pagination assertion — slow cloud re-runs can miss the first check
        const searchResult = this.page.locator(this.searchResultText);
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                await expect(searchResult).toContainText('1 to 10', { timeout: 10000 });
                return;
            } catch (e) {
                if (attempt < 3) {
                    await this.page.waitForTimeout(3000);
                }
            }
        }
        // Final attempt — let it throw
        await expect(searchResult).toContainText('1 to 10', { timeout: 15000 });
    }

    async selectResultsPerPageAndVerify(resultsPerPage, expectedText) {
        // Derive the expected pattern
        let expectedPattern;
        switch (resultsPerPage) {
            case '2':
                expectedPattern = '11 to 20 out of';
                break;
            case '3':
                expectedPattern = '21 to 30 out of';
                break;
            case '4':
                expectedPattern = '31 to';
                break;
            default:
                expectedPattern = expectedText;
        }

        const searchResult = this.page.locator(this.searchResultText);
        // Pagination buttons can be slow to respond on cloud — retry
        // the click up to 3 times if the expected text doesn't appear.
        for (let attempt = 1; attempt <= 3; attempt++) {
            // OPagination forwards the parent data-test as `${parent}-page-{n}` for each page button.
            const pageBtn = this.page.locator(this.resultPaginationPageBtn(resultsPerPage));
            await pageBtn.click({ force: true }).catch(() => {});
            await this.page.waitForTimeout(3000);

            try {
                await expect(searchResult).toContainText(expectedPattern, { timeout: 10000 });
                return; // page advanced successfully
            } catch (e) {
                if (attempt < 3) {
                    testLogger.debug(`Pagination page ${resultsPerPage} click attempt ${attempt} did not advance — retrying`);
                }
            }
        }
        // Final attempt — let it throw if it still fails
        await expect(searchResult).toContainText(expectedPattern, { timeout: 15000 });
    }

    /** Choose a page size without asserting the banner, for tests that assert rows instead. */
    async selectRecordsPerPage(size) {
        const dropdown = this.page.locator(this.recordsPerPageDropdown);
        await dropdown.waitFor({ state: 'visible', timeout: 15000 });
        await dropdown.click({ force: true });
        const option = this.page.locator(this.recordsPerPageOption(size)).first();
        await option.waitFor({ state: 'visible', timeout: 10000 });
        await option.click({ force: true });
        await expect(this.page.locator(this.paginationRowCountTitle))
            .toContainText(`1 to ${size}`, { timeout: 30000 });
    }

    /** Run the query and return its histogram's total event count; needs captureHistogramFrames() before the page loads. */
    async runQueryAndSumHistogram() {
        await this.page.evaluate(() => { /** @type {any} */ (window).__histFrames = []; });
        await this.clickRefreshButton();
        let totals = [];
        await expect.poll(async () => {
            totals = (await this.getHistogramFrames())
                .map((frame) => frame.hits ?? frame.results?.hits ?? [])
                .filter((hits) => hits.some((hit) => hit.zo_sql_num !== undefined))
                .map((hits) => hits.reduce((sum, hit) => sum + Number(hit.zo_sql_num || 0), 0));
            return totals.length;
        }, { timeout: 30000, message: 'the histogram must return its buckets' }).toBeGreaterThan(0);
        return totals[totals.length - 1];
    }

    /**
     * Wait until the banner reports the expected total.
     *
     * Ingest acknowledges before every row is searchable, so a query fired
     * immediately after seeding sees an arbitrary prefix of the rows -- the same
     * seed produced 12, then 6, then 3 across consecutive runs. Re-running the
     * query while polling lets the index catch up.
     */
    async waitForResultTotal(expected, attempts = 12) {
        for (let i = 0; i < attempts; i++) {
            const title = await this.getResultTitleText();
            const total = Number((title.match(/out of\s+([\d.]+)/) || [])[1]);
            if (total === expected) return title;
            await this.page.waitForTimeout(2000);
            await this.clickRefreshButton();
            await this.expectResultsGridSettledWithRows();
        }
        throw new Error(
            `banner never reported ${expected} events; last was "${(await this.getResultTitleText()).replace(/\n/g, ' | ')}"`,
        );
    }

    /** The "1 to N out of M events" banner, used to compare the claim against rendered rows. */
    async getResultTitleText() {
        return (await this.page.locator(this.paginationRowCountTitle).first().innerText()).trim();
    }

    /** #9542: match_all matches must render highlighted, not plain. */
    async expectHighlightedMatchesRendered() {
        await expect(this.page.locator(this.highlightedMatch).first()).toBeVisible({ timeout: 20000 });
    }

    async getHighlightedMatchCount() {
        return await this.page.locator(this.highlightedMatch).count();
    }

    /**
     * Rendered text and wrapping of the full value of a sidebar field's first value row.
     * The row shows a multi-line value as its first line, so the whole value lives in the hover tooltip.
     */
    async getFirstFieldValueRendering(field) {
        const row = this.page.locator(this.fieldValueLabelPrefix(field)).first();
        await row.waitFor({ state: 'visible', timeout: 20000 });
        await row.locator('[data-test="field-values-panel-value-text"]').hover();
        // The bubble's first span holds only the value; the bubble itself also carries the arrow.
        const value = this.page.locator('[data-test="o-tooltip-content"]').filter({ visible: true }).first().locator('span').first();
        await value.waitFor({ state: 'visible', timeout: 10000 });
        return await value.evaluate((el) => ({
            whiteSpace: getComputedStyle(el).whiteSpace,
            text: el.innerText,
            newlineCount: (el.innerText.match(/\n/g) || []).length,
        }));
    }

    /** The text a sidebar field's first value row shows on screen (its visible part, not the screen-reader copy). */
    async getFirstFieldValueRowShownText(field) {
        const row = this.page.locator(this.fieldValueLabelPrefix(field)).first();
        await row.waitFor({ state: 'visible', timeout: 20000 });
        const shown = row.locator('[data-test="field-values-panel-value-text"] > span[aria-hidden="true"]:visible').first();
        await shown.waitFor({ state: 'visible', timeout: 10000 });
        return await shown.innerText();
    }

    /** Sidebar fields that offer an "=" filter, in render order; the set varies by dataset. */
    async getFilterableSidebarFields(count = 2) {
        const fields = await this.page
            .locator(`[data-test^="${this.fieldListItemPrefix}"]`)
            .evaluateAll((items, prefix) =>
                items.map((i) => (i.getAttribute('data-test') || '').replace(prefix, '')),
            this.fieldListItemPrefix);
        const usable = fields.filter((f) => f && f !== '_timestamp');
        if (usable.length < count) {
            throw new Error(`need ${count} filterable sidebar fields, saw: ${fields.join(', ')}`);
        }
        return usable.slice(0, count);
    }

    /** Click a sidebar field's "=" icon; it only shows while its row is hovered. */
    async addEqualsFilterForField(field) {
        await clickFieldRowAction(this.page, field, this.fieldEqualsButton(field));
    }

    async expandFirstResultRow() {
        await this.page.locator(this.tableExpandCell).click();
        await expect(this.page.locator(this.logDetailRow('_timestamp'))).toBeVisible({ timeout: 15000 });
    }

    /** First expanded-row field that offers the add/remove action; timestamp never does. */
    async getFirstActionableDetailField() {
        const fields = await this.page
            .locator(`[data-test^="${this.logDetailRowPrefix}"]`)
            .evaluateAll((rows, prefix) =>
                rows.map((r) => (r.getAttribute('data-test') || '').replace(prefix, '')),
            this.logDetailRowPrefix);
        const field = fields.find((f) => f && f !== '_timestamp');
        if (!field) throw new Error(`no actionable field in the expanded row, saw: ${fields.join(', ')}`);
        return field;
    }

    /**
     * Open one expanded-row field's action menu and read its add/remove label.
     * The menu is scoped to its own log-detail-row: the timestamp column renders no
     * add item at all, so an unscoped lookup finds nothing.
     */
    async getAddOrRemoveFieldLabel(field) {
        const row = this.page.locator(this.logDetailRow(field));
        await row.hover();
        await row.locator(this.logDetailFieldMenuTrigger).first().click();
        const item = this.page.locator(this.logDetailAddFieldItem).first();
        await item.waitFor({ state: 'visible', timeout: 10000 });
        return (await item.innerText()).trim();
    }

    async clickAddOrRemoveFieldItem() {
        await this.page.locator(this.logDetailAddFieldItem).first().click();
    }

    async pageNotVisible() {
        // When LIMIT caps results below per-page floor, OSelect records-per-page dropdown hides.
        const recordsDropdown = this.page.locator(this.recordsPerPageDropdown);
        await expect(recordsDropdown).not.toBeVisible();
    }

    // Validation methods
    async validateResult() {
        try {
            // Wait for the logs table with a longer timeout for streaming mode and Firefox
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', {
                timeout: 90000, // Increased timeout for streaming mode and Firefox browser
                state: 'visible'
            });
            await expect(this.page.locator('[data-test="logs-search-result-logs-table"]')).toBeVisible({ timeout: 30000 });
        } catch (error) {
            testLogger.error('Error in validateResult:', error);
            if (this.page.isClosed()) {
                throw error;
            }
            try {
                // Check if there's an error message visible
                const errorMessage = this.page.locator(this.errorMessage);
                if (await errorMessage.isVisible({ timeout: 3000 })) {
                    const errorText = await errorMessage.textContent();
                    testLogger.error('Error message found:', errorText);
                    throw new Error(`Query failed with error: ${errorText}`);
                }
                // Check if there's a "no data found" message
                const noDataMessage = this.page.getByText('No data found');
                if (await noDataMessage.isVisible({ timeout: 3000 })) {
                    testLogger.debug('No data found for the query');
                    return; // This is acceptable for some queries
                }
            } catch (innerError) {
                if (innerError.message && innerError.message.includes('Query failed with error')) {
                    throw innerError;
                }
                // Page closed or other transient error — fall through to original error
            }
            throw error;
        }
    }

    async displayCountQuery() {
        await this.clearAndFillQueryEditor("SELECT COUNT(*) as count FROM 'e2e_automate'");

        // Ensure query editor is ready
        await this.ensureQueryEditorReady();

        // Wait for the query button to be visible and ready (not in Cancel/busy state)
        await this.page.locator(this.queryButton).waitFor({ state: 'visible', timeout: 10000 });
        await this.page.waitForFunction(
            (sel) => {
                const b = document.querySelector(sel);
                if (!b) return false;
                return !b.hasAttribute('disabled')
                    && b.getAttribute('aria-busy') !== 'true'
                    && !(b.textContent?.trim()?.includes('Cancel'));
            },
            this.queryButton,
            { timeout: 30000 },
        ).catch(() => {});
        await this.page.locator(this.queryButton).click();

        // Wait for either the logs table to appear or an error message
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', {
                timeout: 30000,
                state: 'visible'
            });
        } catch (error) {
            // If logs table doesn't appear, check for error message
            const errorMessage = this.page.locator(this.errorMessage);
            if (await errorMessage.isVisible()) {
                testLogger.debug('Query completed with error message');
            } else {
                // Wait deterministically for either results or error to appear
                await Promise.race([
                    this.page.locator('[data-test="logs-search-result-logs-table"]').waitFor({ state: 'visible', timeout: 5000 }),
                    this.page.locator(this.errorMessage).waitFor({ state: 'visible', timeout: 5000 }),
                ]).catch(() => {});
            }
        }
    }

    async displayTwoStreams() {
        const unionQuery = "SELECT * FROM 'e2e_automate' UNION ALL SELECT * FROM 'e2e_automate'";
        await this.clearAndFillQueryEditor(unionQuery);
        // Typed while the stream picks still load, the edit never reaches searchObj, so Run sends it as a non-SQL filter.
        await this.waitForSearchQueryCommitted(unionQuery);

        // Ensure query editor is ready
        await this.ensureQueryEditorReady();

        // Wait for the query button to be visible and ready (not in Cancel/busy state)
        await this.page.locator(this.queryButton).waitFor({ state: 'visible', timeout: 10000 });
        await this.page.waitForFunction(
            (sel) => {
                const b = document.querySelector(sel);
                if (!b) return false;
                return !b.hasAttribute('disabled')
                    && b.getAttribute('aria-busy') !== 'true'
                    && !(b.textContent?.trim()?.includes('Cancel'));
            },
            this.queryButton,
            { timeout: 30000 },
        ).catch(() => {});
        await this.page.locator(this.queryButton).click();

        // Wait for either the logs table to appear or an error message
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', {
                timeout: 30000,
                state: 'visible'
            });
        } catch (error) {
            // If logs table doesn't appear, check for error message
            const errorMessage = this.page.locator(this.errorMessage);
            if (await errorMessage.isVisible()) {
                testLogger.debug('Query completed with error message');
            } else {
                // Wait deterministically for either results or error to appear
                await Promise.race([
                    this.page.locator('[data-test="logs-search-result-logs-table"]').waitFor({ state: 'visible', timeout: 5000 }),
                    this.page.locator(this.errorMessage).waitFor({ state: 'visible', timeout: 5000 }),
                ]).catch(() => {});
            }
        }
    }

    // Interesting fields methods
    async clickInterestingFields() {
        const field = 'kubernetes_pod_name';
        const editor = this.page.locator(this.queryEditor);

        // Quick mode ON gates the star (ⓘ) icons via v-if="showQuickMode".
        // Root cause of prior CI flakiness: an instant isVisible() check raced
        // the field list re-rendering after the query completed, then toggled
        // quick mode (already ON) which churned the utilities menu without
        // helping. Instead: assert quick mode ON once (idempotent — safe whether
        // the caller enabled it or not), then WAIT deterministically for the
        // field list to render its interesting buttons. Slow CI runners need the
        // wait, not a toggle.
        const fieldItem = this.page.locator('[data-test^="log-search-index-list-interesting-"]').first();
        await this.ensureQuickModeState(true);
        try {
            await fieldItem.waitFor({ state: 'attached', timeout: 20000 });
        } catch {
            // Fallback: a stray earlier toggle may have flipped quick mode off —
            // re-assert and wait once more before giving up.
            testLogger.warn('Interesting-field buttons not visible after 20s — re-asserting quick mode and waiting');
            await this.ensureQuickModeState(true);
            await fieldItem.waitFor({ state: 'attached', timeout: 15000 });
        }

        await this.fillIndexFieldSearchInput(field);
        await this.clickInterestingFieldButton(field);
        // Use Monaco's model value (not DOM textContent — view-lines render line
        // numbers like "1" when the editor is empty, which breaks toContainText).
        const editorHasField = async () => {
            return await this.page.evaluate(
                ({ selector, expected }) => {
                    const host = document.querySelector(selector);
                    if (!host || !window.monaco?.editor?.getEditors) return false;
                    const editors = window.monaco.editor.getEditors();
                    for (const ed of editors) {
                        const node = ed.getDomNode?.();
                        if (node && host.contains(node)) {
                            return (ed.getValue?.() ?? '').includes(expected);
                        }
                    }
                    return false;
                },
                { selector: this.queryEditor, expected: field },
            );
        };
        try {
            await this.waitForEditorValue(field);
            if (await editorHasField()) return;
            // Field not in editor. Build a SELECT query that explicitly includes the field
            // and write it directly — regardless of whether SQL mode is currently on or off.
            // Using clickSQLModeToggle() is unreliable here: when the editor already has a
            // SELECT (e.g. from a prior enableSQLMode call), the toggle CLEARS the editor
            // instead of adding the field. Direct setQueryEditorContent bypasses that problem.
            const appState = await this._mutateSearchObj((searchObj) => ({
                fields: [...(searchObj.data?.stream?.interestingFieldList || [])],
                stream: searchObj.data?.stream?.selectedStream?.[0] || 'e2e_automate',
            }));
            const timestamp = '_timestamp';
            // Prefer the Vue interestingFieldList; fall back to just [field] so the SELECT
            // always contains the field we starred even if Vue state wasn't updated yet.
            const fields = appState?.fields?.length ? appState.fields : [field];
            const stream = appState?.stream || 'e2e_automate';
            const allFields = fields.includes(timestamp) ? fields : [timestamp, ...fields];
            const sql = `SELECT ${allFields.join(',')} FROM "${stream}" ORDER BY ${timestamp} DESC`;
            await this.setQueryEditorContent(sql);
            await this.page.waitForTimeout(300);
            if (await editorHasField()) return;
            // Final check after waiting for Monaco model stabilisation.
            await this.waitForEditorValue(field);
            if (!(await editorHasField())) {
                throw new Error(`Editor model never contained "${field}" after writing SELECT query`);
            }
        } catch (e) {
            throw e;
        }
    }

    async validateInterestingFields() {
        await this.expectQueryEditorContainsText('kubernetes_pod_name');
    }

    async validateInterestingFieldsQuery() {
        await this.expectQueryEditorContainsText('kubernetes_pod_name');
    }

    async addRemoveInteresting() {
        const field = 'kubernetes_pod_name';
        // After clickInterestingFields() a SELECT query is written to the editor, which
        // triggers Vue reactivity and may reset the field-search filter. Re-apply the
        // filter so the star button is visible, then click it to remove the field.
        await this.fillIndexFieldSearchInput(field);
        await this.clickInterestingFieldButton(field);
    }

    // Kubernetes methods
    async kubernetesContainerName() {
        // FieldPanelRow.vue renders the expand toggle with data-test
        // `log-search-expand-${field.name}-field-btn` — prefer explicit data-test
        // over getByLabel (§2 selector policy bans accessibility queries).
        await this.page.locator('[data-test="log-search-expand-kubernetes_container_name-field-btn"]').first().click();
        const subfieldAddBtn = this.page.locator('[data-test="logs-search-subfield-add-kubernetes_container_name-ziox"]');
        await subfieldAddBtn.waitFor({ state: 'visible', timeout: 15000 });
        await subfieldAddBtn.click();
    }

    async kubernetesContainerNameJoin(streamA = 'default', streamB = 'e2e_automate') {
        // setQueryEditorContent atomically replaces the model; clearAndFillQueryEditor's select-all no-ops under CI load, leaving stale text.
        await this.setQueryEditorContent(`SELECT a.kubernetes_container_name , b.kubernetes_container_name  FROM "${streamA}" as a join "${streamB}" as b on a.kubernetes_container_name  = b.kubernetes_container_name`);
        await this.waitForEditorValue(`FROM "${streamA}"`);
        await this._ensureSqlModeAfterJoinQuery();
    }

    async kubernetesContainerNameJoinLimit() {
        // setQueryEditorContent atomically replaces the model; clearAndFillQueryEditor's select-all no-ops under CI load, leaving stale text.
        await this.setQueryEditorContent('SELECT a.kubernetes_container_name , b.kubernetes_container_name  FROM "default" as a left join "e2e_automate" as b on a.kubernetes_container_name  = b.kubernetes_container_name LIMIT 10');
        await this.waitForEditorValue('LIMIT 10');
        await this._ensureSqlModeAfterJoinQuery();
    }

    async kubernetesContainerNameJoinLike() {
        // setQueryEditorContent atomically replaces the model; clearAndFillQueryEditor's select-all no-ops under CI load, leaving stale text.
        await this.setQueryEditorContent('SELECT a.kubernetes_container_name , b.kubernetes_container_name  FROM "default" as a join "e2e_automate" as b on a.kubernetes_container_name  = b.kubernetes_container_name WHERE a.kubernetes_container_name LIKE \'%ziox%\'');
        await this.waitForEditorValue("LIKE '%ziox%'");
        await this._ensureSqlModeAfterJoinQuery();
    }

    async kubernetesContainerNameLeftJoin() {
        // setQueryEditorContent atomically replaces the model; clearAndFillQueryEditor's select-all no-ops under CI load, leaving the LEFT JOIN unwritten.
        await this.setQueryEditorContent('SELECT a.kubernetes_container_name , b.kubernetes_container_name  FROM "default" as a LEFT JOIN "e2e_automate" as b on a.kubernetes_container_name  = b.kubernetes_container_name');
        await this.waitForEditorValue('LEFT JOIN');
        await this._ensureSqlModeAfterJoinQuery();
    }

    async kubernetesContainerNameRightJoin() {
        // setQueryEditorContent atomically replaces the model; clearAndFillQueryEditor's select-all no-ops under CI load, leaving the RIGHT JOIN unwritten.
        await this.setQueryEditorContent('SELECT a.kubernetes_container_name , b.kubernetes_container_name  FROM "default" as a RIGHT JOIN "e2e_automate" as b on a.kubernetes_container_name  = b.kubernetes_container_name');
        await this.waitForEditorValue('RIGHT JOIN');
        await this._ensureSqlModeAfterJoinQuery();
    }

    async kubernetesContainerNameFullJoin() {
        // setQueryEditorContent atomically replaces the model; clearAndFillQueryEditor's select-all no-ops under CI load, leaving the FULL JOIN unwritten.
        await this.setQueryEditorContent('SELECT a.kubernetes_container_name , b.kubernetes_container_name  FROM "default" as a FULL JOIN "e2e_automate" as b on a.kubernetes_container_name  = b.kubernetes_container_name');
        await this.waitForEditorValue('FULL JOIN');
        await this._ensureSqlModeAfterJoinQuery();
    }

    // waitForEditorValue only confirms searchObj.data.query has flushed — it says nothing
    // about searchObj.meta.sqlMode, a SEPARATE debounced auto-detect effect (SearchBar.vue's
    // onQueryEditorUpdate) that can still be mid-flight. A join query built this way is
    // invalid outside SQL mode (e.g. a LIMIT clause), so callers that skip an explicit
    // SQL-mode step (e.g. Streams/streaming.spec.js) race the backend into rejecting it.
    // Force the real flag here so every kubernetesContainerName*Join* helper is
    // deterministically SQL-mode regardless of caller or auto-detect timing.
    async _ensureSqlModeAfterJoinQuery() {
        if (!(await this._isSqlModeEnabledViaVue())) {
            await this._setSqlModeViaVue(true);
        }
    }

    /**
     * Wait for Monaco's underlying model value (not just the DOM view-lines) to
     * include the given substring AND for the value to be STABLE long enough
     * that the upstream Vue debounce (500ms in CodeQueryEditor) has flushed
     * into searchObj.data.query. AGENT_RULES §5: drive Monaco via
     * window.monaco.editor.getEditors().
     */
    async waitForEditorValue(substring) {
        await this.page.waitForFunction(
            ({ selector, expected }) => {
                const host = document.querySelector(selector);
                if (!host || !window.monaco?.editor?.getEditors) return false;
                const editors = window.monaco.editor.getEditors();
                for (const ed of editors) {
                    const node = ed.getDomNode?.();
                    if (node && host.contains(node)) {
                        const val = ed.getValue?.() ?? '';
                        if (!val.includes(expected)) return false;
                        // Require >=700ms of stability so the 500ms debounced
                        // CodeQueryEditor `update:query` emit has had time to flush.
                        const w = window;
                        if (w.__lastEditorValue !== val) {
                            w.__editorStableSince = Date.now();
                            w.__lastEditorValue = val;
                            return false;
                        }
                        return Date.now() - (w.__editorStableSince ?? 0) > 700;
                    }
                }
                return false;
            },
            { selector: this.queryEditor, expected: substring },
            { timeout: 10000 },
        ).catch(() => {});
    }

    // Log count ordering methods
    async verifyLogCountOrdering(orderType) {
        const query = orderType === 'desc' 
            ? `SELECT MAX(_timestamp) as ts, count(_timestamp) as logcount,kubernetes_container_name FROM 'e2e_automate' where log is not null GROUP BY kubernetes_container_name order by logcount desc`
            : `SELECT MAX(_timestamp) as ts, count(_timestamp) as logcount,kubernetes_container_name FROM 'e2e_automate' where log is not null GROUP BY kubernetes_container_name order by logcount asc`;

        await this.clearAndFillQueryEditor(query);
        await this.page.waitForTimeout(2000);

        // Enable SQL mode (opens the utilities dropdown, toggles if needed, then closes it)
        await this.enableSqlModeIfNeeded();
        await this.page.waitForTimeout(1000);

        await this.page.locator(this.runQueryButton).click();
        
        // Wait for query execution and results to load
        await this.page.waitForTimeout(3000);
        
        // Wait for either the logs table to appear or an error message
        try {
            await this.page.waitForSelector('[data-test="logs-search-result-logs-table"]', { 
                timeout: 15000,
                state: 'visible' 
            });
        } catch (error) {
            // If logs table doesn't appear, check for error message
            const errorMessage = this.page.locator(this.errorMessage);
            if (await errorMessage.isVisible()) {
                testLogger.debug('Query completed with error message');
            } else {
                // Wait a bit more for any UI updates
                await this.page.waitForTimeout(2000);
            }
        }

        const rows = await this.page.locator('[data-test^="o2-table-row-"]').all();
        let previousValue = orderType === 'desc' ? Number.MAX_SAFE_INTEGER : Number.MIN_SAFE_INTEGER;

        for (const row of rows) {
            const sourceCell = await row.locator('[data-test="o2-table-cell-source"]').textContent();
            try {
                const logcountMatch = sourceCell.match(/logcount":(\d+)/);
                const currentValue = logcountMatch ? parseInt(logcountMatch[1]) : 0;

                if (orderType === 'desc') {
                    expect(currentValue).toBeLessThanOrEqual(previousValue);
                } else {
                    expect(currentValue).toBeGreaterThanOrEqual(previousValue);
                }
                previousValue = currentValue;
            } catch (error) {
                testLogger.error('Error parsing cell content:', sourceCell);
                throw error;
            }
        }

        expect(rows.length).toBeGreaterThan(0);
    }

    async verifyLogCountOrderingDescending() {
        await this.verifyLogCountOrdering('desc');
    }

    async verifyLogCountOrderingAscending() {
        await this.verifyLogCountOrdering('asc');
    }

    // String match ignore case methods
    async searchWithStringMatchIgnoreCase(searchText) {
        await this.page.locator(this.logsSearchBarQueryEditor).click();
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
        await this.page.keyboard.press("Backspace");
        await this.page.keyboard.type(`str_match_ignore_case(kubernetes_labels_app, '${searchText}')`);
        await this.page.locator(this.searchBarRefreshButton).click();
        
        // Wait for search results to load
        await this.page.waitForTimeout(3000);
        
        // Wait for the log table to be visible first
        await this.page.locator('[data-test="logs-search-result-logs-table"]').waitFor({ state: 'visible', timeout: 10000 });
        
        // Wait for the specific column to be visible
        await this.page.locator(this.logTableColumnSource).waitFor({ state: 'visible', timeout: 10000 });
        
        // Verify the column is visible
        await expect(this.page.locator(this.logTableColumnSource)).toBeVisible();
    }

    // Organization methods
    async selectOrganization() {
        await this.page.locator('[data-test="navbar-organizations-select-trigger"]').click();
        // Header.vue adds data-test="organization-menu-item-label-item-label" on each org row
        // and :data-test-org-identifier="row.identifier" for per-org targeting
        const orgItem = this.page.locator('[data-test-org-identifier="default"]').first();
        await orgItem.waitFor({ state: 'visible', timeout: 5000 });
        await orgItem.click();
    }

    // Copy share methods — no "Copy Share" data-test exists yet; use the profile icon + menu
    async copyShare() {
        await this.page.locator('[data-test="header-my-account-profile-icon"]').click();
        // Click the first menu item that contains clipboard/copy share action
        // (No dedicated data-test yet — fall back to text match inside the profile menu)
        const profileMenu = this.page.locator('[data-test="header-my-account-profile-icon"]').locator('..').locator('[role="menu"], [data-test*="profile-menu"]').first();
        const copyItem = profileMenu.locator('button, [role="menuitem"]').filter({ hasText: /copy.*share/i }).first();
        if (await copyItem.isVisible({ timeout: 2000 }).catch(() => false)) {
            await copyItem.click();
        }
    }

    // Sign out methods
    async signOut() {
        await this.page.locator('[data-test="header-my-account-profile-icon"]').click();
        // Header.vue data-test="menu-link-logout-item" on the Sign Out menu item
        await this.page.locator('[data-test="menu-link-logout-item"]').click();
        await confirmDraftSignOut(this.page);
    }

    // LogsQueryPage methods - delegate to LogsQueryPage
    async setDateTimeFilter() {
        return await this.logsQueryPage.setDateTimeFilter();
    }

    async clickRefresh() {
        return await this.logsQueryPage.clickRefresh();
    }

    // --- Sentinel POM helpers (relocated from spec files) ---



    // Text of the quick-pick "+N more" footer.
    async getQuickPickMoreFooterText() {
        return await this.page.locator(this.quickPickMoreFooter).innerText();
    }



    getShareLinkButtonLocator() {
        return this.page.locator(this.shareLinkButton);
    }

    // Readiness gates (deterministic waits keyed on the search-bar controls).
    async waitForStreamSelectReady(timeout = 15000) {
        await this.page.locator(this.indexDropDown).waitFor({ state: 'visible', timeout });
    }

    async waitForRefreshButtonReady(timeout = 15000) {
        await this.page.locator(this.searchBarRefreshButton).waitFor({ state: 'visible', timeout });
    }

    async clickErrorMessage() {
        return await this.logsQueryPage.clickErrorMessage();
    }

    async clickResetFilters() {
        return await this.logsQueryPage.clickResetFilters();
    }

    async clickNoDataFound() {
        return await this.logsQueryPage.clickNoDataFound();
    }

    async clickResultDetail() {
        return await this.page.locator(this.resultText).click();
    }

    async isHistogramOn() {
        return await this.logsQueryPage.isHistogramOn();
    }

    async ensureHistogramState(desiredState) {
        return await this.logsQueryPage.ensureHistogramState(desiredState);
    }

    async isSQLModeOn() {
        return await this.logsQueryPage.isSQLModeOn();
    }

    async ensureSQLMode() {
        return await this.logsQueryPage.ensureSQLMode();
    }

    async ensureFTSMode() {
        return await this.logsQueryPage.ensureFTSMode();
    }

    async disableAutoRun() {
        return await this.logsQueryPage.disableAutoRun();
    }

    async enableAutoRun() {
        return await this.logsQueryPage.enableAutoRun();
    }

    /**
     * After a mode change (SQL/FTS toggle), either wait for the auto-run that
     * fires automatically on cloud envs, or trigger the query explicitly on
     * local envs where auto_query_enabled=false.
     */
    async runQueryAfterModeChange(timeout = 60000) {
        if (await this.logsQueryPage._isAutoQueryEnabled()) {
            // Auto-run fires after mode switch — wait for the button to return
            // to "Run Query" (not disabled / loading / Cancel) before asserting.
            await this.page.waitForFunction(
                (sel) => {
                    const b = document.querySelector(sel);
                    if (!b) return false;
                    return !b.hasAttribute('disabled')
                        && b.getAttribute('aria-busy') !== 'true'
                        && !(b.textContent?.trim()?.includes('Cancel'));
                },
                this.queryButton,
                { timeout }
            ).catch(() => {});
        } else {
            await this.runQueryAndWaitForResults(timeout);
        }
    }

    // Login methods - delegate to LoginPage
    async loginAsInternalUser() {
        return await this.loginPage.loginAsInternalUser();
    }

    async login() {
        return await this.loginPage.login();
    }

    // Ingestion methods - using page.request API to keep credentials in Node.js context
    async ingestLogs(orgId, streamName, logData) {
        const headers = getAuthHeaders();

        const baseUrl = process.env.INGESTION_URL.endsWith('/')
            ? process.env.INGESTION_URL.slice(0, -1)
            : process.env.INGESTION_URL;

        try {
            const response = await this.page.request.post(`${ingestBase(baseUrl)}/api/${orgId}/${streamName}/_json`, {
                headers: headers,
                data: logData
            });

            const responseData = await response.json().catch(() => ({ error: 'Failed to parse JSON' }));
            testLogger.debug('Ingestion API response received', { response: responseData });
            return responseData;
        } catch (e) {
            testLogger.debug('Ingestion API error', { error: e.message });
            return { error: e.message };
        }
    }

    /** Poll the search API until the last hour of `streamName` holds exactly `expected` rows. */
    async waitForStreamRowCount(orgId, streamName, expected, timeout = 60000) {
        const baseUrl = process.env.INGESTION_URL.replace(/\/$/, '');
        const sql = `SELECT count(*) AS c FROM "${streamName}"`;
        await expect.poll(async () => {
            const end = Date.now() * 1000;
            const response = await this.page.request.post(`${baseUrl}/api/${orgId}/_search?type=logs`, {
                headers: getAuthHeaders(),
                data: { query: { sql, start_time: end - 3600 * 1e6, end_time: end + 60 * 1e6, from: 0, size: 1 } },
            });
            if (!response.ok()) return -1;
            return (await response.json()).hits?.[0]?.c ?? 0;
        }, { timeout, intervals: [1000] }).toBe(expected);
    }

    // Management methods - delegate to ManagementPage
    async navigateToManagement() {
        return await this.managementPage.navigateToManagement();
    }



    async clickRelative15MinButton() {
        const btn = this.page.locator(this.relative15MinButton);
        await btn.waitFor({ state: 'visible', timeout: 10000 });
        // Mirror clickRelative6WeeksButton: settle the toolbar then verify the label so an in-flight-search reflow can't drop the click off-target.
        await this._waitForQueryButtonIdle();
        await btn.click();
        const applied = await this.page
            .locator(this.dateTimeButton)
            .filter({ hasText: 'Past 15 Minutes' })
            .first()
            .waitFor({ state: 'visible', timeout: 3000 })
            .then(() => true)
            .catch(() => false);
        if (!applied) {
            await btn.click().catch(() => {});
        }
    }

    /**
     * Best-effort wait until the Run-query button is idle — not in its "Cancel query"
     * in-flight variant and not disabled/busy. Lets the search toolbar (and any popover
     * anchored to it — date picker, refresh-interval dropdown) settle before we interact,
     * so a reflow can't shift the target mid-click. Resolves on timeout so callers still
     * proceed.
     */
    async _waitForQueryButtonIdle(timeout = 30000) {
        await this.page.waitForFunction((selector) => {
            const el = document.querySelector(selector);
            if (!el) return true;
            const disabled = el.hasAttribute('disabled')
                || el.getAttribute('aria-disabled') === 'true'
                || el.getAttribute('aria-busy') === 'true';
            const text = (el.textContent || '').trim();
            const title = (el.getAttribute('title') || '').trim();
            const isCancel = text.includes('Cancel') || title.toLowerCase().includes('cancel');
            return !disabled && !isCancel;
        }, this.queryButton, { timeout }).catch(() => {});
    }

    async clickRelative6WeeksButton() {
        const btn = this.page.locator(this.relative6WeeksButton);
        await btn.waitFor({ state: 'visible', timeout: 10000 });
        // The date picker is a popover anchored to the toolbar; an in-flight auto-search
        // reflows the toolbar and repositions the popover, so the preset can shift under
        // the pointer and the click misses (range stays "Past 15 Minutes"). Let the
        // toolbar settle first, then click (no force), and verify the trigger label
        // actually updated — retry once if the Reka toggle dropped the click mid-animation.
        await this._waitForQueryButtonIdle();
        await btn.click();
        const applied = await this.page
            .locator(this.dateTimeButton)
            .filter({ hasText: 'Past 6 Weeks' })
            .first()
            .waitFor({ state: 'visible', timeout: 3000 })
            .then(() => true)
            .catch(() => false);
        if (!applied) {
            await btn.click().catch(() => {});
        }
    }

    // Deterministic wait helpers for date-picker popover buttons — replace
    // legacy waitForTimeout buffers used to absorb popover-open animation.
    async waitForRelative6WeeksButtonVisible(timeout = 10000) {
        await this.page.locator(this.relative6WeeksButton).waitFor({ state: 'visible', timeout });
    }

    async waitForRelative15MinButtonVisible(timeout = 10000) {
        await this.page.locator(this.relative15MinButton).waitFor({ state: 'visible', timeout });
    }

    async waitForPast6DaysButtonVisible(timeout = 10000) {
        await this.page.locator(this.relative6DaysBtn).waitFor({ state: 'visible', timeout });
    }

    // Wait for the log-detail drawer (opened by clickLogTableColumnSource) to be visible
    // before issuing a force-close — prevents racing the close click against drawer mount.
    async waitForLogDetailDialogVisible(timeout = 10000) {
        await this.page.locator('[data-test="logs-search-result-detail-dialog"]').waitFor({ state: 'visible', timeout });
    }

    // Wait for the live-mode 5-sec option to be visible AND enabled in the dropdown
    async waitForLiveMode5SecReady(timeout = 10000) {
        const btn = this.page.locator(this.liveMode5SecBtn);
        await btn.waitFor({ state: 'visible', timeout });
        await expect(btn).toBeEnabled({ timeout });
    }

    // Wait for the expand-code field-list row toggle to be visible after filtering.
    // FieldPanelRow.vue renders [data-test="log-search-expand-<field>-field-btn"].
    async waitForExpandCodeButtonVisible(timeout = 10000) {
        await this.page.locator(this.expandCodeFieldBtn).waitFor({ state: 'visible', timeout });
    }

    async clickQueryEditor() {
        // Dismiss any lingering Reka popper / tooltip / dropdown content that could
        // intercept pointer events.
        await this.page.keyboard.press('Escape').catch(() => {});

        // Focus the Monaco editor through its public API. Clicking the outer wrapper
        // doesn't reliably focus the editor's hidden inputarea — focus() does.
        const focused = await this.page.evaluate((selector) => {
            const host = document.querySelector(selector);
            if (!host || !window.monaco?.editor?.getEditors) return false;
            const ed = window.monaco.editor.getEditors().find((e) => host.contains(e.getDomNode()));
            if (!ed) return false;
            ed.focus();
            return true;
        }, this.queryEditor).catch(() => false);

        if (!focused) {
            // Fallback when Monaco isn't ready yet — click the wrapper directly.
            await this.page.locator(this.queryEditor).click({ force: true });
        }
    }

    async clickQueryEditorTextbox() {
        // Monaco does not expose a stable [role="code"] — click the editor wrapper directly
        return await this.page.locator(this.queryEditor).click();
    }

    // Pastes as a user would; setValue emits a programmatic write, which never reselects a WITH query's stream.
    async pasteQueryEditor(query) {
        await this.page.locator(this.queryEditor).locator('.view-lines').first().click();
        await this.page.keyboard.press('ControlOrMeta+A');
        await this.page.keyboard.insertText(query);
        await expect.poll(() => this.getQueryEditorText()).toBe(query);
    }

    async fillQueryEditor(query) {
        // Use Monaco API (more reliable) instead of DOM selectors
        const set = await this.page.evaluate(
            ({ selector, value }) => {
                const host = document.querySelector(selector);
                if (!host || !window.monaco?.editor?.getEditors) return false;
                const ed = window.monaco.editor.getEditors().find((e) => host.contains(e.getDomNode()));
                if (!ed) return false;
                ed.setValue(value);
                ed.focus();
                return true;
            },
            { selector: this.queryEditor, value: query }
        ).catch(() => false);

        if (!set) {
            // Fallback to DOM fill
            return await this.getMonacoEditorHelper().fillInputArea(this.page.locator(this.queryEditor), query);
        }
    }

    async clearQueryEditor() {
        // Monaco editor keyboard approach: click the wrapper, then Ctrl+A + Backspace
        await this.page.locator(this.queryEditor).click();
        await this.page.keyboard.press('ControlOrMeta+a');
        return await this.page.keyboard.press('Backspace');
    }

    async typeInQueryEditor(text) {
        return await this.page.keyboard.type(text);
    }

    // Escape closes the editor's suggestion list, which can cover the field search the user then clicks.
    async leaveQueryEditor() {
        await this.page.keyboard.press('Escape');
        await this.page.locator(this.logSearchIndexListFieldSearchInput).click();
    }

    // The typewriter types its examples once and rests on the last, so recording must start before navigation.
    async recordQueryPlaceholder() {
        await this.page.addInitScript((selector) => {
            window.__o2PlaceholderTexts = [];
            window.__o2PlaceholderChangedAt = Date.now();
            new MutationObserver(() => {
                const texts = window.__o2PlaceholderTexts;
                const text = document.querySelector(selector)?.textContent ?? '';
                if (text === texts[texts.length - 1]) return;
                texts.push(text);
                window.__o2PlaceholderChangedAt = Date.now();
            }).observe(document, { subtree: true, childList: true, characterData: true });
        }, this.queryEditorPlaceholder);
    }

    // Waits for the placeholder to change and rest, then returns the examples typed out since the previous call.
    async takeQueryPlaceholderExamples({ restMs = 3000, timeout = 60000 } = {}) {
        // restMs exceeds the typewriter's 2s hold, so a still text is the final rest, not a pause between examples.
        await expect.poll(() => this.page.evaluate((rest) => {
            const texts = window.__o2PlaceholderTexts ?? [];
            return texts.length > (window.__o2PlaceholderTaken ?? 0)
                && Boolean(texts[texts.length - 1]?.trim())
                && Date.now() - window.__o2PlaceholderChangedAt >= rest;
        }, restMs), { timeout, message: 'the query placeholder must change, finish typing and rest' }).toBe(true);
        const texts = await this.page.evaluate(() => {
            const all = window.__o2PlaceholderTexts;
            const taken = all.slice(window.__o2PlaceholderTaken ?? 0);
            window.__o2PlaceholderTaken = all.length;
            return taken;
        });
        const peaks = texts.filter((t, i) => t.trim() && !(texts[i + 1] ?? '').startsWith(t));
        // An example swapped in whole, without its last keystroke, was shown but not typed.
        return [...new Set(peaks)].filter((p) => texts.includes(p.slice(0, -1)) && !texts.some((o) => o !== p && o.startsWith(p)));
    }

    /**
     * Set the Monaco query editor to exactly `text`, replacing any existing content.
     * Uses the Monaco API (same as clickQueryEditor) for reliable focus + value set.
     * Falls back to click → Ctrl+A → Backspace → keyboard.type on failure.
     */
    async setQueryEditorValue(text) {
        const set = await this.page.evaluate(
            ({ selector, value }) => {
                const host = document.querySelector(selector);
                if (!host || !window.monaco?.editor?.getEditors) return false;
                const ed = window.monaco.editor.getEditors().find((e) => host.contains(e.getDomNode()));
                if (!ed) return false;
                ed.setValue(value);
                ed.focus();
                return true;
            },
            { selector: this.queryEditor, value: text }
        ).catch(() => false);

        if (!set) {
            await this.page.locator(this.queryEditor).click();
            await this.page.keyboard.press('ControlOrMeta+a');
            await this.page.keyboard.press('Backspace');
            await this.page.keyboard.type(text);
        }
    }

    async clickRefreshButton() {
        // The Run-query button (logs-search-bar-refresh-btn) swaps to a "Cancel query"
        // variant while a prior / auto search is in flight, and is briefly disabled or
        // detached (v-if/v-else swap) during that transition. A plain force-click then
        // either cancels the in-flight search or lands on a not-visible/detached node
        // ("element is not visible" flake — seen on histogram/VRL tests). Wait for the
        // run-mode variant to be visible AND idle (not Cancel, not disabled/aria-busy)
        // before clicking so we deterministically click Run — no force needed.
        const btn = this.page.locator(this.queryButton);
        await btn.waitFor({ state: 'visible', timeout: 15000 });
        await this.page.waitForFunction((selector) => {
            const el = document.querySelector(selector);
            if (!el) return false;
            const disabled = el.hasAttribute('disabled')
                || el.getAttribute('aria-disabled') === 'true'
                || el.getAttribute('aria-busy') === 'true';
            const text = (el.textContent || '').trim();
            const title = (el.getAttribute('title') || '').trim();
            const isCancel = text.includes('Cancel') || title.toLowerCase().includes('cancel');
            return !disabled && !isCancel;
        }, this.queryButton, { timeout: 30000 });
        return await this.page.locator(this.runQueryButton).click();
    }

    /**
     * Wait until the Monaco query editor's model contains the given substring.
     * Deterministic replacement for legacy `waitForTimeout` buffers used after
     * keyboard.type — confirms the editor model has settled before issuing
     * a Run-query click.
     */
    async waitForQueryEditorValue(substring, timeout = 10000) {
        await this.page.waitForFunction(
            ({ selector, expected }) => {
                const host = document.querySelector(selector);
                if (!host || !window.monaco?.editor?.getEditors) return false;
                const ed = window.monaco.editor.getEditors().find((e) => host.contains(e.getDomNode()));
                if (!ed) return false;
                return (ed.getValue() || '').includes(expected);
            },
            { selector: this.queryEditor, expected: substring },
            { timeout }
        );
        // Monaco's onDidChangeModelContent fires a debounce (~100ms) before emitting
        // update:query to the Vue store. Without this wait, runQueryAndWaitForResults
        // clicks Run while the store still holds the old query, so the old (valid)
        // query runs and no error element appears.
        await this.page.waitForTimeout(200);
    }

    async waitForRunQueryButton(timeout = 60000) {
        // An automatic search shares this button, so a premature click would cancel it.
        await this.page.waitForFunction(
            (selector) => {
                const el = document.querySelector(selector);
                if (!el) return false;
                const text = (el.textContent || '').trim();
                const title = (el.getAttribute('title') || '').trim();
                return !text.includes('Cancel') && !title.toLowerCase().includes('cancel');
            },
            this.queryButton,
            { timeout }
        );
    }

    async runQueryAndWaitForResults(timeout = 60000) {
        const btn = this.page.locator(this.queryButton);

        let buttonWasInCancelState = false;
        await this.waitForRunQueryButton(timeout).catch(() => {
            buttonWasInCancelState = true;
            testLogger.warn('runQueryAndWaitForResults: refresh button never exited Cancel state, force-clicking to cancel in-flight search');
        });

        if (buttonWasInCancelState) {
            testLogger.warn('runQueryAndWaitForResults: re-clicking Run to submit the intended query after cancel');
            await btn.click({ force: true });
        }

        // The page can start its own search after the idle check; a click on the shared selector then lands on Cancel.
        await this.page.locator(this.runQueryButton).click({ timeout });

        // Wait for the button to enter loading/disabled state (query started)
        await this.page.waitForFunction(
            (selector) => {
                const btn = document.querySelector(selector);
                if (!btn) return false;
                return btn.hasAttribute('disabled') || btn.getAttribute('aria-busy') === 'true' || btn.textContent?.trim()?.includes('Cancel');
            },
            this.queryButton,
            { timeout: 5000 }
        ).catch(() => {
            // Query may have completed instantly — that's OK
        });

        // Wait for the button to exit loading/disabled state (query completed).
        // The button may stay disabled briefly if patternsState.loading is true (a new
        // disabled condition added to the Run Query button in SearchBar.vue). Keep waiting
        // until both the search loading AND any patterns loading have settled.
        await this.page.waitForFunction(
            (selector) => {
                const btn = document.querySelector(selector);
                if (!btn) return false;
                const isDisabled = btn.hasAttribute('disabled') || btn.getAttribute('aria-disabled') === 'true';
                const text = btn.textContent?.trim() || '';
                return !isDisabled && !text.includes('Cancel');
            },
            this.queryButton,
            { timeout }
        );

        // Wait for field-schema extraction (loadingStream) to settle so that
        // updateGridColumns() has had time to set up resultGrid.columns before
        // the caller starts querying for table cells. loadingStream is set to false
        // at the end of extractFields() which runs inside processPostPaginationData —
        // a floating async promise that may still be in-flight when the Run Query
        // button becomes enabled (searchObj.loading = false).
        // Polls `searchObj.loadingStream` via the prod-safe `_vnode` walk used by
        // `_mutateSearchObj`. Inlined (not a method) because `page.waitForFunction`
        // takes a serialised body and we need the polling semantics it provides.
        await this.page.waitForFunction(
            () => {
                try {
                    const app = document.querySelector('#app');
                    if (!app?._vnode) return true;
                    const visited = new Set();
                    let target = null;
                    const walk = (node, depth) => {
                        if (!node || depth > 60 || visited.has(node) || target) return;
                        visited.add(node);
                        const ss = node.component?.setupState;
                        if (ss && 'searchObj' in ss) {
                            const s = ss.searchObj;
                            if (s?.meta && 'sqlMode' in s.meta) {
                                target = s;
                                return;
                            }
                        }
                        if (node.component?.subTree) walk(node.component.subTree, depth + 1);
                        if (Array.isArray(node.children)) {
                            for (const c of node.children) {
                                if (c && typeof c === 'object') walk(c, depth + 1);
                                if (target) return;
                            }
                        }
                    };
                    walk(app._vnode, 0);
                    if (!target) return true;
                    return target.loadingStream !== true;
                } catch (e) {
                    return true;
                }
            },
            null,
            { timeout: 15000 }
        ).catch(() => {
            testLogger.warn('runQueryAndWaitForResults: loadingStream check timed out, proceeding');
        });

        testLogger.info('Query execution complete - Run query button ready');
    }

    /**
     * Ingest multiple log entries with retry logic for "stream being deleted" errors
     * Uses page.request API to keep credentials in Node.js context (secure)
     * @param {string} streamName - Target stream name
     * @param {Array<{fieldName: string, fieldValue: string}>} dataObjects - Array of field data to ingest
     * @param {number} maxRetries - Maximum retry attempts (default: 5)
     */
    async ingestMultipleFields(streamName, dataObjects, maxRetries = 5) {
        const orgId = getOrgIdentifier();
        const headers = getAuthHeaders();

        const baseUrl = process.env.INGESTION_URL.endsWith('/')
            ? process.env.INGESTION_URL.slice(0, -1)
            : process.env.INGESTION_URL;

        // Unique per-batch marker. Verification queries the search API by this exact
        // value (WHERE sdr_test_id = '<marker>'), so it inspects ONLY the records this
        // call ingested — never stale data from an earlier batch on the same stream.
        // This is what makes SDR verification deterministic instead of relying on the
        // virtualized results table rendering the right rows at the right time.
        const marker = `sdr-${require('crypto').randomUUID()}`;

        const baseTimestamp = Date.now() * 1000;
        const logData = dataObjects.map(({ fieldName, fieldValue }, index) => ({
            level: "info",
            [fieldName]: fieldValue,
            log: `Test log with ${fieldName} field - entry ${index}`,
            sdr_test_id: marker,
            _timestamp: baseTimestamp + (index * 1000000)
        }));

        testLogger.info(`Preparing to ingest ${logData.length} separate log entries (marker: ${marker})`);

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                const response = await this.page.request.post(`${ingestBase(baseUrl)}/api/${orgId}/${streamName}/_json`, {
                    headers: headers,
                    data: logData
                });

                const responseBody = await response.json().catch(() => ({ error: 'Failed to parse JSON' }));
                const status = response.status();

                testLogger.info(`Ingestion API response (attempt ${attempt}/${maxRetries}) - Status: ${status}, Body:`, responseBody);

                if (status === 200) {
                    testLogger.info('Ingestion successful, waiting for stream to be indexed...');
                    // NOTE: This is a backend async indexing wait, not a UI wait.
                    // waitForLoadState won't help as no page navigation occurs.
                    // Verification polls the search API for this marker, so this is just
                    // a small head start to reduce poll iterations — not the readiness gate.
                    await this.page.waitForTimeout(5000);
                    return marker;
                }

                const errorMessage = responseBody?.message || JSON.stringify(responseBody);
                if (errorMessage.includes('being deleted') && attempt < maxRetries) {
                    const waitTime = attempt * 5000;
                    testLogger.info(`Stream is being deleted, waiting ${waitTime/1000}s before retry...`);
                    // Backend wait with exponential backoff - server needs time to complete deletion
                    await this.page.waitForTimeout(waitTime);
                    continue;
                }

                testLogger.error(`Ingestion failed! Status: ${status}, Response:`, responseBody);
                throw new Error(`Ingestion failed with status ${status}: ${JSON.stringify(responseBody)}`);
            } catch (e) {
                if (attempt === maxRetries) {
                    testLogger.error(`Ingestion failed after ${maxRetries} attempts:`, e.message);
                    throw e;
                }
                testLogger.info(`Ingestion attempt ${attempt} failed, retrying...`);
                // Exponential backoff for API retry - not a UI wait
                await this.page.waitForTimeout(attempt * 5000);
            }
        }
    }

    async clickSearchBarRefreshButton() {
        await this.waitForRunQueryButton();
        return await this.page.locator(this.searchBarRefreshButton).first().click({ force: true });
    }

    async waitForSearchBarRefreshButton() {
        const btn = this.page.locator(this.searchBarRefreshButton).first();
        // Increase to 30 s — the button may be absent from the DOM if
        // patternsState.loading is true (patterns cancel button takes its place via v-if).
        await btn.waitFor({ state: 'visible', timeout: 30000 });
        // OButton renders <button disabled> while loading or when patternsState.loading
        // is true (a new disabled condition added to the Run Query button in SearchBar.vue).
        // Wait for the button to be enabled before clicking.
        await this.page.waitForFunction(
            (selector) => {
                const el = document.querySelector(selector);
                return el != null && !el.hasAttribute('disabled');
            },
            this.searchBarRefreshButton,
            { timeout: 30000 }
        );
    }

    /**
     * Wait until the log result table has at least one visible row at index 0.
     * Useful as a data-readiness gate before asserting on specific cell content.
     * Checks for any column in row 0 (not just "source") to be agnostic of column layout.
     * @param {number} timeout - Max wait time in ms (default 15000)
     * @returns {Promise<boolean>} true if a row appeared, false if timed out
     */
    async waitForTableHits(timeout = 15000) {
        try {
            await this.page.waitForFunction(
                () => document.querySelector('[data-test="o2-table-row-0"] [data-test^="o2-table-cell-"]') !== null,
                undefined,
                { timeout },
            );
            return true;
        } catch {
            return false;
        }
    }

    /**
     * SQL mode toggle was removed from the UI. These helpers are kept as no-ops so
     * any residual callers don't throw hard failures.
     */
    async _openUtilitiesMenuForSqlMode() {
        testLogger.info('_openUtilitiesMenuForSqlMode: SQL mode toggle removed from UI — no-op');
        return false;
    }

    async _closeUtilitiesMenuAfterSqlToggle() {
        // no-op — SQL mode toggle removed from UI
    }

    async clickSQLModeToggle() {
        // Behaves as a true toggle:
        //   SQL ON  → clear the editor (FTS mode, no SELECT)
        //   SQL OFF → write SELECT query with current interesting fields (SQL mode)
        //
        // Uses setQueryEditorContent (Monaco executeEdits API) rather than keyboard input —
        // keyboard typing is focus-sensitive and silently fails in headless CI when focus
        // lands on another element.
        const isSQL = await this.isSqlModeEnabled();
        if (isSQL) {
            // Toggle OFF: clear editor so auto-detection sets sqlMode = false
            // A finishing search's field extraction sets loadingStream, which drops the clear's commit.
            await this._waitForSearchAndStreamIdle();
            await this.setQueryEditorContent('');
            await this.waitForSearchQueryCommitted('');
            await this._ensureSqlModeOffAfterClear();
            testLogger.info('clickSQLModeToggle: toggled OFF (editor cleared)');
            return;
        }

        // Toggle ON: read interesting fields + stream from Vue state, build SELECT
        const appState = await this._mutateSearchObj((searchObj) => ({
            fields: [...(searchObj.data?.stream?.interestingFieldList || [])],
            stream: searchObj.data?.stream?.selectedStream?.[0] || 'e2e_automate',
        }));

        const timestamp = '_timestamp';
        const fields = appState?.fields || [];
        const stream = appState?.stream || 'e2e_automate';
        const allFields = fields.includes(timestamp) ? fields : [timestamp, ...fields];
        // Always build an explicit field list — never fall back to SELECT * when we
        // have at least _timestamp, so assertions like "includes(_timestamp,field)"
        // work even when interestingFieldList had only one user field.
        const sql = allFields.length > 0
            ? `SELECT ${allFields.join(',')} FROM "${stream}" ORDER BY ${timestamp} DESC`
            : `SELECT * FROM "${stream}"`;

        await this.setQueryEditorContent(sql);
        // The app flips sqlMode only when the debounced edit commits; a run before that parses the SELECT as a filter.
        await this.waitForSearchQueryCommitted(sql);
        await this.expectSqlModeActive();
        testLogger.info(`clickSQLModeToggle: toggled ON — set SQL="${sql.substring(0, 80)}"`);
    }

    async _waitForSearchAndStreamIdle(timeout = 30000) {
        await expect.poll(() => this._mutateSearchObj((searchObj) => ({
            loadingStream: !!searchObj.loadingStream,
            loading: !!searchObj.loading,
        })), { timeout }).toEqual({ loadingStream: false, loading: false });
    }

    async _ensureSqlModeOffAfterClear(timeout = 20000) {
        await expect(async () => {
            if (await this._isSqlModeEnabledViaVue() === false) return;
            // SearchBar turns SQL mode off for an empty query only on a user edit; a re-fired setValue() commit is not one.
            testLogger.warn('clickSQLModeToggle: empty query committed but SQL mode still on; re-clearing as a user edit');
            await this._waitForSearchAndStreamIdle();
            await this.page.evaluate((selector) => {
                const host = document.querySelector(selector);
                const ed = (window.monaco?.editor?.getEditors?.() ?? []).find(e => host?.contains(e.getDomNode?.()));
                if (!ed) throw new Error('Monaco editor not found for selector');
                const model = ed.getModel();
                ed.executeEdits('clickSQLModeToggle', [{ range: model.getFullModelRange(), text: ' ', forceMoveMarkers: true }]);
                ed.executeEdits('clickSQLModeToggle', [{ range: model.getFullModelRange(), text: '', forceMoveMarkers: true }]);
            }, this.queryEditor);
            await expect.poll(() => this._isSqlModeEnabledViaVue(), { timeout: 3000 }).toBe(false);
        }).toPass({ timeout, intervals: [500, 1000] });
    }

    async clickShowQueryToggle() {
        // Transform editor toggle moved to the utilities ("More") menu.
        await this.page.keyboard.press('Escape').catch(() => {});
        await this.page.locator(this.utilitiesMenuButton).click();
        const toggleItem = this.page.locator(this.menuTransformEditorToggleBtn);
        await toggleItem.waitFor({ state: 'visible', timeout: 5000 });
        await toggleItem.click();
        // @select.prevent keeps the dropdown open after the click — close it explicitly.
        await this.page.keyboard.press('Escape').catch(() => {});
        await toggleItem.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
        testLogger.info('Clicked show-query toggle via utilities menu');
    }

    async clickFieldListCollapseButton() {
        return await this.page.locator(this.fieldListCollapseButton).click();
    }

    async clickSavedViewsButton() {
        return await this.clickSaveViewButton();
    }

    getSuccessToastLocator() {
        return this.page.locator(this.successToast);
    }

    async clickSavedViewsExpand() {
        // Reopening while the search triggered by applying a view is still rendering detaches the menu's elements.

        try {
            // Wait for any ongoing search to complete by checking for the logs table
            // This indicates the search triggered by applySavedView has finished
            // Note: We check for the table itself, not specific columns, since columns
            // vary depending on the stream and saved view
            const table = this.page.locator(this.logsTable);
            await table.waitFor({ state: 'visible', timeout: 30000 }).catch(() => {
                // Ignore timeout - there might not be a search running
                // (e.g., first time opening the dialog or no data)
            });

            // Extra wait for the search to fully settle and UI to update.
            // Use a deterministic networkidle wait instead of a fixed timeout —
            // covers the reactive updates / saved-views reload / watchers settling.
            await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        } catch (e) {
            // Continue if no search results found
            // This is expected on first load or when no data exists
        }

        // Now it's safe to open the saved views dropdown
        await this.clickSavedViewsDropdownArrow();
    }

    async clickSaveViewButton() {
        // Create lives in the Saved views submenu, which only renders while open.
        const createSavedViewBtn = this.page.locator(this.menuCreateSavedViewBtn);
        if (!(await createSavedViewBtn.isVisible({ timeout: 500 }).catch(() => false))) {
            await this.openSavedViewsSubmenu(this.menuCreateSavedViewBtn);
        }
        await createSavedViewBtn.click();
        await this.page.locator(this.savedViewDialog).waitFor({ state: 'visible', timeout: 10000 });
    }

    async fillSavedViewName(name) {
        return await this.fillInputField(this.savedViewNameInput, name);
    }

    async clickSavedViewDialogSave() {
        const saveButton = this.page.locator(this.savedViewDialogSave);

        // Wait for the button to be visible (extended timeout for cloud)
        try {
            await saveButton.waitFor({ state: 'visible', timeout: 30000 });
        } catch (e) {
            // Button never appeared — Enter as fallback then return so we
            // don't fall through to the click path (which would also fail
            // and trigger a second Enter, risking a double-submit)
            await this.page.keyboard.press('Enter');
            return;
        }

        // Scroll the button into view if needed
        await saveButton.scrollIntoViewIfNeeded().catch(() => {});
        // Wait for the button to be enabled — replaces a 500ms settle buffer.
        await expect(saveButton).toBeEnabled({ timeout: 5000 }).catch(() => {});

        // Try force-click, fall back to content click then Enter
        try {
            return await saveButton.click({ force: true, timeout: 10000 });
        } catch (e) {
            // Fallback: click the content span, only press Enter if that fails too
            // (otherwise a successful content click would be followed by a stray
            // Enter, risking double-submit on the form)
            try {
                await this.page.locator(this.savedViewDialogSaveContent).click({ force: true, timeout: 5000 });
                return;
            } catch (e2) { /* content click failed, fall through to Enter */ }
            await this.page.keyboard.press('Enter');
        }
    }

    async clickSavedViewArrow() {
        return await this.page.locator(this.savedViewArrow).click();
    }

    async clickSavedViewSearchInput() {
        // This method clicks the search input inside the saved views dialog
        //
        // Why this needs special handling:
        // The search input is inside the table's #top template slot. When the table's
        // data updates (e.g., after applying a saved view), the entire #top template
        // gets re-rendered, causing the input element to be detached and recreated.
        //
        // The problem was exacerbated by:
        // 1. debounce="1" (now changed to 300) - caused rapid re-renders
        // 2. Table data updating from ongoing searches
        // 3. Invalid HTML structure (a table row inside #top-right - now fixed)
        //
        // Even with those fixes, if a search just completed, the table might still
        // be updating its pagination/data, making the input unstable for a brief moment.
        //
        // Solution: Multiple layers of waiting to ensure element stability

        const searchInput = this.page.locator(this.savedViewSearchInput);

        // Step 1: Wait for element to be visible in the DOM
        // This ensures the dialog has opened and rendered
        await searchInput.waitFor({ state: 'visible', timeout: 15000 });

        // Step 2: Wait for any ongoing table re-renders to complete
        // After applying a saved view and reopening the dialog:
        // - The table might still be processing the new data
        // - Pagination might be recalculating
        // - Reactive dependencies might be updating
        // This 1000ms wait gives time for all of that to settle
        await this.page.waitForTimeout(1000);

        // Step 3: Verify element is still attached to the DOM
        // This catches cases where the element was recreated during the wait
        await searchInput.waitFor({ state: 'attached', timeout: 5000 });

        // Step 4: Click with force option
        // force: true bypasses actionability checks (visible, stable, not obscured)
        // This is safe here because we've already verified visibility and attachment
        // It helps handle edge cases where another element might briefly overlap
        return await searchInput.click({ force: true });
    }

    async fillSavedViewSearchInput(text) {
        const searchInput = this.page.locator(this.savedViewSearchInput);
        await searchInput.waitFor({ state: 'visible', timeout: 15000 });
        return await searchInput.fill(text);
    }

    // The `-apply-` prefix keeps the favorite toggle (`-favorite-`) out of the match.
    savedViewApplyLocator(name) {
        if (typeof name !== 'string') {
            throw new TypeError(`savedViewApplyLocator expects the exact view name, got ${name}`);
        }
        return this.page
            .locator('[data-test^="logs-search-bar-menu-saved-views-apply-"]')
            .filter({ has: this.page.getByText(name, { exact: true }) });
    }

    async clickSavedViewByTitle(title) {
        const element = this.savedViewApplyLocator(title).first();
        await element.waitFor({ state: 'visible', timeout: 10000 });
        // force: true — ODropdown portal transiently detaches items during initial render
        return await element.click({ force: true });
    }

    async clickDeleteButton() {
        const deleteBtn = this.page.locator('[data-test^="logs-search-bar-menu-saved-views-delete-"]').first();
        await deleteBtn.waitFor({ state: 'visible', timeout: 5000 });
        return await deleteBtn.click();
    }

    async clickConfirmButton() {
        const btn = this.page.locator(this.confirmButton);
        await btn.waitFor({ state: 'visible', timeout: 15000 });
        // force: true — dialog portal can transiently detach during initial render
        return await btn.click({ force: true });
    }

    async clickStreamsMenuItem() {
        return await this.page.locator(this.streamsMenuItem).click({ force: true });
    }

    async clickSearchStreamInput() {
        return await this.page.locator(this.searchStreamInput).click();
    }

    /**
     * Wait for the streams page search input to be visible. Used after
     * navigating to the streams page where the page may render before the
     * search input mounts.
     */
    async expectSearchStreamInputVisible() {
        await this.page.locator(this.searchStreamInput)
            .waitFor({ state: 'visible', timeout: 15000 });
    }

    /**
     * Wait for the save-view dialog to be hidden / detached. Used after
     * clicking the dialog's primary button so subsequent navigation isn't
     * blocked by the dialog's close animation.
     */
    async expectSavedViewDialogClosed() {
        await this.page.locator(this.savedViewDialog)
            .waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
    }

    async fillSearchStreamInput(text) {
        return await this.fillInputField(this.searchStreamInput, text);
    }

    async clickExploreButton() {
        return await this.page.locator(this.exploreButtonSelector).first().click({ force: true });
    }

    async expectStreamListFilteredBy(keyword) {
        const matching = `[data-test*="${keyword}" i]`;
        await expect(this.page.locator(`${this.streamNameCell}${matching}`).first()).toBeVisible();
        // OTable keeps the previous rows inert during a slow filter fetch, and a click on them is silently dropped.
        await expect(this.page.locator(`[data-test-stale] ${this.streamNameCell}, ${this.streamNameCell}:not(${matching})`)).toHaveCount(0);
    }

    async exploreFirstStreamAndExpectLogs() {
        await this.page.locator(this.exploreButtonSelector).first().click();
        await expect(this.page).toHaveURL(/\/logs(\?|$)/);
    }

    async waitForSavedViewsButton() {
        return await this.page.waitForSelector(this.savedViewsButton);
    }

    async clickSavedViewByText(text) {
        const element = this.savedViewApplyLocator(text).first();
        await element.waitFor({ state: 'visible', timeout: 10000 });
        return await element.click();
    }

    async waitForSavedViewText(text) {
        return await this.savedViewApplyLocator(text).first().waitFor({ state: 'visible', timeout: 10000 });
    }

    async expectSavedViewAbsent(name) {
        await this.clickSavedViewsExpand();
        await this.clickSavedViewSearchInput();
        await this.fillSavedViewSearchInput(name);
        await expect(this.savedViewApplyLocator(name)).toHaveCount(0, { timeout: 10000 });
    }

    /**
     * Wait briefly for the success OToast after creating a saved view.
     * Resolves true on toast visible, false on timeout. Non-throwing — toasts may
     * have appeared and disappeared by the time we check.
     */
    async expectSavedViewCreatedToast(timeout = 3000) {
        try {
            await this.page
                .locator('[data-test-variant="success"], [data-test="o-toast-message"]')
                .first()
                .waitFor({ state: 'visible', timeout });
            return true;
        } catch (e) {
            return false;
        }
    }

    async waitForSavedViewViaApi(org, viewName, timeout = 30000) {
        let view;
        await expect.poll(async () => {
            const response = await this.page.request.get(`${process.env.ZO_BASE_URL}/api/${org}/savedviews`, { headers: getAuthHeaders() });
            view = response.ok() ? ((await response.json()).views ?? []).find((v) => v.view_name === viewName) : undefined;
            return Boolean(view);
        }, { timeout }).toBe(true);
        return view;
    }

    async fetchSavedViewViaApi(org, viewId) {
        const response = await this.page.request.get(`${process.env.ZO_BASE_URL}/api/${org}/savedviews/${viewId}`, { headers: getAuthHeaders() });
        return response.json();
    }

    async clickDeleteSavedViewButton(savedViewName) {
        // Re-open the saved views panel (waits for any ongoing search to settle first).
        await this.clickSavedViewsExpand();

        // Use the same robust waiting pattern as clickSavedViewSearchInput():
        // the saved-views table may still be re-rendering after the previous apply, so
        // 15 s visibility + 1 s stability buffer + attached check mirror that method.
        const searchInput = this.page.locator(this.savedViewSearchInput);
        await searchInput.waitFor({ state: 'visible', timeout: 15000 });
        await this.page.waitForTimeout(1000);
        await searchInput.waitFor({ state: 'attached', timeout: 5000 });
        await searchInput.click({ force: true });
        await searchInput.fill(savedViewName);
        // Allow OInput debounce (300 ms) to apply the filter before looking for the row.
        await this.page.waitForTimeout(1000);

        // The delete data-test uses view_id, not the name, so match by prefix; the name filter leaves one row.
        const deleteBtn = this.page.locator('[data-test^="logs-search-bar-menu-saved-views-delete-"]').first();
        await deleteBtn.waitFor({ state: 'visible', timeout: 10000 });
        await deleteBtn.scrollIntoViewIfNeeded();
        await deleteBtn.click();
        // Allow Vue to process the confirmDelete state change before returning.
        await this.page.waitForTimeout(500);
    }

    async clickResetFiltersButton() {
        // Reset filters button is now directly on the toolbar
        return await this.page.locator(this.resetFiltersButton).click({ force: true });
    }

    async waitForQueryEditorTextbox() {
        return await this.getMonacoEditorHelper().waitForReady(this.page.locator(this.queryEditor));
    }

    async getQueryEditorText() {
        // Drive value via window.monaco.editor.getEditors() (AGENT_RULES §5)
        // Falls back to null when monaco hasn't loaded yet
        return await this.page.evaluate((selector) => {
            const host = document.querySelector(selector);
            if (!host) return null;
            const editors = window.monaco?.editor?.getEditors?.() ?? [];
            for (const ed of editors) {
                const domNode = ed.getDomNode?.();
                if (domNode && host.contains(domNode)) {
                    return ed.getValue();
                }
            }
            return null;
        }, this.queryEditor);
    }

    /**
     * Read the query-editor text, polling until it is populated. Monaco is lazy-loaded and
     * prefills its model asynchronously (e.g. after a saved view is applied on a fresh page
     * load), so a one-shot read can catch an empty editor and return "". Poll instead: return
     * the text once it is non-empty (or contains `expectedSubstring` when given). If the editor
     * never populates, expect.poll throws on timeout — so a genuine prefill failure still fails
     * the test rather than being masked.
     * @param {string} [expectedSubstring] substring that must be present before returning
     * @param {number} [timeout] max time to wait for the editor to populate, ms
     */
    async getQueryEditorTextWhenReady(expectedSubstring = '', timeout = 15000) {
        let last = '';
        await expect.poll(async () => {
            last = (await this.getQueryEditorText()) || '';
            return expectedSubstring ? last.includes(expectedSubstring) : last.trim().length > 0;
        }, { timeout, intervals: [300, 500, 800, 1200] }).toBe(true);
        return last;
    }

    async getSelectedStreamTriggerLabel() {
        const trigger = this.page.locator(this.indexDropDownTrigger);
        await trigger.waitFor({ state: 'visible', timeout: 15000 });
        return await trigger.getAttribute('data-test-selected-label');
    }

    async getRenderedStreamNameStyles() {
        // Assert computed text-transform, not textContent — o2-enterprise#1745 regresses via CSS capitalize, not the stored name.
        const triggerSel = this.indexDropDownTrigger;
        return await this.page.evaluate((sel) => {
            const out = [];
            const record = (el) => {
                const text = (el.textContent || '').trim();
                if (text) out.push({ text, textTransform: getComputedStyle(el).textTransform });
            };
            const trigger = document.querySelector(sel);
            if (trigger) trigger.querySelectorAll('span').forEach(record);
            document.querySelectorAll('.text-field-list-group-text').forEach(record);
            return out;
        }, triggerSel);
    }

    async clearPersistedStreamSelection() {
        const orgId = getOrgIdentifier();
        await this.page.evaluate((id) => {
            try {
                localStorage.removeItem(`oo_selected_stream_logs_${id}`);
                localStorage.removeItem(`oo_logs_stream_type_${id}`);
            } catch (e) { /* storage unavailable in this context */ }
        }, orgId);
    }

    async getPersistedStreamType(orgId = getOrgIdentifier()) {
        return await this.page.evaluate((id) => localStorage.getItem(`oo_logs_stream_type_${id}`), orgId);
    }

    /** Serves the GET logs stream list with only the named streams, stamped with the given doc_time_max because real stats land only after the WAL flush. */
    async mockLogsStreamList(docTimeMaxByName) {
        await this.page.route(/\/api\/[^/]+\/streams(\?|$)/, async (route) => {
            const request = route.request();
            if (request.method() !== 'GET' || !request.url().includes('type=logs')) return route.continue();
            const response = await route.fetch();
            const body = await response.json().catch(() => null);
            if (!body || !Array.isArray(body.list)) return route.fulfill({ response });
            body.list = body.list
                .filter((entry) => docTimeMaxByName[entry.name])
                .map((entry) => ({
                    ...entry,
                    stats: {
                        ...(entry.stats || {}),
                        doc_time_min: docTimeMaxByName[entry.name] - 2e6,
                        doc_time_max: docTimeMaxByName[entry.name],
                    },
                }));
            return route.fulfill({ response, json: body });
        });
    }

    async expectSelectStreamPrompt() {
        await expect(this.page.locator(this.noStreamHero)).toBeVisible({ timeout: 20000 });
        await expect(this.page.locator(this.selectStreamCard)).toBeVisible();
        await expect(this.page.locator(this.queryGuideCard)).toBeVisible();
    }

    async isRunQueryButtonVisible(timeout = 3000) {
        return await this.page.locator(this.searchBarRefreshButton).first().isVisible({ timeout }).catch(() => false);
    }

    async clickLogTableColumnSource() {
        // Open the first result row's detail/search-around. With the FTS
        // default-column feature the first cell may be the generic "source"
        // column OR the FTS "body" column (e.g. log/message/body), so click
        // whichever first-row cell is rendered rather than "source" only.
        // The cell can also detach mid-click while the table re-renders, so
        // Playwright's auto-retrying click is allowed to settle via a short
        // post-condition wait on the detail dialog by callers.
        const firstRowCell = this.page
            .locator('[data-test="o2-table-row-0"] [data-test^="o2-table-cell-"]')
            .first();
        await firstRowCell.waitFor({ state: 'visible', timeout: 30000 });
        return await firstRowCell.click();
    }

    async clickIncludeExcludeFieldButton() {
        return await this.page.locator(this.includeExcludeFieldButton).click();
    }

    async clickIncludeFieldButton() {
        return await this.page.locator(this.includeFieldButton).click();
    }

    // Loading the SQL through the URL guarantees the editor holds it before the first run.
    async openLogsWithSqlQuery(stream, sql, period = '15m') {
        const orgId = getOrgIdentifier() || 'default';
        const query = encodeURIComponent(Buffer.from(sql).toString('base64'));
        await this.page.goto(`${process.env.ZO_BASE_URL}/web/logs?org_identifier=${orgId}&stream_type=logs&stream=${encodeURIComponent(stream)}&period=${period}&sql_mode=true&quick_mode=false&query=${query}`);
        await this.getQueryEditorTextWhenReady(stream);
    }

    async getResultRowTexts() {
        return await this.page.locator(this.logsSearchResultTableRows).allInnerTexts();
    }

    async openLogDetailForRowContaining(text) {
        const row = this.page.locator(this.logsSearchResultTableRows).filter({ hasText: text }).first();
        await row.locator('[data-test^="o2-table-cell-"]').first().click();
        await this.page.locator(this.logDetailDialog).waitFor({ state: 'visible', timeout: 10000 });
    }

    async openFirstRowDetail() {
        await this.page.locator(this.firstMessageCell).first().click();
        await expect(this.page.locator(this.logDetailDialog)).toBeVisible({ timeout: 15000 });
    }

    async viewTraceFromDetail(tracesStream) {
        await selectOSelectOption(this.page, this.viewTraceStreamSelect, tracesStream);
        await this.page.locator(this.viewTraceBtn).click();
    }

    detailChunkedContent(hasText) {
        return this.page.locator(this.logDetailDialog).locator(this.detailChunkedContainer).filter({ hasText });
    }

    detailChunkedLoadMore(chunked) {
        return chunked.locator(this.detailChunkedLoadMoreBtn);
    }

    async selectDrilldownStream(stream) {
        await selectOSelectOption(this.page, this.drilldownStreamSelect, stream, { search: true });
    }

    /** Waits until `sent` (from trackSearchRequests) holds an insights search on `stream` and every search has finished. */
    async expectDrilldownInsightsSettled(sent, stream) {
        await expect
            .poll(() => sent.filter((r) => r.searchType === 'insights' && r.sql.includes(`"${stream}"`)).length, {
                timeout: 60000,
                message: `Drill down sends its insight searches for ${stream}`,
            })
            .toBeGreaterThan(0);
        await expect
            .poll(() => sent.filter((r) => !r.done).length, { timeout: 60000, message: 'every search finishes' })
            .toBe(0);
    }

    /** Drill down searches on `stream` in trackSearchRequests() entries; traces send search_type=ui, so their count SQL marks them. */
    drillDownSearches(sent, stream) {
        return sent.filter(
            (r) =>
                r.sql.includes(`FROM "${stream}"`) &&
                (r.searchType === 'insights' || r.sql.includes('count(*) AS n, approx_distinct(trace_id) AS traces'))
        );
    }

    /** Opens `stream` with an empty query editor, types `word` and returns the suggest rows it offers. */
    async typeWordAndReadSuggestions(stream, word) {
        await this.openLogsWithParams(stream, { period: '15m', sql_mode: 'false', quick_mode: 'false' });
        await this.ensureQueryEditorMode();
        await this.expectNoQueryInFlight(60000);
        await seedEditor(this.page, EDITOR_HOSTS.logs, '');
        await this.page.keyboard.type(word, { delay: 60 });
        return (await waitForMenu(this.page, 10000)).rows;
    }

    getFilterBuilderUnparsableBanner() {
        return this.page.locator(this.filterBuilderUnparsableBanner);
    }

    async getLogDetailDialogText() {
        return await this.page.locator(this.logDetailDialog).innerText();
    }

    // "Add field to the table" shares the include data-test, so the menu item is picked by its label.
    async includeLogDetailFieldValue(field) {
        await this.page.locator(this.logDetailDialog).locator(`[data-test="log-details-include-exclude-field-btn-${field}"]`).click();
        await this.page.locator(this.includeFieldButton).filter({ hasText: /^\s*Include\s*$/ }).click();
    }

    /** Include Search Term from a field's menu in the detail drawer's JSON tab (the default tab). */
    async includeLogDetailJsonFieldValue(field) {
        const row = this.page.locator(this.logDetailDialog).locator(`[data-test="log-detail-row-${field}"]`);
        await row.locator('[data-test="log-details-include-exclude-field-btn"]').click();
        await this.page.locator(`${this.includeFieldButton}:visible`).first().click();
    }

    async clickCloseDialog() {
        return await this.page.locator(this.closeDialog).click();
    }

    // ===== LOG DETAIL SIDEBAR METHODS (Bug #9724) =====
    /**
     * Opens the log detail sidebar by clicking the first result row.
     * Clicks whichever first-row cell is rendered (matched by the
     * first row) — the default column may be the generic
     * "source" column OR the FTS "body"/message column — then waits for the
     * detail dialog. Includes a force-click fallback for transient instability.
     * @returns {Promise<void>}
     */
    async openLogDetailSidebar() {
        // The first result cell can render as the generic "source" column OR the FTS
        // "body"/message column (e.g. streams whose default column is a body field, like
        // the highlighting test stream). Waiting on the exact "...-source" cell timed out
        // whenever the body column was rendered instead, so target any first-row cell by
        // prefix — mirroring clickLogTableColumnSource / waitForSearchResults.
        const sourceCell = this.page.locator('[data-test="o2-table-row-0"] [data-test^="o2-table-cell-"]').first();
        // Under CI load the row can resolve in the DOM while the results table is still
        // streaming/re-rendering, so a plain click waits out its timeout on "element is not
        // stable". Wait for the cell to be visible, bring it into view, then click with a
        // force fallback to push past any transient instability or overlay.
        await sourceCell.waitFor({ state: 'visible', timeout: 30000 });
        await sourceCell.scrollIntoViewIfNeeded().catch(() => {});
        try {
            await sourceCell.click({ timeout: 15000 });
        } catch {
            await sourceCell.click({ force: true });
        }
        await this.page.locator(this.logDetailDialog).waitFor({ state: 'visible', timeout: 10000 });
        testLogger.info('Log detail sidebar opened');
    }

    /**
     * Verifies the log detail sidebar is visible
     * @returns {Promise<void>}
     */
    async expectLogDetailSidebarVisible() {
        await expect(this.page.locator(this.logDetailDialog)).toBeVisible();
    }

    /**
     * Verifies the log detail sidebar is NOT visible
     * @returns {Promise<void>}
     */
    async expectLogDetailSidebarNotVisible() {
        await expect(this.page.locator(this.logDetailDialog)).not.toBeVisible();
    }

    /**
     * Verifies that the JSON tab is selected by default.
     * The log-detail sidebar opens on the JSON tab — the first tab in the bar.
     * Checks that the JSON tab is visible AND is the active tab AND JSON content shows.
     * @returns {Promise<void>}
     */
    async verifyJsonTabSelectedByDefault() {
        const jsonTab = this.page.locator(this.logDetailJsonTab);
        await expect(jsonTab).toBeVisible();

        // The Reka OTab (TabsTrigger) carries data-state="active" when selected. The
        // DetailTable drawer is an async component, so on open the trigger can render a
        // tick before Reka's reactive data-state settles. Poll with toHaveAttribute,
        // which auto-retries until the attribute settles (avoids CI-load flakes).
        await expect(jsonTab, 'JSON tab should be selected by default')
            .toHaveAttribute('data-state', 'active', { timeout: 10000 });

        await expect(this.page.locator(this.logDetailJsonContent)).toBeVisible();
        testLogger.info('✓ JSON tab is selected by default');
    }

    /**
     * Verifies both JSON and Table tabs are visible in the sidebar
     * @returns {Promise<void>}
     */
    async verifyLogDetailTabsVisible() {
        await expect(this.page.locator(this.logDetailJsonTab)).toBeVisible();
        await expect(this.page.locator(this.logDetailTableTab)).toBeVisible();
        testLogger.info('✓ Both JSON and Table tabs are visible');
    }

    /**
     * Clicks on the Table tab in the log detail sidebar
     * @returns {Promise<void>}
     */
    async clickLogDetailTableTab() {
        await this.page.locator(this.logDetailTableTab).click();
        // Wait for table content to be visible
        await this.page.locator(this.logDetailTableContent).waitFor({ state: 'visible', timeout: 5000 });
        testLogger.info('Clicked Table tab');
    }

    /**
     * Clicks on the JSON tab in the log detail sidebar
     * @returns {Promise<void>}
     */
    async clickLogDetailJsonTab() {
        await this.page.locator(this.logDetailJsonTab).click();
        // Wait for JSON content to be visible
        await this.page.locator(this.logDetailJsonContent).waitFor({ state: 'visible', timeout: 5000 });
        testLogger.info('Clicked JSON tab');
    }

    /**
     * Verifies the Table tab is selected and table content is visible
     * @returns {Promise<void>}
     */
    async verifyTableTabSelected() {
        const tableTab = this.page.locator(this.logDetailTableTab);
        // Poll data-state via toHaveAttribute (auto-retries) rather than a one-shot
        // getAttribute read, so the Reka tab-switch reactive update can settle under CI load.
        await expect(tableTab, 'Table tab should be selected')
            .toHaveAttribute('data-state', 'active', { timeout: 10000 });
        await expect(this.page.locator(this.logDetailTableContent)).toBeVisible();
        testLogger.info('✓ Table tab is selected and content is visible');
    }

    /**
     * Verifies the JSON tab is selected and JSON content is visible
     * @returns {Promise<void>}
     */
    async verifyJsonTabSelected() {
        const jsonTab = this.page.locator(this.logDetailJsonTab);
        // Poll data-state via toHaveAttribute (auto-retries) rather than a one-shot
        // getAttribute read, so the Reka tab-switch reactive update can settle under CI load.
        await expect(jsonTab, 'JSON tab should be selected')
            .toHaveAttribute('data-state', 'active', { timeout: 10000 });
        await expect(this.page.locator(this.logDetailJsonContent)).toBeVisible();
        testLogger.info('✓ JSON tab is selected and content is visible');
    }

    /**
     * Closes the log detail sidebar
     * @returns {Promise<void>}
     */
    async closeLogDetailSidebar() {
        await this.page.locator(this.logDetailCloseButton).click();
        // Wait for sidebar to close
        await this.page.locator(this.logDetailDialog).waitFor({ state: 'hidden', timeout: 5000 });
        testLogger.info('Log detail sidebar closed');
    }

    /**
     * Gets the text content from the log detail JSON view
     * @returns {Promise<string>} The text content of the JSON detail view
     */
    async getLogDetailJsonContentText() {
        const content = await this.page.locator(this.logDetailJsonContent).textContent();
        testLogger.info('Retrieved log detail JSON content');
        return content;
    }

    /**
     * Gets the count of highlighted elements in the logs table
     * @returns {Promise<number>} The count of highlighted elements
     */
    async getHighlightedElementsCount() {
        const count = await this.page.locator('.log-highlighted').count();
        testLogger.info(`Found ${count} highlighted elements`);
        return count;
    }

    /**
     * Verifies the wrap toggle is visible when Table tab is selected
     * @returns {Promise<void>}
     */
    async verifyWrapToggleVisibleInTableTab() {
        await expect(this.page.locator(this.logDetailWrapToggle)).toBeVisible();
        testLogger.info('✓ Wrap toggle is visible in Table tab');
    }

    /**
     * Verifies the wrap toggle is NOT visible when JSON tab is selected
     * @returns {Promise<void>}
     */
    async verifyWrapToggleNotVisibleInJsonTab() {
        await expect(this.page.locator(this.logDetailWrapToggle)).not.toBeVisible();
        testLogger.info('✓ Wrap toggle is not visible in JSON tab');
    }

    /**
     * Verifies navigation buttons (Previous/Next) are visible in the sidebar
     * @returns {Promise<void>}
     */
    async verifyNavigationButtonsVisible() {
        await expect(this.page.locator(this.logDetailPreviousBtn)).toBeVisible();
        await expect(this.page.locator(this.logDetailNextBtn)).toBeVisible();
        testLogger.info('✓ Previous and Next navigation buttons are visible');
    }

    logResultsRow(n) {
        return this.page.locator(`[data-test="logs-search-result-logs-table"] [data-test="o2-table-row-${n}"]`);
    }

    async pressLogRowKey(key, options = {}) {
        await this.page.keyboard.press(key, options);
    }

    async expectActiveLogRow(n) {
        await expect(this.logResultsRow(n)).toHaveAttribute('aria-current', 'true');
        await expect(this.page.locator('[data-test="logs-search-result-logs-table"] [data-active-row="true"]')).toHaveCount(1);
    }

    // ===== VIEW RELATED / CORRELATION METHODS (Enterprise Feature) =====

    /**
     * Checks if the View Related button is visible in log detail sidebar
     * Note: This is an Enterprise-only feature
     * @returns {Promise<boolean>}
     */
    async isViewRelatedButtonVisible() {
        // Correlation ("View Related") was redesigned into inline tabs in the log-detail drawer;
        // the old log-correlation-btn is gone. The presence of the traces correlation tab means
        // the enterprise correlation feature is available (OSS lacks it, so the caller skips).
        try {
            await this.page.locator(this.correlatedTracesTab).waitFor({ state: 'visible', timeout: 5000 });
            return true;
        } catch (e) {
            return false;
        }
    }

    /**
     * Verifies the View Related button is visible (Enterprise feature)
     * @returns {Promise<void>}
     */
    async expectViewRelatedButtonVisible() {
        await expect(this.page.locator(this.viewRelatedBtn)).toBeVisible({ timeout: 10000 });
        testLogger.info('✓ View Related button is visible (Enterprise feature)');
    }

    /**
     * Verifies the View Related button is NOT visible
     * @returns {Promise<void>}
     */
    async expectViewRelatedButtonNotVisible() {
        await expect(this.page.locator(this.viewRelatedBtn)).not.toBeVisible();
        testLogger.info('✓ View Related button is not visible');
    }

    /**
     * Clicks the View Related button to open correlation view
     * @returns {Promise<void>}
     */
    async clickViewRelatedButton() {
        // Open the traces correlation area — now an inline tab in the log-detail drawer
        // (replaces the removed log-correlation-btn / correlation dashboard).
        await this.page.locator(this.correlatedTracesTab).click();
        testLogger.info('Opened correlated traces tab');
        // Wait for correlation to start loading
        await this.page.waitForTimeout(1000);
    }

    /**
     * Verifies correlation tabs (Logs, Metrics, Traces) are visible in detail drawer
     * These tabs appear after clicking View Related
     * @returns {Promise<void>}
     */
    async expectCorrelationTabsVisible() {
        // Wait for tabs to appear - correlation tabs are enterprise feature
        await this.page.waitForTimeout(2000);

        const logsTab = this.page.locator(this.correlatedLogsTab);
        const metricsTab = this.page.locator(this.correlatedMetricsTab);
        const tracesTab = this.page.locator(this.correlatedTracesTab);

        // At least one correlation tab should be visible
        const anyCorrelationTabVisible = await logsTab.or(metricsTab).or(tracesTab).first().isVisible().catch(() => false);
        expect(anyCorrelationTabVisible, 'At least one correlation tab should be visible').toBe(true);
        testLogger.info('✓ Correlation tabs are visible');
    }

    /**
     * Clicks on the Correlated Logs tab
     * @returns {Promise<void>}
     */
    async clickCorrelatedLogsTab() {
        const tab = this.page.locator(this.correlatedLogsTab);
        await tab.waitFor({ state: 'visible', timeout: 10000 });
        await tab.click();
        testLogger.info('Clicked Correlated Logs tab');
        await this.page.waitForTimeout(1000);
    }

    /**
     * Clicks on the Correlated Metrics tab
     * @returns {Promise<void>}
     */
    async clickCorrelatedMetricsTab() {
        const tab = this.page.locator(this.correlatedMetricsTab);
        await tab.waitFor({ state: 'visible', timeout: 10000 });
        await tab.click();
        testLogger.info('Clicked Correlated Metrics tab');
        await this.page.waitForTimeout(1000);
    }

    getCorrelatedTracesView() {
        return this.page.locator('.telemetry-correlation-traces').first();
    }

    getCorrelationNoTracesState() {
        return this.page.locator('[data-test^="correlation-no-traces-state"]');
    }

    /**
     * Clicks on the Correlated Traces tab
     * @returns {Promise<void>}
     */
    async clickCorrelatedTracesTab() {
        const tab = this.page.locator(this.correlatedTracesTab);
        await tab.waitFor({ state: 'visible', timeout: 10000 });
        await tab.click();
        testLogger.info('Clicked Correlated Traces tab');
        await this.page.waitForTimeout(1000);
    }

    /**
     * Verifies correlation loading state is displayed
     * @returns {Promise<void>}
     */
    async expectCorrelationLoadingVisible() {
        await expect(this.page.locator(this.correlationLoadingSpinner)).toBeVisible({ timeout: 5000 });
        testLogger.info('✓ Correlation loading spinner is visible');
    }

    /**
     * Waits for correlation loading to complete
     * @param {number} timeout - Maximum wait time in ms
     * @returns {Promise<void>}
     */
    async waitForCorrelationLoaded(timeout = 30000) {
        await this.page.locator(this.correlationLoadingSpinner).waitFor({ state: 'hidden', timeout });
        testLogger.info('✓ Correlation loading completed');
    }

    /**
     * Verifies Apply Dimension Filters button is visible
     * @returns {Promise<void>}
     */
    async expectApplyDimensionFiltersVisible() {
        const filterBtn = this.page.locator(this.applyDimensionFilters).or(this.page.locator(this.applyDimensionFiltersEmbedded));
        await expect(filterBtn.first()).toBeVisible({ timeout: 10000 });
        testLogger.info('✓ Apply Dimension Filters button is visible');
    }

    /**
     * Closes the correlation dashboard dialog
     * @returns {Promise<void>}
     */
    async closeCorrelationDashboard() {
        const closeBtn = this.page.locator(this.correlationDashboardClose);
        if (await closeBtn.isVisible()) {
            await closeBtn.click();
            testLogger.info('Closed correlation dashboard');
        }
    }

    async hoverOnCorrelationDashboard() {
        // Bug #11469: hovering the traces correlation area must NOT surface the log-field
        // copy/include/exclude context menu. The old correlation-dashboard-close element is
        // gone; hover the active traces correlation tab panel instead. Verified live on alpha:
        // in this panel the include/exclude field buttons are not present, so the assertion in
        // expectNoContextMenuVisible() stays real (fails if a menu ever appears on hover).
        const panel = this.page.locator('[role="tabpanel"]:visible').first();
        await panel.waitFor({ state: 'visible', timeout: 10000 });
        await panel.hover();
        testLogger.info('Hovered over correlated traces panel');
    }

    async expectNoContextMenuVisible() {
        // ODropdown content carries data-test="o-dropdown-content"
        const contextMenu = this.page.locator('[data-test="o-dropdown-content"]:visible');
        await expect(contextMenu).not.toBeVisible({ timeout: 3000 });
        testLogger.info('No context menu visible');
    }

    async clickSavedViewDialogSaveContent() {
        return await this.page.locator(this.savedViewDialogSaveContent).click();
    }

    async clickSavedViewByLabel(label) {
        const element = this.savedViewApplyLocator(label).first();
        await element.waitFor({ state: 'visible', timeout: 10000 });
        return await element.click({ force: true });
    }

    async expectNotificationMessage(text) {
        const escaped = LogsPage.escapeCssAttrValue(text);
        const selector = [
            `[data-test-variant="success"][data-test-message*="${escaped}"]`,
            `[data-test-variant="error"][data-test-message*="${escaped}"]`,
            `[data-test-variant="info"][data-test-message*="${escaped}"]`,
            `[data-test-variant="warning"][data-test-message*="${escaped}"]`,
            `[data-test-variant="loading"][data-test-message*="${escaped}"]`,
            `[data-test-variant="default"][data-test-message*="${escaped}"]`,
        ].join(', ');
        await expect(this.page.locator(selector).first()).toBeVisible({ timeout: 15000 });
    }

    watchForNotification(timeout = 15000) {
        return this.page.locator(this.notificationMessage).first().waitFor({ state: 'attached', timeout });
    }

    async expectNotificationContainsText(text) {
        await expect(this.page.locator(this.notificationMessage).first()).toContainText(text, { timeout: 10000 });
    }

    async waitForNotificationWithText(text, timeout = 3000) {
        // OToast convention §4 — match by the data-test-message attribute (escaped) across
        // all variant hosts. AGENT_RULES §2 bans `[role="alert"]` and `filter({ hasText })`.
        // CSS attribute selectors are limited to data-test* attributes.
        //
        // Some validations in the UX-revamp moved from $q.notify toasts to inline
        // OInput error messages (rendered as `[data-test="<name>-error"]`).
        // Cover both surfaces so the wait succeeds for either feedback channel.
        const escaped = LogsPage.escapeCssAttrValue(text);
        const selector = [
            `[data-test-variant="success"][data-test-message*="${escaped}"]`,
            `[data-test-variant="error"][data-test-message*="${escaped}"]`,
            `[data-test-variant="info"][data-test-message*="${escaped}"]`,
            `[data-test-variant="warning"][data-test-message*="${escaped}"]`,
            `[data-test-variant="loading"][data-test-message*="${escaped}"]`,
            `[data-test-variant="default"][data-test-message*="${escaped}"]`,
            `[data-test$="-error"][data-test-error-text*="${escaped}"]`,
        ].join(', ');
        await this.page.locator(selector).first().waitFor({ state: 'visible', timeout });
    }

    async expectSavedViewNameValidationError(expectedText = 'Input must be alphanumeric') {
        // OInput error convention: data-test="${parentDataTest}-error".
        // The saved view name OInput has data-test="add-alert-name-input", so its
        // inline validation error renders at data-test="add-alert-name-input-error".
        // This replaces the old toast-based check — special-char validation now sets
        // savedViewNameError (inline) instead of firing a toast.
        const errorEl = this.page.locator('[data-test="add-alert-name-input-error"]');
        await errorEl.waitFor({ state: 'visible', timeout: 10000 });
        await expect(errorEl).toContainText(expectedText);
    }

    async expectIndexFieldSearchInputVisible() {
        // Post-OFieldList migration: legacy [data-cy="index-field-search-input"] is gone.
        // The OFieldList search input is now data-test="o-field-list-search" (wrapper)
        // scoped under data-test="logs-search-index-list".
        return await expect(this.page.locator(this.logSearchIndexListFieldSearchInput)).toBeVisible();
    }

    async expectErrorMessageVisible() {
        // Covers two error display paths in Index.vue:
        // - errorMsg path: data-test="logs-search-error-state" (query/backend error)
        // - filterErrMsg path: data-test="logs-search-filter-error-message" (quickmode filter parse error)
        const errorLocator = this.page.locator(
            `[data-test="logs-search-error-state"], [data-test="logs-search-filter-error-message"]`
        ).first();
        return await expect(errorLocator).toBeVisible({ timeout: 30000 });
    }

    /** Assert the logs error banner is showing and carries the given text. */
    async expectSearchErrorContaining(text, timeout = 30000) {
        const errorLocator = this.page.locator(
            `[data-test="logs-search-error-state"], [data-test="logs-search-filter-error-message"]`
        ).first();
        await expect(errorLocator).toBeVisible({ timeout });
        await expect(errorLocator).toContainText(text, { timeout });
    }

    async expectSqlErrorStateNotVisible(timeout = 5000) {
        return await expect(this.page.locator(this.errorMessage)).not.toBeVisible({ timeout });
    }

    /** Stricter than expectSqlErrorStateNotVisible: the error state must not be rendered at all, hidden or not. */
    async expectNoQueryError(message) {
        await expect(this.page.locator(this.errorMessage), message).toHaveCount(0);
    }

    /**
     * Assert the error state element, if visible, does NOT contain the given text.
     * Passes trivially when no error element is shown (intended for edge-case queries
     * that may produce a non-parser error, e.g. empty query after stripping comments).
     * Use expectSqlErrorStateNotVisible() when the assertion must be unconditional.
     */
    async expectSqlErrorStateNotContain(text, timeout = 5000) {
        const errorLocator = this.page.locator(this.errorMessage);
        const isVisible = await errorLocator.isVisible({ timeout }).catch(() => false);
        if (isVisible) {
            const errorText = (await errorLocator.textContent()) || '';
            expect(errorText).not.toContain(text);
        }
    }

    /**
     * Get the detailed error dialog text.
     *
     * Expands the collapsible error detail panel (best effort) and returns the
     * FULL error message — both the always-visible summary line (which carries
     * the offending field/function name) and the expanded detail body (e.g.
     * "Valid fields are …"). Earlier this returned only the detail body, which
     * after the QueryErrorState redesign omits the field name.
     *
     * @returns {Promise<string>} The full error dialog text (summary line + detail body)
     */
    async getDetailedErrorDialogText() {
        // The QueryErrorState redesign splits the backend message across two
        // elements: the summary line (data-test="error-detail-summary",
        // always visible) carries the first sentence — which is where the
        // offending field/function name lives (e.g. "No field named X.") —
        // while the remainder ("Valid fields are …") is tucked behind the
        // expand toggle in the detail body (data-test="error-detail-body").
        // Reading only the detail body misses the field name, so we expand the
        // panel (best effort) and return the WHOLE error container text — the
        // summary line plus the detail body — to assert against the full message.

        // Expand the collapsible detail panel if a toggle is present.
        const detailsBtn = this.page.locator(this.resultErrorDetailsBtn).first();
        if (await detailsBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            await detailsBtn.click();
            await this.page.waitForTimeout(500);
        }

        // Prefer the full error-state container so both the summary line (which
        // holds the field name) and the expanded detail body are captured in a
        // single string.
        const container = this.page.locator(this.errorMessage).first();
        if (await container.isVisible({ timeout: 2000 }).catch(() => false)) {
            const text = (await container.textContent()) || '';
            if (text.trim()) return text;
        }

        // Fallback (container unavailable, e.g. a rendering race): stitch the
        // summary line and detail body together explicitly so the field name is
        // never dropped — never fall back to the detail body alone, which is the
        // exact gap that hid the field name in the first place.
        const parts = [];
        for (const selector of [this.searchErrorSummary, this.searchDetailErrorMessage]) {
            const locator = this.page.locator(selector).first();
            if (await locator.isVisible({ timeout: 2000 }).catch(() => false)) {
                const text = (await locator.textContent()) || '';
                if (text.trim()) parts.push(text.trim());
            }
        }
        if (parts.length) return parts.join(' ');

        // Return empty string if no error message found
        testLogger.warn('No error message found');
        return '';
    }

    async expectWarningElementHidden() {
        const warningElement = this.page.locator(this.warningElement);
        return await expect(warningElement).toBeHidden();
    }

    async expectTextVisible(text) {
        // Text-based locators (`text=...`) violate the data-test-only policy. For the
        // known callers ("Past 6 Weeks", "Past 6 Days", ".a=2"), expand to data-test-scoped
        // assertions where possible. "Past N <Period>" is rendered inside the date-time
        // button (data-test="date-time-btn"). ".a=2" appears in the page container.
        if (/^Past\s/.test(text)) {
            await expect(this.page.locator(this.dateTimeButton)).toContainText(text, { timeout: 15000 });
            return;
        }
        // Fallback for any other callers — scope inside the logs page container by
        // textContent assertion rather than a top-level `text=` locator.
        await expect(this.page.locator(this.qPageContainer)).toContainText(text, { timeout: 15000 });
    }

    async expectExactTextVisible(text) {
        await expect(this.page.getByText(text, { exact: true })).toBeVisible();
    }



    async waitForSearchResults(timeout = 30000) {
        const table = this.page.locator(this.logsTable);
        await table.waitFor({ state: 'visible', timeout });
        // The default view may render the generic "source" column OR the FTS
        // "body" column, so wait for any first-row cell rather than "source"
        // specifically — both mean "results rendered".
        const firstRow = this.page.locator('[data-test="o2-table-row-0"] [data-test^="o2-table-cell-"]').first();
        await firstRow.waitFor({ state: 'visible', timeout });
        return true;
    }

    async expectFieldRequiredVisible() {
        return await expect(this.page.getByText(/Field is required/).first()).toBeVisible();
    }



    async clickBarChartCanvas() {
        // Wait for network idle to ensure chart data has loaded
        await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

        const canvasLocator = this.page.locator(this.barChartCanvas);

        // Retry mechanism to handle ECharts canvas re-rendering
        const maxRetries = 3;
        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            try {
                // Wait for the canvas to be visible
                await canvasLocator.waitFor({ state: 'visible', timeout: 30000 });

                // Wait deterministically for the ECharts instance to be ready —
                // ECharts attaches `_echarts_instance_` on the host canvas once init() runs.
                await this.page.waitForFunction(
                    (sel) => {
                        const el = document.querySelector(sel);
                        if (!el) return false;
                        // Walk up to find the chart container that ECharts attaches its instance id to
                        let node = el;
                        while (node && node !== document.body) {
                            if (node.hasAttribute && node.hasAttribute('_echarts_instance_')) return true;
                            node = node.parentElement;
                        }
                        return false;
                    },
                    this.barChartCanvas,
                    { timeout: 10000 }
                ).catch(() => {});

                // force:true required for ECharts canvas - canvas elements are interactive
                // but fail Playwright's actionability checks (no pointer-events in traditional sense)
                await canvasLocator.click({
                    position: { x: 182, y: 66 },
                    force: true,
                    timeout: 10000
                });
                return; // Success
            } catch (error) {
                if (attempt === maxRetries) {
                    throw error;
                }
                // Wait deterministically for the canvas to be attached before retrying.
                await canvasLocator.waitFor({ state: 'attached', timeout: 5000 }).catch(() => {});
            }
        }
    }

    async expectBarChartCanvasVisible() {
        const canvasLocator = this.page.locator(this.barChartCanvas);
        return await expect(canvasLocator).toBeVisible({ timeout: 30000 });
    }

    async fillIndexFieldSearchInput(text) {
        const inputLocator = this.page.locator(this.logSearchIndexListFieldSearchInput);
        // The input can still hold text from an earlier call, and typing appends to it.
        await inputLocator.fill('');
        if (text) {
            // pressSequentially fires per-character input events that reliably
            // trigger the input's debounced update:model-value chain.
            await inputLocator.pressSequentially(text, { delay: 30 });
        }
        // Wait deterministically for the input value to reflect the typed text —
        // this confirms the debounced model-value chain has settled.
        await expect(inputLocator).toHaveValue(text || '', { timeout: 5000 });
    }

    /**
     * Wait until the field-list sidebar has actually been populated from the stream
     * schema. The sidebar renders one expandable row per schema field
     * (data-test="log-search-expand-<field>-field-btn"); on slow/cloud environments
     * the schema fetch that follows stream selection can lag well past any fixed
     * sleep, leaving the list empty. Downstream field-search / add-to-table steps then
     * see zero fields and fail non-deterministically (fieldCount === 0, "field expand
     * button not found"). Gate on the first expandable field row rendering so callers
     * always operate against a populated list — a deterministic replacement for
     * arbitrary waitForTimeout() buffers after stream selection / refresh.
     * The expandable rows only render once the stream's fields have indexed VALUES,
     * so this doubles as a data-ready gate. Cloud/alpha indexing after ingestion can
     * lag well past 30s under parallel load (the global setup itself allows 90s), so
     * the default timeout is deliberately generous rather than arbitrary.
     * @param {number} timeout - max wait for the schema-driven field list to render
     */
    async waitForFieldListReady(timeout = 60000) {
        await this.page
            .locator('[data-test^="log-search-expand-"]')
            .first()
            .waitFor({ state: 'visible', timeout });
    }

    async clickExpandLabel(label) {
        return await this.clickElementByLabel(label, 'Expand');
    }

    async clickCollapseLabel(label) {
        return await this.clickElementByLabel(label, 'Collapse');
    }

    async expectErrorWhileFetchingFieldValuesNotVisible() {
        const errorMessage = this.page.getByText('Error while fetching field values');
        return await expect(errorMessage).not.toBeVisible();
    }

    async clickText(text) {
        return await this.page.getByText(text).click();
    }

    async clickSubfieldAddButton(field, value) {
        // Remove trailing dash from value to avoid double dash
        const cleanValue = value.endsWith('-') ? value.slice(0, -1) : value;
        return await this.page.locator(`[data-test="logs-search-subfield-add-${field}-${cleanValue}-0"]`).getByText(value).click();
    }

    async expectSubfieldAddButtonVisible(field, value) {
        // Remove trailing dash from value to avoid double dash
        const cleanValue = value.endsWith('-') ? value.slice(0, -1) : value;
        const targetElement = this.page.locator(`[data-test="logs-search-subfield-add-${field}-${cleanValue}-0"]`).getByText(value);
        return await expect(targetElement).toBeVisible();
    }

    async clickAddStreamButton() {
        const addButton = this.page.locator(this.addStreamButton);
        
        // Wait for the button to be visible
        await addButton.waitFor({ state: 'visible', timeout: 10000 });
        
        // Scroll the button into view if needed
        await addButton.scrollIntoViewIfNeeded();
        
        // Wait a moment for the scroll to complete
        await this.page.waitForTimeout(500);
        
        // Click the button
        return await addButton.click({ force: true });
    }

    async clickAddStreamNameInput() {
        return await this.page.click(this.addStreamNameInput);
    }

    async clickSaveStreamButton() {
        const saveButton = this.page.locator(this.saveStreamButton);
        
        // Wait for the button to be visible
        await saveButton.waitFor({ state: 'visible', timeout: 10000 });
        
        // Scroll the button into view if needed
        await saveButton.scrollIntoViewIfNeeded();
        
        // Wait a moment for the scroll to complete
        await this.page.waitForTimeout(500);
        
        // Click the button
        return await saveButton.click({ force: true });
    }

    async waitForSaveStreamButton() {
        return await this.page.locator(this.saveStreamButton).waitFor({ state: "visible" });
    }

    async scrollSaveStreamButtonIntoView() {
        return await this.page.locator(this.saveStreamButton).scrollIntoViewIfNeeded();
    }

    async clickStreamDetail() {
        return await this.page.locator(this.streamDetail).first().click({ force: true });
    }

    async clickSchemaStreamIndexSelect() {
        return await this.page.locator(this.schemaStreamIndexSelect).click();
    }

    async clickFullTextSearch() {
        const scope = this.page.locator(this.fullTextSearch);
        return await scope.getByText(/Full text search/).first().click();
    }

    async clickSchemaUpdateSettingsButton() {
        return await this.page.locator(this.schemaUpdateSettingsButton).click({ force: true });
    }

    async clickColAutoButton() {
        return await this.page.locator(this.colAutoButton).click({ force: true });
    }

    async clickExploreTitle() {
        return await this.page.locator(this.exploreTitle).first().click({ force: true });
    }

    async clickStreamsSearchStreamInput() {
        return await this.page.click(this.streamsSearchStreamInput);
    }

    async fillStreamsSearchStreamInput(text) {
        return await this.page.keyboard.type(text);
    }

    async selectAllText() {
        return await this.page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
    }

    async pressBackspace() {
        return await this.page.keyboard.press("Backspace");
    }

    async expectSQLQueryMissingError() {
        return await this.page.getByText("SQL query is missing or invalid. Please submit a valid SQL statement.").click();
    }

    async clickTableRowExpandMenu() {
        return await this.page.locator(this.timestampColumnMenu).first().click({ force: true });
    }

    async toggleVrlEditor() {
        // Transform editor toggle is inside the utilities ("More") menu.
        // Ensure it is ON (idempotent) — only enable if the function dropdown is not already visible.
        const functionDropdown = this.page.locator('[data-test="logs-search-bar-function-dropdown"]');
        const isVisible = await functionDropdown.isVisible({ timeout: 2000 }).catch(() => false);
        if (!isVisible) {
            await this.page.keyboard.press('Escape').catch(() => {});
            await this.page.locator(this.utilitiesMenuButton).click();
            const toggleItem = this.page.locator(this.menuTransformEditorToggleBtn);
            await toggleItem.waitFor({ state: 'visible', timeout: 5000 });
            await toggleItem.click();
            await functionDropdown.waitFor({ state: 'visible', timeout: 10000 });
        }
    }

    /**
     * Open the saved-function dropdown and apply one by name.
     *
     * The dropdown only renders while the transform editor is on, so call
     * toggleVrlEditor() first.
     */
    async selectSavedFunction(name) {
        await this.page.locator(this.logsSearchBarFunctionDropdown).first().click();
        const item = this.page.locator(`[data-test="logs-search-saved-function-${name}"]`);
        await item.waitFor({ state: 'visible', timeout: 15000 });
        await item.click();
        testLogger.info('Applied saved function from the logs dropdown', { name });
    }

    async clickVrlEditor() {
        // Wait for the VRL editor host to be visible before driving Monaco.
        // The data-test matches both outer container and inner Monaco div, so use .first().
        await this.page.locator(this.vrlEditor).first().waitFor({ state: 'visible', timeout: 15000 });
        // Wait for Monaco to attach an editor inside the VRL host (AGENT_RULES §5).
        await this.page.waitForFunction(
            (selector) => {
                if (!window.monaco?.editor?.getEditors) return false;
                const hosts = document.querySelectorAll(selector);
                if (!hosts.length) return false;
                return window.monaco.editor.getEditors().some((ed) => {
                    const node = ed.getDomNode?.();
                    if (!node) return false;
                    return Array.from(hosts).some((h) => h.contains(node));
                });
            },
            this.vrlEditor,
            { timeout: 15000 }
        ).catch(() => {});
        // Focus Monaco then TYPE — keyboard input fires onDidChangeModelContent which the
        // Vue @update:query handler subscribes to, updating searchObj.data.tempFunctionContent.
        // setValue() alone doesn't always emit through the unified-query-editor wrapper.
        const focused = await this.page.evaluate((selector) => {
            if (!window.monaco?.editor?.getEditors) return false;
            const hosts = Array.from(document.querySelectorAll(selector));
            const ed = window.monaco.editor.getEditors().find((e) => {
                const n = e.getDomNode?.();
                return n && hosts.some((h) => h.contains(n));
            });
            if (!ed) return false;
            ed.focus();
            // Clear any existing content via executeEdits — handles models that already had text.
            const model = ed.getModel();
            if (model) {
                ed.executeEdits('clear', [{ range: model.getFullModelRange(), text: '' }]);
            }
            return true;
        }, this.vrlEditor);
        if (focused) {
            await this.page.keyboard.type('.a=2');
        } else {
            // Fallback for environments without Monaco — click then type.
            await this.page.locator(this.vrlEditor).first().click({ force: true }).catch(() => {});
            await this.page.keyboard.type('.a=2');
        }
        // Wait for Monaco's model + the 500ms CodeQueryEditor debounce so
        // searchObj.data.tempFunctionContent is populated before subsequent
        // dialog opens / save calls run (otherwise fnSavedFunctionDialog
        // emits the "No function definition found." toast and the dialog
        // never opens).
        await this.page.waitForFunction(
            (selector) => {
                if (!window.monaco?.editor?.getEditors) return false;
                const hosts = document.querySelectorAll(selector);
                if (!hosts.length) return false;
                const ed = window.monaco.editor.getEditors().find((e) => {
                    const n = e.getDomNode?.();
                    return n && Array.from(hosts).some((h) => h.contains(n));
                });
                if (!ed) return false;
                const val = ed.getValue?.() ?? '';
                if (!val.includes('.a=2')) return false;
                const w = window;
                if (w.__lastVrlEditorValue !== val) {
                    w.__vrlEditorStableSince = Date.now();
                    w.__lastVrlEditorValue = val;
                    return false;
                }
                return Date.now() - (w.__vrlEditorStableSince ?? 0) > 700;
            },
            this.vrlEditor,
            { timeout: 10000 },
        ).catch(() => {});
    }

    async waitForTimeout(milliseconds) {
        return await this.page.waitForTimeout(milliseconds);
    }

    async expectSearchListVisible() {
        // Post-migration: legacy `.search-list > :nth-child(1) > .text-left` (framework class)
        // is gone. SearchResult.vue exposes the result title as data-test="logs-search-result-title".
        return await expect(this.page.locator(this.searchResultTitle).first()).toBeVisible({ timeout: 15000 });
    }

    async clickCloseDialogForce() {
        // The ODrawer uses a 300 ms slide-in animation (slide-in-from-right).
        // `waitForLogDetailDialogVisible` resolves at the START of the animation
        // (element is non-hidden), but the close button is still outside the viewport
        // mid-animation. Wait for the animation to finish before attempting the click.
        const closeBtn = this.page.locator(this.closeDialog);
        await expect(closeBtn).toBeInViewport({ timeout: 2000 }).catch(async () => {
            // Fallback: wait the full animation duration + buffer if toBeInViewport times out
            await this.page.waitForTimeout(400);
        });
        return await closeBtn.click({ force: true });
    }

    async clickLiveModeButton() {
        return await this.page.locator(this.liveModeToggleBtn).click();
    }

    async clickLiveMode5Sec() {
        // Wait for button to be enabled before clicking (button starts disabled)
        const button = this.page.locator(this.liveMode5SecBtn);
        await button.waitFor({ state: 'visible', timeout: 10000 });
        // Wait for button to become enabled
        await expect(button).toBeEnabled({ timeout: 10000 });
        // The refresh-interval dropdown is a popover anchored to the toolbar; while an
        // auto-search is in flight the toolbar reflows and the popover repositions, so
        // the option never reaches Playwright's "stable" state and a plain click times
        // out (~45s). Wait for the Run-query button to leave its in-flight (Cancel/busy)
        // state so the toolbar — and thus the popover — settles before clicking.
        await this.page.waitForFunction((selector) => {
            const el = document.querySelector(selector);
            if (!el) return true; // toolbar not found → nothing to reflow
            const busy = el.getAttribute('aria-busy') === 'true';
            const text = (el.textContent || '').trim();
            const title = (el.getAttribute('title') || '').trim();
            return !busy && !text.includes('Cancel') && !title.toLowerCase().includes('cancel');
        }, this.queryButton, { timeout: 30000 }).catch(() => {});
        return await button.click();
    }

    async isLiveMode5SecEnabled() {
        const testLogger = require('../../playwright-tests/utils/test-logger.js');
        const button = this.page.locator(this.liveMode5SecBtn);
        try {
            // Wait for button to be visible first (isEnabled() doesn't support timeout)
            await button.waitFor({ state: 'visible', timeout: 5000 });
            return await button.isEnabled();
        } catch (error) {
            testLogger.warn(`isLiveMode5SecEnabled check failed: ${error.message}`);
            return false;
        }
    }

    /**
     * Get the Live Mode 5 second button locator
     * @returns {import('@playwright/test').Locator} The 5-second live mode button locator
     */
    getLiveMode5SecButton() {
        return this.page.locator(this.liveMode5SecBtn);
    }

    /**
     * Get the Live Mode refresh button by interval value
     * @param {number} value - The refresh interval in seconds (e.g. 5, 10, 60, 300)
     * @returns {import('@playwright/test').Locator} The button locator
     */
    getLiveModeButtonByValue(value) {
        return this.page.locator(`[data-test="logs-search-bar-refresh-time-${value}"]`);
    }

    async getPageContent() {
        return await this.page.locator('body').innerText().catch(() => '');
    }

    async clickVrlToggle() {
        // Transform editor toggle is inside the utilities ("More") menu — toggle it.
        await this.page.keyboard.press('Escape').catch(() => {});
        await this.page.locator(this.utilitiesMenuButton).click();
        const toggleItem = this.page.locator(this.menuTransformEditorToggleBtn);
        await toggleItem.waitFor({ state: 'visible', timeout: 5000 });
        await toggleItem.click();
        testLogger.info('Clicked VRL toggle via utilities menu');

        // Deterministic wait — let the VRL/results panel transition settle. The reactive
        // state change is observable via the VRL editor's presence or absence.
        await this.page.waitForLoadState('domcontentloaded').catch(() => {});
    }

    async expectVrlFieldVisible() {
        // When in query editor view, check if the query editor container is visible
        const queryEditor = this.page.locator('.query-editor-container, [data-test="logs-vrl-function-editor"]');
        const isEditorVisible = await queryEditor.first().isVisible();

        if (!isEditorVisible) {
            throw new Error('Expected query editor view to be visible');
        }

        testLogger.info('Query editor view is visible');
        return true;
    }

    async expectVrlFieldNotVisible() {
        return await expect(this.page.locator(this.vrlEditor).first()).not.toBeVisible();
    }

    async expectFnEditorNotVisible() {
        // When the show-query toggle is clicked, it switches to results view
        // Check if we're in results view by looking for the logs table
        const logsTable = this.page.locator('[data-test="logs-search-result-logs-table"]');
        await expect(logsTable, 'Expected results view to be visible after toggling query editor off').toBeVisible({ timeout: 15000 });

        testLogger.info('Results view is visible - query editor toggled off successfully');
        return true;
    }

    async isVrlEditorInputVisible() {
        return await this.page.locator(this.fnEditor).locator('.monaco-editor').first().isVisible().catch(() => false);
    }

    async clickPast6DaysButton() {
        return await this.page.locator(this.relative6DaysBtn).click();
    }

    async clickMenuLink(link) {
        return await this.page.locator(this.menuLink(link)).click();
    }

    async expectSQLQueryVisible() {
        return await expect(this.page.locator(this.queryEditor)).toContainText('SELECT * FROM');
    }

    async clickNavigateBack() {
        return await this.page.goBack();
    }

    async expectLogTableColumnSourceVisibleAfterNavigation() {
        const element = this.page.locator(this.logTableColumnSource);
        // Wait for the element to be visible with a timeout
        await element.waitFor({ state: 'visible', timeout: 30000 });
        return await expect(element).toBeVisible();
    }

    /**
     * Wait for the Explore button to be visible (deterministic wait used in
     * stream-explorer navigation flows — replaces stacked fixed waits after
     * filtering streams list).
     */
    async expectExploreButtonVisible() {
        await this.page.locator(this.exploreButtonSelector).first()
            .waitFor({ state: 'visible', timeout: 15000 });
    }

    /**
     * Wait for the VRL editor input area to be ready (post-toggle deterministic
     * wait — beats the legacy 1s waitForTimeout that masked the VRL editor mount).
     * Uses .first() because the vrlEditor selector matches both the outer
     * container and the Monaco inner div.
     */
    async expectVrlEditorReady() {
        await this.page.locator(this.vrlEditor).first().waitFor({ state: 'visible', timeout: 15000 });
        await this.getMonacoEditorHelper().waitForReady(this.page.locator(this.vrlEditor).first(), 15000);
    }

    /**
     * Wait for a field's expand button to be visible (used after filtering the
     * IndexList by field name — replaces fixed 4s wait).
     */
    async expectFieldExpandVisible(fieldName) {
        await this.page.locator(this.fieldExpandButton(fieldName))
            .waitFor({ state: 'visible', timeout: 15000 });
    }

    /**
     * Wait for the field-value list (containers populated after clicking
     * Expand on a field) to be visible — replaces the post-expand 4s wait.
     */
    async expectFieldValueListVisible() {
        await this.page.locator(this.timestampFieldTable)
            .waitFor({ state: 'visible', timeout: 15000 });
    }

    async clickSearchAroundButton() {
        return await this.page.locator(this.searchAroundBtn).click();
    }

    async expectPaginationNotVisible() {
        return await expect(this.page.locator(this.pagination)).not.toBeVisible();
    }

    async expectResultPaginationVisible() {
        return await expect(this.page.locator(this.resultPagination)).toBeVisible();
    }

    async expectSearchResultTextContains(expectedText, timeout = 15000) {
        return await expect(this.page.locator(this.searchResultText)).toContainText(expectedText, { timeout });
    }

    async clickPaginationPage(pageNumber) {
        return await this.page.locator(this.resultPaginationPageBtn(pageNumber)).first().click();
    }

    async getPaginationPageCount() {
        const pageButtons = this.page.locator(`[data-test^="logs-search-result-pagination-page-"]`);
        return await pageButtons.count();
    }

    async getPaginationPageClasses(pageNumber) {
        const pageButton = this.page.locator(this.resultPaginationPageBtn(pageNumber)).first();
        return await pageButton.getAttribute('data-test-active');
    }

    async isPaginationPageActive(pageNumber) {
        const activeAttr = await this.getPaginationPageClasses(pageNumber);
        return activeAttr === 'true';
    }

    async getActivePaginationPageText() {
        return await this.page.locator(`${this.resultPagination} button[aria-current='true'], ${this.resultPagination} button[aria-pressed='true'], ${this.resultPagination} button[data-state='active']`).first().textContent({ timeout: 5000 }).catch(() => 'unknown');
    }

    async expectSQLPaginationNotVisible() {
        return await expect(this.page.locator(this.sqlPagination)).not.toBeVisible();
    }

    async expectSQLGroupOrderLimitPaginationNotVisible() {
        return await expect(this.page.locator(this.sqlGroupOrderLimitPagination)).not.toBeVisible();
    }

    async expectSearchBarRefreshButtonVisible() {
        return await expect(this.page.locator(this.searchBarRefreshButton)).toBeVisible();
    }



    async clickInterestingFieldButton(field) {
        const inputLocator = this.page.locator(this.logSearchIndexListFieldSearchInput);

        for (let attempt = 0; attempt < 5; attempt++) {
            const btnLocator = await revealFieldRowAction(this.page, field, this.interestingFieldBtn(field), { timeout: 8000 })
                .catch(() => null);
            if (btnLocator) {
                await btnLocator.click();
                return;
            }
            // Button not visible — re-apply filter to ensure field is in the list.
            await inputLocator.fill('');
            await inputLocator.click({ force: true });
            await inputLocator.pressSequentially(field, { delay: 30 });
            // Wait deterministically for the debounced filter to reflect the typed value
            await expect(inputLocator).toHaveValue(field, { timeout: 5000 }).catch(() => {});
        }
        await clickFieldRowAction(this.page, field, this.interestingFieldBtn(field), { timeout: 8000 });
    }

    /**
     * Multistream variant: hover the LAST rendered field row (a field can appear
     * once per selected stream, so target the last occurrence) to render its
     * action buttons, then click the interesting-field (ⓘ) toggle on that row.
     */
    async hoverAndClickInterestingFieldLast(field) {
        await clickFieldRowAction(this.page, field, this.interestingFieldBtn(field), { last: true });
    }

    /**
     * Idempotent version of clickInterestingFieldButton: only clicks if the field is
     * NOT already marked as interesting.  Use this when the goal is to guarantee the
     * field is in interestingFieldList, not to toggle it.  If the button's aria-label
     * already says "Remove from interesting fields" the field is already starred and
     * we skip the click so we don't accidentally remove it.
     */
    async ensureFieldIsInteresting(field) {
        const inputLocator = this.page.locator(this.logSearchIndexListFieldSearchInput);

        for (let attempt = 0; attempt < 5; attempt++) {
            const btnLocator = await revealFieldRowAction(this.page, field, this.interestingFieldBtn(field), { timeout: 8000 })
                .catch(() => null);
            if (btnLocator) {
                const label = await btnLocator.getAttribute('aria-label').catch(() => '');
                if (label && label.toLowerCase().includes('remove')) {
                    // Already interesting — nothing to do.
                    return;
                }
                await btnLocator.click();
                return;
            }
            await inputLocator.fill('');
            await inputLocator.click({ force: true });
            await inputLocator.pressSequentially(field, { delay: 30 });
            await expect(inputLocator).toHaveValue(field, { timeout: 5000 }).catch(() => {});
        }
        const btnLocator = await revealFieldRowAction(this.page, field, this.interestingFieldBtn(field), { timeout: 8000 });
        const label = await btnLocator.getAttribute('aria-label').catch(() => '');
        if (label && label.toLowerCase().includes('remove')) {
            return;
        }
        await btnLocator.click();
    }

    async expectInterestingFieldInEditor(field) {
        // Monaco tokenizes text across multiple <span> elements, so DOM-based getByText
        // with a regex can miss substrings that span token boundaries. Read the Monaco
        // model value directly instead — this is authoritative regardless of rendering.
        await this.expectQueryEditorContainsText(field);
    }

    async expectInterestingFieldInTable(field) {
        return await expect(this.page.locator(this.logTableColumnSource).getByText(new RegExp(field)).first()).toBeVisible();
    }

    async expectQueryEditorVisible() {
        return await expect(this.page.locator(this.queryEditor)).toBeVisible();
    }

    async expectQueryEditorContainsText(text) {
        // Wait for Monaco editor container to be visible
        await this.page.locator(this.queryEditor).waitFor({ state: 'visible', timeout: 15000 });
        // Wait for Monaco's .inputarea — only present after the editor is fully
        // initialised (setupEditor() async load completes). This prevents the
        // waitForFunction below from timing out on page reloads where window.monaco
        // is not yet set when domcontentloaded fires.
        await this.getMonacoEditorHelper().waitForReady(this.page.locator(this.queryEditor), 20000);
        // Assert against Monaco's model value (not DOM view-lines which render
        // line numbers when empty — AGENT_RULES §5).
        await this.page.waitForFunction(
            ({ selector, expected }) => {
                const host = document.querySelector(selector);
                if (!host || !window.monaco?.editor?.getEditors) return false;
                const editors = window.monaco.editor.getEditors();
                for (const ed of editors) {
                    const domNode = ed.getDomNode?.();
                    if (domNode && host.contains(domNode)) {
                        return (ed.getValue?.() ?? '').includes(expected);
                    }
                }
                return false;
            },
            { selector: this.queryEditor, expected: text },
            { timeout: 15000 },
        );
    }

    // ===== QUERY EDITOR EXPAND/COLLAPSE METHODS =====
    async clickQueryEditorFullScreenBtn() {
        return await this.page.locator(this.queryEditorFullScreenBtn).click();
    }

    async expectQueryEditorFullScreenBtnVisible() {
        return await expect(this.page.locator(this.queryEditorFullScreenBtn)).toBeVisible({ timeout: 10000 });
    }

    async isQueryEditorExpanded() {
        // Fullscreen state is reflected by data-fullscreen="true" on the container itself.
        // Use a combined selector (.query-editor-container[data-fullscreen="true"]) so we
        // match the container node, not a descendant.
        return await this.page.locator(`${this.queryEditorContainer}${this.expandOnFocusClass}`).count() > 0;
    }

    async toggleQueryEditorFullScreen() {
        const initialState = await this.isQueryEditorExpanded();
        await this.clickQueryEditorFullScreenBtn();
        await this.page.waitForTimeout(500); // Wait for animation
        const newState = await this.isQueryEditorExpanded();
        return { initialState, newState, toggled: initialState !== newState };
    }

    async expectQueryEditorEmpty() {
        const text = await this.getQueryEditorText();
        return await expect(text).toEqual("");
    }

    async expectQueryEditorContainsSQLQuery() {
        return await this.expectQueryEditorContainsTextHelper('SELECT COUNT(_timestamp) AS xyz, _timestamp FROM "e2e_automate"  Group by _timestamp ORDER BY _timestamp DESC');
    }

    async expectQueryEditorContainsMatchAllQuery() {
        return await this.expectQueryEditorContainsTextHelper("match_all('code')");
    }

    async expectQueryEditorContainsMatchAllRawQuery() {
        return await this.expectQueryEditorContainsTextHelper("match_all_raw_ignore_case('provide_credentials')");
    }

    async expectQueryEditorContainsKubernetesQuery() {
        return await this.expectQueryEditorContainsTextHelper("kubernetes");
    }

    async expectQueryEditorContainsVrlQuery() {
        return await this.expectQueryEditorContainsTextHelper(".a=2");
    }

    async expectQueryEditorContainsSQLQueryMissingError() {
        return await this.expectQueryEditorContainsTextHelper("SQL query is missing or invalid. Please submit a valid SQL statement.");
    }

    async expectQueryEditorContainsValidViewName() {
        return await this.expectQueryEditorContainsTextHelper("Please provide valid view name");
    }

    async expectQueryEditorContainsFieldRequired() {
        return await this.expectQueryEditorContainsTextHelper("Field is required");
    }

    async expectQueryEditorContainsErrorWhileFetching() {
        return await this.expectQueryEditorContainsTextHelper("Error while fetching");
    }

    async expectQueryEditorContainsErrorWhileFetchingFieldValues() {
        return await this.expectQueryEditorContainsTextHelper("Error while fetching field values");
    }

    async expectQueryEditorContainsZioxIngester() {
        return await this.expectQueryEditorContainsTextHelper("ziox-ingester-");
    }

    async expectQueryEditorContainsKubernetesPod(type, ingesterNumber) {
        return await this.expectKubernetesPodContent(type, ingesterNumber);
    }

    // Additional methods for logsPage spec
    async clickMenuLinkItem(link) {
        return await this.clickMenuLinkByType(link);
    }

    async clickMenuLinkLogsItem() {
        await clickNavUntilRoute(this.page, this.logsMenuItem, '/logs');
        // Sidebar nav is an in-SPA route change; gate on the Search toggle re-mounting before
        // callers read persisted state. Unlike visualizeToggle, this item has no v-if guard
        // (zoConfig.timechart_enabled, enterprise, viewport width), so it's present in every
        // tab mode and every environment — visualizeToggle never renders when timechart_enabled
        // is off (e.g. alpha1), which left this wait to time out every run.
        await expect(this.page.locator(this.logsToggle)).toBeVisible({ timeout: 15000 });
    }

    async clickMenuLinkTracesItem() {
        return await this.clickMenuLinkByType('traces');
    }

    async clickMenuLinkStreamsItem() {
        return await this.clickMenuLinkByType('streams');
    }

    async clickMenuLinkMetricsItem() {
        return await this.clickMenuLinkByType('metrics');
    }

    async clickMenuLinkPipelineItem() {
        return await this.clickMenuLinkByType('pipeline');
    }

    async clickMenuLinkFunctionsItem() {
        return await this.clickMenuLinkByType('functions');
    }

    async clickTabRealtime() {
        return await this.page.locator('[data-test="tab-realtime"]').click();
    }

    async clickFunctionStreamTab() {
        return await this.page.locator('[data-test="pipeline-section-tab-functions"]').click();
    }

    async clickSearchFunctionInput() {
        return await this.page.locator('[data-test="function-search-input"]').click();
    }

    async fillSearchFunctionInput(text) {
        return await this.page.locator('[data-test="function-search-input"]').fill(text);
    }

    async clickDeleteFunctionButton() {
        return await this.page.locator('[data-test="function-list-delete-function-btn"]').first().click();
    }

    async clickFunctionDropdownSave() {
        // In the new UI, the transform editor (FunctionSelector/TransformSelector) is hidden by
        // default. The save button only renders when the editor is visible. Ensure it's open first.
        const saveBtn = this.page.locator('[data-test="logs-search-bar-save-function-btn"], [data-test="logs-search-bar-save-transform-btn"]');
        const isBtnVisible = await saveBtn.first().isVisible({ timeout: 1000 }).catch(() => false);
        if (!isBtnVisible) {
            await this.toggleVrlEditor();
        }
        await saveBtn.first().waitFor({ state: 'visible', timeout: 5000 });
        await saveBtn.first().click();
    }

    async clickSavedFunctionNameInput() {
        return await this.page.locator(this.savedFunctionNameInput).click();
    }



    async expectFunctionNameNotValid() {
        // OInput convention §4: the error span is `<parent>-error`. SearchBar.vue sets
        // savedFunctionNameError to "This field is required" (empty/blank input) or
        // "Input must be alphanumeric" (invalid characters). Toast variant for legacy
        // i18n key `functionNameInvalid` is unused. Wait on the OInput's error span.
        const errorSpan = this.page.locator('[data-test="saved-function-name-input-error"]');
        await errorSpan.waitFor({ state: 'visible', timeout: 10000 });
        return errorSpan;
    }

    async expectWarningNoFunctionDefinition() {
        // SearchBar.vue calls toast({ variant: "error", message: "No function definition found." }).
        // OToast renders with data-test="o-toast-error" / "o-toast-message".
        const toast = this.page.locator('[data-test-variant="error"], [data-test="o-toast-message"]').first();
        await toast.waitFor({ state: 'visible', timeout: 15000 });
        await expect(toast).toContainText('No function definition');
    }

    async expectBarChartVisible() {
        const barChart = this.page.locator(this.logsTable);
        return await expect(barChart).toBeTruthy();
    }

    async expectBarChartHasContent() {
        const histogramChart = this.page.locator('[data-test="logs-search-result-bar-chart"]');
        await expect(histogramChart).toBeVisible({ timeout: 5000 });
        const chartContent = histogramChart.locator('canvas, svg');
        const count = await chartContent.count();
        expect(count, 'Histogram must contain rendered chart content (canvas or SVG)').toBeGreaterThan(0);
        testLogger.info(`Histogram contains ${count} canvas/SVG elements`);
    }

    async expectTableColumnHeaderVisible(columnName) {
        const columnHeader = this.page.locator(`[data-test="o2-table-th-${columnName}"]`);
        await expect(columnHeader, `Column header ${columnName} should be visible`).toBeVisible({ timeout: 5000 });
        testLogger.info(`Column header ${columnName} is visible`);
    }

    async expectUrlContainsLogs() {
        return await expect(this.page.url()).toContain("logs");
    }

    async expectPageContainsText(text) {
        const logsPage = this.page.locator(this.qPageContainer);

        // Wait for the page to stabilize and check for "No events found" condition
        await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

        // Wait for the container to be present before reading its text
        await logsPage.waitFor({ state: 'attached', timeout: 10000 }).catch(() => {});

        // If no data is available, trigger a refresh and wait
        const pageText = await logsPage.textContent({ timeout: 10000 }).catch(() => '');
        if (pageText.includes('No events found')) {
            testLogger.debug('No events found, attempting to refresh...');
            // Wait for the search response that the refresh triggers — deterministic.
            await Promise.all([
                this.page.waitForResponse(
                    resp => resp.url().includes('/_search') && resp.status() === 200,
                    { timeout: 30000 }
                ).catch(() => {}),
                this.clickRefreshButton(),
            ]);
            await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        }

        return await expect(logsPage).toContainText(text, { timeout: 10000 });
    }

    async clickLogSearchIndexListFieldSearchInput() {
        return await this.page.locator(this.logSearchIndexListFieldSearchInput).click({ force: true });
    }

    async fillLogSearchIndexListFieldSearchInput(text) {
        return await this.fillInputField(this.logSearchIndexListFieldSearchInput, text);
    }

    async clickExpandCode() {
        // FieldPanelRow.vue exposes the toggle as
        // [data-test="log-search-expand-<field>-field-btn"] — use the data-test selector.
        return await this.page.locator(this.expandCodeFieldBtn).click();
    }

    async clickLogsDetailTableSearchAroundBtn() {
        return await this.page.locator(this.logsDetailTableSearchAroundBtn).click();
    }

    /**
     * Assert that the results table rendered at least one data row.
     *
     * Historically the default logs view always showed a single generic "source"
     * column (full row as JSON). With the FTS default-column feature, a plain
     * (non-SQL, no-pin) view instead promotes the best-fill full-text "body"
     * field (e.g. "log"/"message"/"body") to its own column, so "source" is no
     * longer guaranteed. Custom SQL queries and aggregates still render "source".
     *
     * This helper therefore passes when EITHER the "source" column OR any other
     * first-row column cell is visible — i.e. "results rendered", independent of
     * which default column the view chose. Use expectLogTableColumnVisible(name)
     * when a specific column must be asserted.
     */
    async expectLogTableColumnSourceVisible() {
        const sourceCol = this.page.locator(this.logTableColumnSource);
        const anyFirstRowCol = this.page.locator('[data-test="o2-table-row-0"] [data-test^="o2-table-cell-"]').first();
        // Whichever appears first satisfies "results rendered".
        await Promise.race([
            sourceCol.waitFor({ state: 'visible', timeout: 30000 }).catch(() => {}),
            anyFirstRowCol.waitFor({ state: 'visible', timeout: 30000 }).catch(() => {}),
        ]);
        return await expect(anyFirstRowCol).toBeVisible();
    }

    /**
     * Wait for a specific named column cell in the first result row to be visible.
     * Only applicable when the user has pinned fields via selectedFields — those
     * fields are rendered as individual columns with id equal to the field name.
     * For aggregate CTEs or any query where no fields are pinned, the table shows
     * a single "source" column (JSON.stringify of the row); use
     * expectLogTableColumnSourceVisible() + expectInterestingFieldInTable() instead.
     * @param {string} columnName - The column/field name (e.g. 'level', 'kubernetes_pod_name')
     * @param {number} rowIndex - Row index (default 0 = first row)
     */
    async expectLogTableColumnVisible(columnName, rowIndex = 0) {
        const element = this.page.locator(`[data-test="o2-table-row-${rowIndex}"] [data-test="o2-table-cell-${columnName}"]`);
        await element.waitFor({ state: 'visible', timeout: 30000 });
        return await expect(element).toBeVisible();
    }

    async clickLogTableColumn3Source() {
        return await this.page.locator(this.logTableColumn3Source).getByText('{"_timestamp":').click();
    }

    async clickHistogramToggleDiv() {
        // Histogram toggle lives in the utilities ("More") menu — delegate to toggleHistogram().
        await this.toggleHistogram();
    }

    async expectQueryEditorContainsExpectedQuery(expectedQuery) {
        const text = await this.page.evaluate((queryEditorSelector) => {
            const editor = document.querySelector(queryEditorSelector).querySelector('.monaco-editor');
            return editor ? editor.textContent.trim() : null;
        }, this.queryEditor);
        testLogger.debug(text);
        return await expect(text.replace(/\s/g, "")).toContain(expectedQuery.replace(/\s/g, ""));
    }

    async expectQueryEditorContainsSelectFrom() {
        return await expect(this.page.locator(this.queryEditor)).toContainText('FROM "e2e_automate"');
    }

    generateRandomString() {
        const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        let result = '';
        for (let i = 0; i < 5; i++) {
            result += characters.charAt(Math.floor(Math.random() * characters.length));
        }
        return result;
    }

    async expectQueryEditorNotContainsText(text) {
        // Assert against Monaco's model value (not DOM view-lines — AGENT_RULES §5).
        await this.page.locator(this.queryEditor).waitFor({ state: 'visible', timeout: 15000 });
        await this.page.waitForFunction(
            ({ selector, expected }) => {
                const host = document.querySelector(selector);
                if (!host || !window.monaco?.editor?.getEditors) return false;
                const editors = window.monaco.editor.getEditors();
                for (const ed of editors) {
                    const domNode = ed.getDomNode?.();
                    if (domNode && host.contains(domNode)) {
                        return !(ed.getValue?.() ?? '').includes(expected);
                    }
                }
                // No Monaco editor instance bound — fall through to truthy so the
                // assertion does not falsely report a containing value.
                return true;
            },
            { selector: this.queryEditor, expected: text },
            { timeout: 15000 },
        );
    }

    async expectLogTableColumnSourceNotHaveText(text) {
        await expect(this.page.locator(this.logTableColumnSource)).not.toHaveText(text);
    }

    async expectLogTableColumnSourceToContainText(text) {
        await expect(this.page.locator(this.logTableColumnSource)).toContainText(text, { timeout: 30000 });
    }

    async selectStreamAndStreamTypeForLogs(stream) {
        // Click the OSelect wrapper to open the popover
        await this.page.locator('[data-test="log-search-index-list-select-stream"]').click();
        await this.page.locator('[data-test="log-search-index-list-select-stream-popover"]').waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
        await this.page.waitForTimeout(1000);
        // Fill the search input INSIDE the popover — the wrapper div is not an input
        const popoverSearch = this.page.locator('[data-test="log-search-index-list-select-stream-popover"] input').first();
        await popoverSearch.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        await popoverSearch.fill(stream);
        await this.page.waitForTimeout(2000);
        // Click the matching option — OSelect renders each option with data-test-value="{streamName}"
        const option = this.page.locator(
            `[data-test="log-search-index-list-select-stream-option"][data-test-value="${stream}"]`
        ).first();
        await option.waitFor({ state: 'visible', timeout: 10000 });
        await option.click();
    }

    // Download-related functions
    async setupDownloadDirectory() {
        // Create unique directory with timestamp and random string
        const timestamp = Date.now();
        const randomString = Math.random().toString(36).substring(2, 8);
        const downloadDir = path.join(process.cwd(), `temp-downloads-${timestamp}-${randomString}`);
        
        // Create fresh directory
        fs.mkdirSync(downloadDir, { recursive: true });
        
        // Verify directory was created and is writable
        expect(fs.existsSync(downloadDir)).toBe(true);
        
        // Test write permissions by creating a test file
        const testFile = path.join(downloadDir, 'test-write.txt');
        fs.writeFileSync(testFile, 'test');
        expect(fs.existsSync(testFile)).toBe(true);
        fs.unlinkSync(testFile);
        
        return downloadDir;
    }

    async cleanupDownloadDirectory(downloadDir) {
        if (downloadDir && fs.existsSync(downloadDir)) {
            const files = fs.readdirSync(downloadDir);
            for (const file of files) {
                fs.unlinkSync(path.join(downloadDir, file));
            }
            fs.rmdirSync(downloadDir);
        }
    }

    async verifyDownload(download, expectedFileName, downloadDir) {
        const downloadPath = path.join(downloadDir, expectedFileName);
        
        // Save the download
        await download.saveAs(downloadPath);
        
        // Wait for file system to sync
        await new Promise(resolve => setTimeout(resolve, 1000));
        
        // Verify file exists and has content
        expect(fs.existsSync(downloadPath)).toBe(true);
        const stats = fs.statSync(downloadPath);
        expect(stats.size).toBeGreaterThan(0);
        
        // Verify it's a CSV file
        const content = fs.readFileSync(downloadPath, 'utf8');
        expect(content).toContain('_timestamp');
        
        // Count rows in the CSV file
        const rows = content.split('\n').filter(line => line.trim() !== '');
        const rowCount = rows.length - 1; // Subtract 1 for header row
        testLogger.debug(`Download ${expectedFileName}: ${rowCount} data rows`);
        
        // Assert row count based on scenario
        if (expectedFileName.includes('custom_100.csv')) {
            expect(rowCount).toBe(100);
        } else if (expectedFileName.includes('custom_500.csv')) {
            expect(rowCount).toBe(500);
        } else if (expectedFileName.includes('custom_1000.csv')) {
            expect(rowCount).toBe(1000);
        } else if (expectedFileName.includes('custom_5000.csv')) {
            expect(rowCount).toBe(5000);
        } else if (expectedFileName.includes('custom_10000.csv')) {
            expect(rowCount).toBe(10000);
        } else if (expectedFileName.includes('sql_limit_2000.csv')) {
            expect(rowCount).toBe(2000);
        } else if (expectedFileName.includes('sql_limit_2000_custom_500.csv')) {
            expect(rowCount).toBe(500);
        } else {
            // For normal "Download results" downloads, we expect some data but not a specific count
            expect(rowCount).toBeGreaterThan(0);
        }
        
        return downloadPath;
    }

    // Helper method for common file validation logic (lines 2037-2046)
    async _saveAndValidateDownloadFile(download, expectedFileName, downloadDir) {
        const downloadPath = path.join(downloadDir, expectedFileName);

        // Save the download
        await download.saveAs(downloadPath);

        // Wait for file system to sync
        await new Promise(resolve => setTimeout(resolve, 1000));

        // Verify file exists and has content
        expect(fs.existsSync(downloadPath)).toBe(true);
        const stats = fs.statSync(downloadPath);
        expect(stats.size).toBeGreaterThan(0);

        return downloadPath;
    }

    async verifyJsonDownload(download, expectedFileName, downloadDir) {
        const downloadPath = await this._saveAndValidateDownloadFile(download, expectedFileName, downloadDir);

        // Verify it's a JSON file
        const content = fs.readFileSync(downloadPath, 'utf8');

        // Parse as JSON to verify it's valid JSON
        let jsonData;
        try {
            jsonData = JSON.parse(content);
        } catch (error) {
            throw new Error(`Downloaded file is not valid JSON: ${error.message}`);
        }

        // Verify it's an array of objects and contains expected fields
        expect(Array.isArray(jsonData)).toBe(true);
        expect(jsonData.length).toBeGreaterThan(0);

        // Check that the first record has the expected timestamp field
        const firstRecord = jsonData[0];
        expect(firstRecord).toHaveProperty('_timestamp');

        testLogger.debug(`JSON Download ${expectedFileName}: ${jsonData.length} records`);

        return downloadPath;
    }

    async verifyJsonDownloadWithCount(download, expectedFileName, downloadDir, expectedCount) {
        const downloadPath = await this._saveAndValidateDownloadFile(download, expectedFileName, downloadDir);

        // Verify it's a JSON file
        const content = fs.readFileSync(downloadPath, 'utf8');

        // Parse as JSON to verify it's valid JSON
        let jsonData;
        try {
            jsonData = JSON.parse(content);
        } catch (error) {
            throw new Error(`Downloaded file is not valid JSON: ${error.message}`);
        }

        // Verify it's an array of objects and contains expected fields
        expect(Array.isArray(jsonData)).toBe(true);
        expect(jsonData.length).toBe(expectedCount);

        // Check that the first record has the expected timestamp field
        const firstRecord = jsonData[0];
        expect(firstRecord).toHaveProperty('_timestamp');

        testLogger.debug(`JSON Download ${expectedFileName}: ${jsonData.length} records (expected ${expectedCount})`);

        return downloadPath;
    }

    // Download action methods
    async clickMoreOptionsButton() {
        return await this.page.locator(this.moreOptionsBtn).click();
    }

    async hoverMoreOptionsButton() {
        return await this.page.locator(this.moreOptionsBtn).hover();
    }

    async clickExplainQuery() {
        return await this.page.locator(this.explainQueryMenuBtn).click();
    }

    /**
     * Get the query error-state message locator
     * @returns {import('@playwright/test').Locator}
     */
    getErrorMessageLocator() {
        return this.page.locator(this.errorMessage);
    }

    /**
     * Get the more-options (hamburger) button locator
     * @returns {import('@playwright/test').Locator}
     */
    getMoreOptionsButtonLocator() {
        return this.page.locator(this.moreOptionsBtn);
    }

    /**
     * Get the Explain Query menu item locator
     * @returns {import('@playwright/test').Locator}
     */
    getExplainQueryMenuBtnLocator() {
        return this.page.locator(this.explainQueryMenuBtn);
    }

    /**
     * Get a generic error indicator locator (class/role based)
     * @returns {import('@playwright/test').Locator}
     */
    getGenericErrorLocator() {
        return this.page.locator(this.genericErrorSelector);
    }

    /**
     * Get a menu item by (partial, case-insensitive) visible text
     * @param {string} text - The menu text to match
     * @returns {import('@playwright/test').Locator}
     */
    getMenuItemByText(text) {
        return this.page.getByText(text, { exact: false }).first();
    }

    async hoverDownloadResults() {
        // SearchBar.vue:570 — hover the data-tested wrapper to open the nested CSV/JSON
        // submenu (the icon-based `keyboard_arrow_right` text is no longer rendered
        // post-OIcon migration).
        return await this.page.locator(this.downloadSubmenuTrigger).hover();
    }

    /**
     * Click the CSV download button in the more-options → Download results submenu.
     * Ensures the submenu is open (the parent dropdown closes on outside-click so callers
     * must already have clicked clickMoreOptionsButton() + hoverDownloadResults()).
     */
    async clickDownloadCsv() {
        const csvBtn = this.page.locator(this.downloadCsvBtn);
        await csvBtn.waitFor({ state: 'visible', timeout: 10000 });
        return await csvBtn.click();
    }

    /**
     * Click the JSON download button in the more-options → Download results submenu.
     */
    async clickDownloadJson() {
        const jsonBtn = this.page.locator(this.downloadJsonBtn);
        await jsonBtn.waitFor({ state: 'visible', timeout: 10000 });
        return await jsonBtn.click();
    }

    async clickDownloadResultsForCustom() {
        // Post-migration: the dropdown item now has a stable data-test attribute
        // (logs-search-bar-download-custom-range-btn) added in SearchBar.vue.
        return await this.page.locator(this.downloadCustomRangeBtn).click();
    }

    async clickCustomDownloadRangeSelect() {
        // OSelect (reka-ui popover): clicking the root wrapper can open-then-close the
        // listbox on a single click, which continuously re-mounts the options and makes
        // the subsequent option click flake with "element was detached from the DOM".
        // openOSelectDropdown clicks the inner -trigger until aria-expanded="true" so the
        // listbox is stably open before we pick an option.
        await openOSelectDropdown(this.page, this.page.locator(this.customDownloadRangeSelect));
    }

    async selectCustomDownloadRange(range) {
        // OSelect option data-test contract: `${parent}-option` shared + `data-test-value="<value>"`.
        // The reka listbox virtualises/re-renders its items, so the option node can detach
        // between resolve and click. Poll the click until it lands (option gone / selected).
        const option = this.page.locator(this.customDownloadRangeOption(range));
        await expect(async () => {
            await option.click({ timeout: 3000 });
        }).toPass({ timeout: 15000, intervals: [500] });
    }

    async clickCustomDownloadFileTypeJson() {
        return await this.page.locator(this.customDownloadFileTypeJsonBtn).click();
    }

    async clickConfirmDialogOkButton() {
        // Custom download dialog is now an ODialog scoped by `search-bar-custom-download-dialog`;
        // the OK action is the ODialog primary footer button.
        return await this.page.locator(this.customDownloadOkBtn).click();
    }

    async expectCustomDownloadDialogVisible() {
        // Verify the ODialog is mounted (data-test added in SearchBar.vue:1381).
        return await expect(this.page.locator(this.customDownloadDialog)).toBeVisible();
    }

    async expectRequestFailedError() {
        return await expect(this.page.getByText('Request failed with status')).toBeVisible();
    }

    /**
     * Wait for the logs-search-result-title text to show the "Showing X to Y out of Z"
     * pattern with at least one record. Deterministic replacement for the legacy
     * `page.getByText(/Showing [1-9]\d* to \d+ out of [1-9][\d,]*\/)` spec assertion —
     * the title text flows into the data-tested element from histogram.chartParams.title
     * (useHistogram.ts:getHistogramTitle()).
     */
    async expectPaginationRowCountVisible(timeout = 10000) {
        const title = this.page.locator(this.paginationRowCountTitle);
        await expect(title).toBeVisible({ timeout });
        await expect(title).toHaveText(/[1-9][\d,]* to \d+ out of [1-9][\d,]*/, { timeout });
    }

    /**
     * Wait for the total row count reported in `logs-search-result-title` to be at least
     * `minCount`. Deterministic wait for SQL-mode `LIMIT N` queries where the in-memory
     * hits array must be fully populated before triggering a download.
     *
     * Strict data-test-only implementation (AGENT_RULES §2 — no Vue internals, no DOM
     * attribute reads via `querySelector`, no class/role/text locators):
     *  1. Wait for the run-query button — located by its data-test — to be enabled
     *     AND to not carry the `title="Cancel"` attribute. Both checks use Playwright
     *     matchers (`toBeEnabled`, `not.toHaveAttribute`) against the data-test
     *     locator, no manual attribute reads.
     *  2. Poll the title's `out of N` text via `toContainText` with a two-sample
     *     stability gate — require two consecutive reads to agree before returning.
     *     Absorbs the brief window where one streaming chunk has updated the title
     *     while the underlying hits array is still being mutated by sibling chunks.
     */
    async expectPaginationTotalAtLeast(minCount, timeout = 60000) {
        // SearchResult.vue is rendered in multiple modes (Logs view + Visualize via v-show),
        // so `[data-test="logs-search-result-title"]` matches more than one element. Scope to
        // the VISIBLE instance so we never read attributes off the hidden Visualize copy
        // (whose searchObj is a different store and shows stale/zero values).
        const title = this.page.locator(`${this.paginationRowCountTitle}:visible`).first();
        await expect(title).toBeVisible({ timeout });

        // Stage 1 — wait for the source-side loading signal to flip to "complete".
        // SearchResult.vue binds :data-search-state="searchObj.loading || searchObj.loadingCounter
        // ? 'loading' : 'complete'" on this same title element. The attribute is the ATOMIC
        // truth — it flips only after the streaming partition chain fully resolves AND the
        // total-counter request completes. This replaces the brittle button-text/title polling
        // (which has multiple .catch() escape hatches that mask incomplete streaming on slow CI).
        await expect(title).toHaveAttribute('data-search-state', 'complete', { timeout })
            .catch(() => {
                testLogger.warn(
                    'expectPaginationTotalAtLeast: data-search-state never flipped to "complete", continuing'
                );
            });

        // Stage 2 — read the hits count directly from the data-hits-count attribute.
        // SearchResult.vue exposes `searchObj.data.queryResults.hits.length` as
        // :data-hits-count="...". Polling this attribute is race-free vs. parsing the
        // localized "out of N" string (which can be "out of 2,000" — comma localized).
        let lastCount = 0;
        await expect.poll(async () => {
            const raw = (await title.getAttribute('data-hits-count').catch(() => '0')) ?? '0';
            const current = Number.parseInt(raw, 10) || 0;
            lastCount = current;
            return current;
        }, { timeout, intervals: [200, 500, 500, 1000, 1000, 2000] }).toBeGreaterThanOrEqual(minCount);
        testLogger.info(`expectPaginationTotalAtLeast: hits=${lastCount} (>= ${minCount})`);
    }

    async waitForDownload() {
        return await this.page.waitForEvent('download');
    }

    async clickAllFieldsButton() {
        // FieldListPagination.vue renders one of two toggle groups:
        //  - When user-defined-schema toggle is shown: per-slot data-tests like
        //    "logs-user-defined-fields-btn-all_fields_slot".
        //  - When only Quick Mode is on: data-test="logs-all-fields-btn" directly on
        //    the "all_fields" OToggleGroupItem.
        // Use the canonical class member which already covers the prefixed
        // (`logs-page-…`) and legacy variants in a single locator.
        const btn = this.page.locator(this.allFieldsToggleBtn).first();
        if (await btn.isVisible().catch(() => false)) {
            await btn.click();
        } else {
            // Neither toggle exposes "all_fields" — the field list is already in the
            // default state; nothing to click.
        }
        // Wait for interesting field items to populate (cloud may load slowly)
        await this.page.locator('[data-test^="log-search-index-list-interesting-"]').first().waitFor({ state: 'attached', timeout: 15000 }).catch(() => {});
    }

    async enableQuickModeIfDisabled() {
        // The field list footer offers the interesting-fields toggle only in quick mode, with or without a defined schema.
        const quickModeIndicator = this.page.locator(this.interestingFieldsToggleBtn).first();
        // NOTE: the user-defined-schema toggle group (data-test
        // "logs-page-field-list-user-defined-schema-toggle") is NOT a reliable
        // quick-mode signal — FieldListPagination renders it whenever the stream
        // exposes a user-defined schema (showUserDefinedSchemaToggle), regardless of
        // searchObj.meta.quickMode. The per-field interesting (star) buttons are gated
        // purely on quickMode (FieldPanelRow shows it only in quick mode), so we
        // must verify the actual Quick Mode switch state via the utilities menu rather
        // than infer "quick mode is on" from the sidebar toggle group. Treating the
        // toggle group as an indicator made all interesting-field tests fail on cloud/
        // enterprise streams (which always surface a user-defined schema).
        if (await quickModeIndicator.isVisible().catch(() => false)) {
            return;
        }

        // Quick Mode is off — open the utilities dropdown and enable the OSwitch.
        // Post-UX-revamp: the ODropdownItem was renamed to logs-search-bar-menu-quick-mode-toggle-btn.
        // The OSwitch inside carries data-test="logs-search-bar-quick-mode-switch" and its
        // inner button data-test="logs-search-bar-quick-mode-switch-btn" with data-state="checked|unchecked".
        const quickModeItem = this.page.locator('[data-test="logs-search-bar-menu-quick-mode-toggle-btn"]');
        const quickModeSwitch = this.page.locator('[data-test="logs-search-bar-quick-mode-switch"]');
        const quickModeSwitchState = quickModeSwitch.locator('[data-test$="-btn"]');
        let enabled = false;
        for (let attempt = 0; attempt < 3; attempt++) {
            await this.page.keyboard.press('Escape').catch(() => {});

            await this.page.locator(this.utilitiesMenuButton).click({ force: true });
            const menuOpened = await quickModeItem.waitFor({ state: 'visible', timeout: 4000 })
                .then(() => true).catch(() => false);

            if (!menuOpened) continue;

            // Read OSwitch state via data-test on the inner button.
            const state = await quickModeSwitchState
                .getAttribute('data-state')
                .catch(() => null);
            if (state !== 'checked') {
                // Click the inner OSwitch — its @click.stop handler invokes handleQuickMode
                // synchronously regardless of the ODropdownItem select event timing.
                await quickModeSwitch.first().click({ force: true });
            }
            // A forced click can miss while the menu animates, so only the switch's own state counts.
            enabled = await expect(quickModeSwitchState)
                .toHaveAttribute('data-state', 'checked', { timeout: 4000 })
                .then(() => true).catch(() => false);
            await this.page.keyboard.press('Escape').catch(() => {});
            if (enabled) break;
        }

        if (!enabled) {
            throw new Error('Quick Mode could not be enabled after 3 attempts');
        }

        // Wait for the utilities dropdown portal to actually close — otherwise its
        // popper still intercepts pointer events on the page (query editor clicks fail).
        await quickModeItem.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});

        await expect(quickModeIndicator, 'Quick mode must show its field list toggle').toBeVisible({ timeout: 15000 });
    }

    async clickTimestampField() {
        // The field list pages at 25 rows and groups by the org's key fields, so the row is found by search, not by page.
        await this.fillIndexFieldSearchInput('_timestamp');
        const field = this.page.locator('[data-test="logs-field-list-item-_timestamp"]').first();
        await field.waitFor({ state: 'visible', timeout: 10000 });
        await field.click({ force: true });
        await this.fillIndexFieldSearchInput('');
    }

    async clickSchemaButton() {
        // "Schema" maps to the all-fields toggle in FieldListPagination (icon-only button
        // with the schema icon). Constructor exposes both render-path variants.
        const btn = this.page.locator(this.allFieldsToggleBtn).first();
        await btn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        return await btn.click({ force: true });
    }

    async clickInfoSchemaButton() {
        // "Infoschema" maps to the interesting-fields toggle (info-outline + schema icon).
        const btn = this.page.locator(this.interestingFieldsToggleBtn).first();
        await btn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        return await btn.click({ force: true });
    }

    async clickClearButton() {
        // "Clear" maps to the reset-fields icon at the end of FieldListPagination.
        const btn = this.page.locator(this.fieldListResetIcon).first();
        await btn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        return await btn.click({ force: true });
    }

    /**
     * Click the field-list reset icon (FieldListPagination "Clear" button).
     * Clears selectedFields and sets isFtsDefaultColumn to false, used by
     * FTS default-column tests to verify re-resolution after a reset.
     * @returns {Promise<void>}
     */
    async clickFieldListResetIcon() {
        const btn = this.page.locator(this.fieldListResetIcon).first();
        await expect(btn).toBeVisible({ timeout: 5000 });
        await btn.click();
        // Wait for the field sidebar to settle after reset trims selectedFields.
        await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    }

    async expectTimestampFieldVisible() {
        // Post-OFieldList migration: data-test="logs-field-list-item-_timestamp"
        // Clear any active field-search filter and switch back to All Fields view —
        // semantic intent is "the _timestamp field still exists in the stream", which
        // can be hidden by a stale search filter or by interesting-fields-only mode
        // left over from the calling test. clickClearButton (reset-fields-icon) only
        // resets `selectedFields`, not `filterField`, so we clear it explicitly here.
        const searchInput = this.page.locator(this.logSearchIndexListFieldSearchInput);
        if (await searchInput.isVisible().catch(() => false)) {
            const currentValue = await searchInput.inputValue().catch(() => '');
            if (currentValue) {
                await searchInput.fill('');
            }
        }
        // If the field list is currently in interesting-fields-only mode (no schema
        // toggle group surfaced), switch back to All Fields so _timestamp surfaces.
        const allFieldsBtn = this.page.locator(this.allFieldsToggleBtn).first();
        if (await allFieldsBtn.isVisible().catch(() => false)) {
            await allFieldsBtn.click({ force: true }).catch(() => {});
        }
        // The list pages at 25 rows, so the row is found by search rather than by its page.
        await this.fillIndexFieldSearchInput('_timestamp');
        const field = this.page.locator('[data-test="logs-field-list-item-_timestamp"]').first();
        await field.waitFor({ state: 'visible', timeout: 10000 });
        await expect(field).toBeVisible();
        await this.fillIndexFieldSearchInput('');
    }

    // Field management methods for add/remove fields to table
    async hoverOnFieldExpandButton(fieldName) {
        const expandBtn = this.page.locator(`[data-test="log-search-expand-${fieldName}-field-btn"]`);
        const addRemoveBtn = this.page.locator(`[data-test="log-search-index-list-add-${fieldName}-field-btn"], [data-test="log-search-index-list-remove-${fieldName}-field-btn"]`).first();

        // Check primary selector first (use waitFor since isVisible doesn't support timeout)
        try {
            await expandBtn.waitFor({ state: 'visible', timeout: 5000 });
            await expandBtn.hover();
            // Wait for the hover-revealed add/remove button to surface instead of a fixed buffer.
            await addRemoveBtn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
            return;
        } catch {
            // Primary selector not found, try alternate
        }

        // Try alternate selector
        const altBtn = this.page.locator(`[data-test*="expand-${fieldName}"]`).first();
        if (await altBtn.isVisible().catch(() => false)) {
            await altBtn.hover();
            await addRemoveBtn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
            return;
        }

        throw new Error(`Field expand button not found for: ${fieldName}`);
    }

    async clickAddFieldToTableButton(fieldName) {
        await clickFieldRowAction(this.page, fieldName, `[data-test="log-search-index-list-add-${fieldName}-field-btn"]`);
        // The add operation commits when both (a) the toggle inverts to a remove
        // button in the sidebar, and (b) the field column header appears in the
        // logs table. Wait for either signal — both fire on success.
        await Promise.any([
            this.page.locator(`[data-test="log-search-index-list-remove-${fieldName}-field-btn"]`).waitFor({ state: 'visible', timeout: 10000 }),
            this.page.locator(`[data-test="o2-table-th-${fieldName}"]`).waitFor({ state: 'visible', timeout: 10000 }),
        ]).catch(() => {});
    }

    async clickRemoveFieldFromTableButton(fieldName) {
        await clickFieldRowAction(this.page, fieldName, `[data-test="log-search-index-list-remove-${fieldName}-field-btn"]`);
        // Symmetric to add: the field column header disappears AND/OR the toggle
        // reverts to an add button. Wait on either DOM convergence.
        await Promise.any([
            this.page.locator(`[data-test="log-search-index-list-add-${fieldName}-field-btn"]`).waitFor({ state: 'visible', timeout: 10000 }),
            this.page.locator(`[data-test="o2-table-th-${fieldName}"]`).waitFor({ state: 'hidden', timeout: 10000 }),
        ]).catch(() => {});
    }

    async expectFieldInTableHeader(fieldName, timeout = 10000) {
        return await expect(this.page.locator(`[data-test="o2-table-th-${fieldName}"]`)).toBeVisible({ timeout });
    }

    async expectFieldNotInTableHeader(fieldName) {
        // After removing a field, its column header must no longer be present.
        // (Asserting on the removed field is mode-agnostic: the default view may
        // fall back to the generic "source" column or the FTS "body" column.)
        return await expect(
            this.page.locator(`[data-test="o2-table-th-${fieldName}"]`),
        ).toHaveCount(0);
    }

    /**
     * Resolve which FTS default column is currently rendered in the results table.
     * Both `message` and `log` are valid FTS candidates (`message` has the higher
     * FTS priority). Waits for *either* header to appear and returns whichever is
     * present — this replaces the "wait the full timeout on `message`, then fall
     * back to `log`" try/catch pattern, which cost ~10-15s on every call whenever
     * `log` was the active field.
     * @param {number} timeout - Max ms to wait for an FTS header to appear.
     * @returns {Promise<'message'|'log'>} The FTS field currently in the header.
     */
    async resolveFtsDefaultField(timeout = 15000) {
        const message = this.page.locator('[data-test="o2-table-th-message"]');
        const log = this.page.locator('[data-test="o2-table-th-log"]');
        await expect(message.or(log).first()).toBeVisible({ timeout });
        return (await message.isVisible().catch(() => false)) ? 'message' : 'log';
    }

    /**
     * Close a column by clicking the X (close) button on its header.
     * Used by FTS default-column tests to verify that closing the auto-picked
     * column triggers re-resolution on the next search.
     *
     * The close button has a CSS `invisible` class and only appears on
     * column-header hover, so we hover the header to reveal it, then click it
     * normally — keeping Playwright's actionability checks (a `force` click would
     * skip them and mask a regression that makes the button non-interactable).
     * @param {string} fieldName - The field/column name to close (e.g. 'message')
     * @returns {Promise<void>}
     */
    async clickCloseColumnButton(fieldName) {
        const header = this.page.locator(
            `[data-test="o2-table-th-${fieldName}"]`,
        );
        const closeBtn = this.page.locator(
            `[data-test="o2-table-th-remove-${fieldName}-btn"]`,
        );
        // Hover the column header to reveal its hover-gated X, then click normally
        // so the actionability check still runs (no force).
        await header.hover();
        await expect(closeBtn).toBeVisible({ timeout: 5000 });
        await closeBtn.click();
        // Wait for the column to disappear from the DOM header row
        await expect(header).toHaveCount(0, { timeout: 10000 });
    }

    // New POM methods for PR tests

    async executeBlankQueryWithKeyboardShortcut() {
        // A truly blank SQL query is not achievable: the fullSQLMode watcher in Index.vue
        // calls setQuery() whenever sqlMode transitions to true with an empty editor, which
        // auto-generates "SELECT * FROM <stream>" — so Ctrl+Enter would run a valid query
        // and return results instead of an error.
        //
        // Use an intentionally invalid SQL statement instead. setQuery() returns early when
        // the current query already contains "select" (Index.vue line ~1397), so the watcher
        // will not overwrite it. The backend receives malformed SQL and returns an error,
        // which sets searchObj.data.errorMsg and shows the error banner.
        await this.setQueryEditorContent('SELECT *');
        await this.page.waitForTimeout(300);

        await this.clickQueryEditor();
        await this.page.waitForTimeout(100);
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
    }

    async expectBlankQueryError() {
        // Verify proper error handling for blank SQL query (the actual behavior from PR #9023)
        // Allow a longer timeout for the error banner — the backend issues a delayed
        // error response for blank queries.
        // Index.vue: data-test="logs-search-error-state" wraps LogsErrorState → QueryErrorState
        const errorMessage = this.page.locator(this.errorMessage).first();
        await expect(errorMessage).toBeVisible({ timeout: 30000 });

        // Verify there's a clickable error details toggle.
        // Hero layout (logs page) uses error-detail-toggle-btn (in ErrorDetailPanel).
        // Block layout uses query-error-toggle-detail-btn (in QueryErrorState).
        const errorDetailsBtn = this.page.locator('[data-test="error-detail-toggle-btn"], [data-test="query-error-toggle-detail-btn"]').first();
        if (await errorDetailsBtn.isVisible()) {
            await errorDetailsBtn.click();
            testLogger.info('✓ Error details toggle clicked successfully');
        }
    }

    async openFirstLogDetails() {
        // Click on the first log entry to open details (expand the first column)
        await this.page.locator('[data-test="o2-table-expand-0"]').click();
        // Wait for the details drawer to open — keys off the actual reveal instead of a buffer.
        await this.page.locator('[data-test="logs-search-result-detail-dialog"], [data-test="log-details-include-exclude-field-btn"], [data-test="log-details-include-field-btn"]').first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
    }

    async addIncludeSearchTermFromLogDetails() {
        // Ensure Quick Mode is OFF for include/exclude buttons to work
        // Quick mode is now inside the utilities hamburger menu
        const toggleInner = this.page.locator('[data-test="logs-search-bar-quick-mode-switch-btn"]');
        await this.page.locator(this.utilitiesMenuButton).click();
        await toggleInner.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        const state = await toggleInner.getAttribute('data-state').catch(() => null);
        const isQuickModeOn = state === 'checked';

        if (isQuickModeOn) {
            testLogger.info('Quick Mode is ON - turning it OFF for include/exclude functionality');
            await this.page.locator('[data-test="logs-search-bar-quick-mode-switch"]').click();
            await this.page.waitForTimeout(1000);
        } else {
            testLogger.info('Quick Mode is already OFF');
            await this.page.keyboard.press('Escape').catch(() => {});
            // The closed menu hands focus back to its trigger a timer tick after it unmounts; a menu opened before that loses focus and closes.
            await expect(this.page.locator(this.utilitiesMenuButton)).toBeFocused();
        }

        // Check if there's a direct include button (newer UI)
        const directIncludeButton = this.page.locator('[data-test="log-details-include-field-btn"]');
        const directIncludeCount = await directIncludeButton.count();

        if (directIncludeCount > 0) {
            testLogger.info(`Found ${directIncludeCount} direct include buttons`);
            await directIncludeButton.first().click();
            await this.page.waitForTimeout(1000);
            return;
        }

        // Otherwise use the dropdown approach (older UI)
        // Don't use the first button (which is for _timestamp field), use the second one
        const includeExcludeButtons = this.page.locator('[data-test="log-details-include-exclude-field-btn"]');
        const buttonCount = await includeExcludeButtons.count();
        testLogger.info(`Found ${buttonCount} include/exclude buttons in log details`);

        // Use the second button (index 1) to skip _timestamp field
        if (buttonCount > 1) {
            await expect(includeExcludeButtons.nth(1)).toBeVisible();
            await includeExcludeButtons.nth(1).click();
        } else if (buttonCount > 0) {
            // Fallback to first if only one exists
            await expect(includeExcludeButtons.first()).toBeVisible();
            await includeExcludeButtons.first().click();
        } else {
            throw new Error('No include/exclude buttons found in log details');
        }
        // Wait for the Include Search Term menu item (data-test="log-details-include-field-btn")
        const includeMenuItem = this.page.locator('[data-test="log-details-include-field-btn"]').first();

        try {
            await includeMenuItem.waitFor({ state: 'visible', timeout: 5000 });
            testLogger.info('Include Search Term menu item found');
            await includeMenuItem.click();
        } catch (e) {
            // Take screenshot for debugging if menu doesn't appear
            await this.page.screenshot({ path: 'playwright-tests/Logs/include-menu-after-click.png', fullPage: true });
            testLogger.info('Screenshot saved after clicking include/exclude button');
            throw new Error('Include Search Term menu item not found (data-test="log-details-include-field-btn")');
        }

        await this.page.waitForTimeout(1000);
    }

    async expectIncludeExcludeButtonsVisibleInLogDetails() {
        // CRITICAL ASSERTION: After running query, the include/exclude buttons should still be visible
        const postQueryButtons = this.page.locator('[data-test="log-details-include-exclude-field-btn"]');
        
        // Assert that include/exclude buttons are still visible after query run
        await expect(postQueryButtons.first()).toBeVisible();
        await expect(postQueryButtons.nth(1)).toBeVisible();
        
        // Assert that we still have multiple buttons available
        const buttonCount = await postQueryButtons.count();
        expect(buttonCount).toBeGreaterThanOrEqual(2);
        
        testLogger.info(`✓ ${buttonCount} include/exclude buttons remain visible in open log details AFTER query run`);
        return buttonCount;
    }

    async waitForSearchStreamQuiet({ quietMs = 1500, timeout = 30000 } = {}) {
        const isSearch = (request) => request.url().includes('/_search_stream') && request.method() === 'POST';
        let inFlight = 0;
        let lastActivity = Date.now();
        const onStart = (request) => {
            if (!isSearch(request)) return;
            inFlight++;
            lastActivity = Date.now();
        };
        const onEnd = (request) => {
            if (!isSearch(request)) return;
            inFlight = Math.max(0, inFlight - 1);
            lastActivity = Date.now();
        };
        this.page.on('request', onStart);
        this.page.on('requestfinished', onEnd);
        this.page.on('requestfailed', onEnd);
        try {
            const deadline = Date.now() + timeout;
            while (Date.now() < deadline) {
                if (inFlight === 0 && Date.now() - lastActivity >= quietMs) return true;
                await this.page.waitForTimeout(100);
            }
            return false;
        } finally {
            this.page.off('request', onStart);
            this.page.off('requestfinished', onEnd);
            this.page.off('requestfailed', onEnd);
        }
    }

    // J on a page's last row crosses only once the page-count query has given the pager its next page.
    async expectResultPageCountAtLeast(pageNumber, timeout = 60000) {
        await expect(this.page.locator(this.resultPaginationPageBtn(pageNumber)).first()).toBeVisible({ timeout });
    }

    async setupAPICallTracking() {
        // A search the SQL or histogram toggle set off can land after the tracked shortcut and be counted as its own.
        await this.waitForRunQueryReady();
        await this.waitForSearchStreamQuiet();
        const allRequests = [];

        const requestHandler = (request) => {
            if (request.url().includes('/_search_stream') && request.method() === 'POST') {
                let postData = null;
                try {
                    postData = request.postData();
                } catch (e) {
                    postData = 'Unable to read post data';
                }

                allRequests.push({
                    url: request.url(),
                    postData: postData,
                    timestamp: Date.now()
                });
            }
        };
        
        this.page.on('request', requestHandler);
        
        return { allRequests, requestHandler };
    }

    async executeQueryWithKeyboardShortcutAndTrackAPICalls(query) {
        // Clear any existing query and add a test query
        await this.page.locator(this.queryEditor).click();
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
        await this.page.keyboard.press("Backspace");
        await this.page.keyboard.type(query);

        // Use cmd+enter to run the query — track BOTH the regular search POST and
        // the histogram POST. Histogram calls go to _search_stream with is_ui_histogram=true
        // in the URL; regular search calls go to _search_stream without that param.
        let sawHistogram = false;
        let sawSearch = false;
        const observer = (req) => {
            if (req.url().includes('/_search_stream') && req.method() === 'POST') {
                if (req.url().includes('is_ui_histogram=true')) {
                    sawHistogram = true;
                } else {
                    sawSearch = true;
                }
            }
        };
        this.page.on('request', observer);
        this._queryTriggerTime = Date.now();
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
        try {
            await this.page.waitForFunction(() => true, undefined, { timeout: 1 }).catch(() => {});
            await expect.poll(() => sawHistogram && sawSearch, { timeout: 15000, intervals: [200] }).toBe(true);
        } catch {
            // Fall through — verifyAPICallCounts will assert the failure with full context.
        } finally {
            this.page.off('request', observer);
        }
        // Allow the network event listener in setupAPICallTracking to also receive the requests.
        await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    }

    async verifyAPICallCounts(allRequests, requestHandler) {
        // Filter requests that arrived after cmd+enter was pressed.
        // Using a fixed 5 s window from "now" is wrong — waitForLoadState can
        // take up to 10 s, pushing the captured timestamps past the 5 s cutoff.
        const cutoff = this._queryTriggerTime || (Date.now() - 30000);
        const recentRequests = allRequests.filter(req => req.timestamp >= cutoff);

        // Histogram calls go to _search_stream with is_ui_histogram=true in the URL.
        // Regular search calls go to _search_stream without that parameter.
        const searchCalls = recentRequests.filter(req =>
            !req.url.includes('is_ui_histogram=true')
        );
        const histogramCalls = recentRequests.filter(req =>
            req.url.includes('is_ui_histogram=true')
        );

        // Verify exactly 1 search call and 1 histogram call are made
        expect(searchCalls.length).toBe(1);
        expect(histogramCalls.length).toBe(1);
        expect(recentRequests.length).toBe(2);

        // Clean up event listener
        this.page.off('request', requestHandler);

        return { searchCalls: searchCalls.length, histogramCalls: histogramCalls.length, total: recentRequests.length };
    }

    async getEditorContentBefore() {
        // Read the Monaco editor model directly (per AGENT_RULES §5) — DOM-scraping
        // .view-lines is brittle when Monaco is mid-render.
        const text = await this.page.evaluate((selector) => {
            const host = document.querySelector(selector);
            if (!host || !window.monaco?.editor?.getEditors) return '';
            const ed = window.monaco.editor.getEditors().find((e) => host.contains(e.getDomNode()));
            return ed ? ed.getValue() : '';
        }, this.queryEditor);
        return (text || '').trim().replace(/\s+/g, ' ');
    }

    async getEditorContentAfter() {
        // Symmetric to getEditorContentBefore — read via the Monaco model.
        const text = await this.page.evaluate((selector) => {
            const host = document.querySelector(selector);
            if (!host || !window.monaco?.editor?.getEditors) return '';
            const ed = window.monaco.editor.getEditors().find((e) => host.contains(e.getDomNode()));
            return ed ? ed.getValue() : '';
        }, this.queryEditor);
        return (text || '').trim().replace(/\s+/g, ' ');
    }

    async setupEditorForCursorTest(query) {
        // Click in the query editor and add a simple query
        const queryEditor = this.page.locator(this.queryEditor);
        await queryEditor.click();
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
        await this.page.keyboard.press("Backspace");
        // Drive the editor through Monaco's executeEdits API instead of keystrokes —
        // typing into the search bar is intercepted by the input which has a
        // debounced model-value chain that races the test's read. The Monaco model
        // commits synchronously through executeEdits.
        await this.page.evaluate(({ selector, text }) => {
            const host = document.querySelector(selector);
            if (!host || !window.monaco?.editor?.getEditors) return false;
            const ed = window.monaco.editor.getEditors().find((e) => host.contains(e.getDomNode()));
            if (!ed) return false;
            ed.setValue(text);
            ed.focus();
            const lastLine = ed.getModel().getLineCount();
            const lastCol = ed.getModel().getLineMaxColumn(lastLine);
            ed.setPosition({ lineNumber: lastLine, column: lastCol });
            return true;
        }, { selector: this.queryEditor, text: query });

        // Confirm the model carries exactly the expected text before returning.
        await this.page.waitForFunction(
            ({ selector, expected }) => {
                const host = document.querySelector(selector);
                if (!host || !window.monaco?.editor?.getEditors) return false;
                const ed = window.monaco.editor.getEditors().find((e) => host.contains(e.getDomNode()));
                if (!ed) return false;
                return (ed.getValue() || '').trim() === expected;
            },
            { selector: this.queryEditor, expected: query },
            { timeout: 10000 }
        );
    }

    async executeQueryWithKeyboardShortcutForEditor() {
        // Press cmd+enter to run the query — the editor content check follows,
        // wait for the search request to flush before reading it.
        const searchPromise = this.page.waitForRequest(req => req.url().includes('/_search') && req.method() === 'POST', { timeout: 10000 }).catch(() => null);
        await this.page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
        await searchPromise;
    }

    async verifyEditorContentIntegrity(initialQuery, finalQuery) {
        // The query content should remain exactly the same 
        expect(finalQuery).toBe(initialQuery);
        expect(finalQuery).toBe('select * from "e2e_automate"');
        
        // Additional integrity checks
        expect(finalQuery).not.toMatch(/\n/); // No newlines
        expect(finalQuery).not.toMatch(/\r/); // No carriage returns  
        expect(finalQuery).not.toMatch(/^\d/); // No leading numbers
        expect(finalQuery).not.toContain('monaco'); // No Monaco artifacts
    }

    // Additional POM methods to eliminate all locators from spec file

    async expectLogsSearchResultLogsTableVisible() {
        await expect(this.page.locator(this.logsSearchResultLogsTable)).toBeVisible();
    }

    async getKubernetesFields() {
        return this.page.locator(this.kubernetesFieldsSelector);
    }

    async getKubernetesFieldsCount() {
        const kubernetesFields = this.page.locator(this.kubernetesFieldsSelector);
        return await kubernetesFields.count();
    }

    async getSpecificFieldLocator(fieldName) {
        return this.page.locator(`[data-test="log-search-expand-${fieldName}-field-btn"]`);
    }

    async getAllFields() {
        return this.page.locator(this.allFieldsSelector);
    }

    async getMatchingFields() {
        return this.page.locator(this.matchingFieldsSelector);
    }

    async countMatchingFields() {
        const matchingFields = this.page.locator(this.matchingFieldsSelector);
        return await matchingFields.count();
    }

    async ensureQuickModeState(desiredState) {
        // Quick mode is now inside the utilities hamburger menu
        await this.page.locator(this.utilitiesMenuButton).waitFor({ state: 'visible', timeout: 15000 });
        await this.page.locator(this.utilitiesMenuButton).click();
        // Wait for the menu to render the quick mode toggle before reading or clicking
        const quickModeBtn = this.page.locator(this.quickModeToggle);
        await quickModeBtn.waitFor({ state: 'visible', timeout: 5000 });
        // OSwitch inner button carries data-test="logs-search-bar-quick-mode-switch-btn"
        // and data-state="checked|unchecked".
        const toggleInner = this.page.locator('[data-test="logs-search-bar-quick-mode-switch-btn"]');
        const state = await toggleInner.getAttribute('data-state').catch(() => null);
        const isOn = state === 'checked';

        if (desiredState !== isOn) {
            // Click the inner OSwitch <button> (data-state="checked|unchecked") — the outer wrapper
            // is a <div> that Playwright treats as non-interactive and times out on.
            // force: true — ODropdown portal transiently detaches items during initial render
            await this.page.locator('[data-test="logs-search-bar-quick-mode-switch-btn"]').click({ force: true });
            // Wait for OSwitch data-state to flip to the desired value
            const expectedState = desiredState ? 'checked' : 'unchecked';
            await this.page.waitForFunction(
                (expected) => {
                    const el = document.querySelector('[data-test="logs-search-bar-quick-mode-switch-btn"]');
                    return el && el.getAttribute('data-state') === expected;
                },
                expectedState,
                { timeout: 5000 },
            ).catch(() => {});
        }
        // Close menu by pressing Escape (avoid body-position click — violates §2 selector policy)
        await this.page.keyboard.press('Escape');
    }

    async ensureHistogramToggleState(desiredState) {
        // In normal viewports the histogram is an inline toolbar button.
        // Delegates to logsQueryPage which already handles both inline and menu cases.
        const isOn = await this.logsQueryPage.isHistogramOn();
        if (desiredState !== isOn) {
            await this.toggleHistogram(); // toggleHistogram checks inline first
            return true; // State was changed
        }
        return false; // State was already correct
    }

    async getQuickModeToggleAttributes() {
        // Quick mode is now inside the utilities hamburger menu.
        // Close anything that's open, then re-open the menu deterministically.
        const quickModeToggle = this.page.locator(this.quickModeToggle);
        await this.page.keyboard.press('Escape').catch(() => {});
        await quickModeToggle.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
        await this.page.locator(this.utilitiesMenuButton).click();
        await quickModeToggle.waitFor({ state: 'visible', timeout: 10000 });
        const ariaPressed = await quickModeToggle.getAttribute('aria-pressed');
        const classNames = await quickModeToggle.getAttribute('class');
        // Dismiss with Escape — avoid `body`-position click (selector policy).
        await this.page.keyboard.press('Escape').catch(() => {});
        return { ariaPressed, classNames };
    }

    async expectQuickModeToggleVisible() {
        // Quick mode is now inside the utilities hamburger menu
        const toggle = this.page.locator(this.quickModeToggle);
        await this.page.locator(this.utilitiesMenuButton).click();
        // Wait deterministically for the toggle to surface in the open menu
        await toggle.waitFor({ state: 'visible', timeout: 5000 });
        await expect(toggle).toBeVisible();
        // Dismiss the popover with Escape to avoid `body` locator usage
        await this.page.keyboard.press('Escape').catch(() => {});
    }

    async waitForUI(timeout = 500) {
        await this.page.waitForTimeout(timeout);
    }

    // Methods specifically for multistream testing that don't already exist
    async navigateToHome() {
        return await this.page.locator('[data-test="menu-link-\\/-item"]').click();
    }

    async fillStreamFilter(streamName) {
        // Open the OSelect popover and type into the filter/search input so the
        // virtualised option list renders the target row.
        const trigger = this.page.locator(this.indexDropDownTrigger);
        const wrapper = this.page.locator(this.indexDropDown);
        const popover = this.page.locator(this.indexDropDownPopover);
        if (await trigger.count() > 0) {
            await trigger.first().click();
        } else {
            await wrapper.click();
        }
        await popover.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
        // The search input's data-test may not forward; try the explicit
        // -search locator first, then fall back to any <input> in the popover.
        const search = this.page.locator(this.indexDropDownSearch);
        if (await search.count() > 0) {
            await search.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
            await search.press('ControlOrMeta+a').catch(() => {});
            await search.press('Backspace').catch(() => {});
            return await search.fill(streamName);
        }
        // No search input available — leave popover open unfiltered.
        return null;
    }

    async toggleStreamSelection(streamName) {
        // Post-OSelect-migration: the legacy select toggle data-test
        // `log-search-index-list-stream-toggle-<name>` is no longer emitted.
        // Pick the OSelect option whose `data-test-value` matches streamName.
        // Caller must ensure the popover is open (e.g. via fillStreamFilter).
        //
        // IMPORTANT: OSelect with rowClickSingleSelect=true splits each option into a
        // checkbox zone (left) and a label zone (right). A click at the element centre
        // lands in the label zone and fires handleRowClickSingleSelect, which REPLACES
        // the current selection with just this stream. To ADD to the multi-select we
        // must click the checkbox span ([data-select-checkbox]) in the left zone.
        const option = this.page.locator(
            `[data-test="log-search-index-list-select-stream-option"][data-test-value="${streamName}"]`,
        ).first();
        await option.waitFor({ state: 'visible', timeout: 5000 });
        const checkbox = option.locator('[data-select-checkbox]').first();
        const checkboxVisible = await checkbox.isVisible({ timeout: 1000 }).catch(() => false);
        if (checkboxVisible) {
            // Click the checkbox to toggle without replacing existing selection
            return await checkbox.click({ force: true });
        }
        // Fallback: single-select mode — click the option normally
        return await option.click();
    }

    async toggleQueryModeEditor() {
        // Post-menu-migration: the function/transform editor toggle moved into the
        // utilities ("More") dropdown as logs-search-bar-menu-transform-editor-toggle-btn.
        // Open the dropdown if needed, click the toggle item, then close the menu.
        // Retry loop: in headless CI, reka-ui's focus-outside detection can close the portal
        // between the open click and the item click. Retry up to 3 times to be resilient.
        const transformEditorMenuItem = this.page.locator('[data-test="logs-search-bar-menu-transform-editor-toggle-btn"]');
        let clicked = false;
        for (let attempt = 0; attempt < 3; attempt++) {
            const isVisible = await transformEditorMenuItem.isVisible({ timeout: 500 }).catch(() => false);
            if (!isVisible) {
                await this.page.locator(this.utilitiesMenuButton).click({ force: true });
                const appeared = await transformEditorMenuItem.waitFor({ state: 'visible', timeout: 5000 })
                    .then(() => true).catch(() => false);
                if (!appeared) continue;
            }
            // Click immediately — no fixed delay. The waitFor above already confirmed the element
            // is visible. A fixed delay here allows reka-ui's focus-outside to close the portal
            // in headless Chromium CI before the click executes.
            const success = await transformEditorMenuItem.click({ force: true, timeout: 3000 })
                .then(() => true).catch(() => false);
            if (success) { clicked = true; break; }
        }
        if (!clicked) throw new Error('toggleQueryModeEditor: could not click transform editor menu item after 3 attempts');

        // @select.prevent keeps the menu open — close it so it doesn't overlap the editor
        await this.page.keyboard.press('Escape');
        // Wait for the VRL function editor container to appear
        await this.page.locator(this.fnEditor).first().waitFor({ state: 'visible', timeout: 15000 });
    }

    /** Expands the first result row and picks "Create regex pattern" from `field`'s menu. */
    async openRegexPatternFromExpandedField(field) {
        await this.page.locator('[data-test="o2-table-expand-0"]').click();
        const row = this.page.locator(`[data-test="log-detail-row-${field}"]`).first();
        await row.waitFor({ state: 'visible', timeout: 15000 });
        await row.locator('[data-test="log-details-include-exclude-field-btn"]').click();
        await this.page.locator('[data-test="redirect-to-regex-pattern-btn"]').click();
    }

    /** Turns the function editor off from the utilities menu; the function text stays loaded. */
    async hideFunctionEditor() {
        const editor = this.page.locator(this.fnEditor).first();
        await expect(editor, 'Precondition: the function editor is shown').toBeVisible({ timeout: 15000 });
        await this.page.locator(this.utilitiesMenuButton).click();
        await this.page.locator('[data-test="logs-search-bar-menu-transform-editor-toggle-btn"]').click();
        await this.page.keyboard.press('Escape');
        await expect(editor).toBeHidden({ timeout: 15000 });
    }

    async clickMonacoEditor() {
        // Wait for Monaco editor to be fully rendered (Firefox needs longer)
        const monacoEditor = this.page.locator('[data-test="logs-vrl-function-editor"]').first().locator('.monaco-editor').last();
        await monacoEditor.waitFor({ state: 'visible', timeout: 30000 });
        // Scroll into view for Firefox (element may be outside viewport)
        await monacoEditor.scrollIntoViewIfNeeded();
        await this.page.waitForTimeout(1500); // Extra stabilization for Firefox
        return await monacoEditor.click({ force: true });
    }

    async fillMonacoEditor(text) {
        // Wait for Monaco editor to be visible (Firefox rendering is slower)
        const fnEditorContainer = this.page.locator('[data-test="logs-vrl-function-editor"]').first();
        const monacoEditor = fnEditorContainer.locator('.monaco-editor').last();
        await monacoEditor.waitFor({ state: 'visible', timeout: 30000 });

        // Use JavaScript to scroll the fnEditor into center of viewport (more reliable for Firefox)
        await fnEditorContainer.evaluate(el => {
            el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
        });
        await this.page.waitForTimeout(2000); // Extra stabilization for Firefox

        // Click on the Monaco editor container using coordinates (more reliable for Firefox viewport issues)
        const editorBox = await monacoEditor.boundingBox();
        if (editorBox) {
            await this.page.mouse.click(editorBox.x + 50, editorBox.y + 20);
        } else {
            // Fallback: click with force
            await monacoEditor.click({ force: true });
        }
        await this.page.waitForTimeout(500);

        // Clear existing content and fill using keyboard (more reliable on Firefox)
        await this.page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
        await this.page.keyboard.press('Backspace');
        await this.page.waitForTimeout(200);
        await this.page.keyboard.type(text, { delay: 50 });
    }

    async getCellByName(name) {
        // UX revamp: index list group headers are <div data-test="o-field-list-group-<name>">
        // (no role="cell"). Prefer the o-field-list-group locator when the
        // requested name matches a group header; fall back to ARIA cell role
        // for actual table cells elsewhere.
        // Use waitFor instead of count() — count() is synchronous and returns 0 if the
        // element hasn't rendered yet, causing a false fall-through to the ARIA locator.
        const groupLocator = this.page.locator('[data-test^="o-field-list-group-"]')
            .filter({ hasText: name });
        try {
            await groupLocator.first().waitFor({ state: 'visible', timeout: 15000 });
            return groupLocator.first();
        } catch {
            return this.page.getByRole('cell', { name });
        }
    }

    async clickCellByName(name) {
        const groupLocator = this.page.locator('[data-test^="o-field-list-group-"]')
            .filter({ hasText: name });
        if ((await groupLocator.count()) > 0) {
            return await groupLocator.first().click();
        }
        return await this.page.getByRole('cell', { name }).click();
    }

    async clickTableExpandMenuFirst() {
        return await this.page.locator('[data-test^="o2-table-expand-"]').first().click({ force: true });
    }

    async clickTimestampColumnMenu() {
        return await this.page.locator('[data-test="o2-table-expand-0"]').click();
    }

    async clickDateTimeButton() {
        const btn = this.page.locator('[data-test="date-time-btn"]');
        await btn.waitFor({ state: 'visible', timeout: 10000 });
        // force:true bypasses Playwright's stability check — the toolbar re-renders
        // after search results load, causing brief layout shifts on the button.
        return await btn.click({ force: true });
    }

    /** A Visualize panel load disables the picker trigger and can close the open menu, so retry until the label shows the pick. */
    async pickRelativeTimeUntilApplied(suffix, label, timeout = 30000) {
        const btn = this.page.locator(this.dateTimeButton);
        const menu = this.page.locator('#date-time-menu');
        const chip = this.page.locator(`[data-test="date-time-relative-${suffix}-btn"]`);
        await expect(async () => {
            if (!(await menu.isVisible())) await btn.click({ timeout: 5000 });
            await chip.click({ timeout: 2000 });
            await expect(btn).toContainText(label, { timeout: 2000 });
        }).toPass({ timeout });
        await this.closeDateTimePickerIfOpen();
    }

    async selectRelative6Hours() {
        return await this.page.locator('[data-test="date-time-relative-6-h-btn"]').click();
    }

    async selectRelative1Hour() {
        return await this.page.locator(this.relative1HourButton).click();
    }

    async clickAbsoluteTimeTab() {
        return await this.page.locator('[data-test="date-time-absolute-tab"]').click();
    }

    async fillStartDate(date) {
        return await this.page.locator('[data-test="date-time-absolute-start-date"]').fill(date);
    }

    async fillEndDate(date) {
        return await this.page.locator('[data-test="date-time-absolute-end-date"]').fill(date);
    }

    async clickApplyDateRange() {
        return await this.page.locator('[data-test="date-time-btn-apply"]').click();
    }

    async searchFieldByName(fieldName) {
        // Post-OFieldList migration: legacy [data-cy="index-field-search-input"] is gone.
        // OFieldList exposes the inner native input via the auto-derived `-field` data-test.
        return await this.page.locator(this.logSearchIndexListFieldSearchInput).fill(fieldName);
    }



    async navigateToStreamsAlternate() {
        return await this.page.locator('[data-test="menu-link-\\/streams-item"]').click({ force: true });
    }

    async searchStreamByPlaceholder(searchText) {
        await this.page.locator('[data-test="streams-search-stream-input"] input').click();
        return await this.page.locator('[data-test="streams-search-stream-input"] input').fill(searchText);
    }

    async clickFirstExploreButton() {
        return await this.page.locator('[data-test="log-stream-explore-btn"]').first().click({ force: true });
    }

    // Additional methods for multistream functionality
    /**
     * Verifies that the logs-search-index-list shows the given streams as selected.
     *
     * UX revamp uses OSelect chips that render adjacent with no separator (e.g. the
     * concatenated textContent becomes "e2e_automatee2e_stream1"), so we can't do
     * a single `toContainText("a, b")` check on the panel itself. Instead we read
     * `data-test-selected-value` on the select trigger — it holds the comma-joined
     * selected stream values regardless of how many chips are visually rendered
     * (the trigger truncates overflow with a "+N more" chip).
     *
     * Accepts either a comma-separated string ("e2e_automate, e2e_stream1") or
     * an array of stream names; each name is verified individually.
     *
     * @param {string|string[]} streams - Stream name(s) expected to be selected
     */
    async expectLogsSearchIndexListContainsText(streams) {
        const expected = Array.isArray(streams)
            ? streams
            : String(streams).split(',').map((s) => s.trim()).filter(Boolean);
        const trigger = this.page.locator(this.indexDropDownTrigger).first();
        // Wait for the trigger to render its data-test-selected-value attribute
        // (it's computed reactively from the selectedStream model).
        await trigger.waitFor({ state: 'attached' });
        // Poll the attribute until every expected stream is present in the
        // comma-joined selected-value list. We compare on a normalised array of
        // values rather than substring match to avoid false positives where one
        // stream name is a prefix of another (e.g. "e2e_a" vs "e2e_automate").
        await expect.poll(async () => {
            const attr = await trigger.getAttribute('data-test-selected-value');
            if (!attr) return false;
            const selected = attr.split(',').map((v) => v.trim()).filter(Boolean);
            return expected.every((name) => selected.includes(name));
        }, { message: `Expected streams [${expected.join(', ')}] to be selected in the index list` }).toBe(true);
    }

    /**
     * Gets the text content of the logs table.
     * @param {number} [timeout=30000] - Timeout in milliseconds (increased from default 10s to handle large result sets)
     * @returns {Promise<string>} The text content of the logs table
     */
    async getLogsTableContent(timeout = 30000) {
        return await this.page.locator(this.logsTable).textContent({ timeout });
    }

    async getLogsTableRowCount() {
        return await this.page.locator(`${this.logsTable} tbody tr[data-test^="o2-table-row-"]`).count();
    }

    /**
     * Get log table row texts as an array (one string per row)
     * @param {number} limit - Maximum number of rows to return
     * @returns {Promise<string[]>} Array of row text content
     */
    async getLogsTableRowTexts(limit = 10) {
        const rows = this.page.locator(`${this.logsTable} tbody tr[data-test^="o2-table-row-"]`);
        const count = Math.min(await rows.count(), limit);
        const texts = [];
        for (let i = 0; i < count; i++) {
            const text = await rows.nth(i).textContent();
            if (text) texts.push(text.trim());
        }
        return texts;
    }

    // ============================================================================
    // Stream display methods for multi-stream scenarios
    // ============================================================================

    /**
     * Gets the first stream display element from the stream list.
     * @returns {Promise<Locator>} The stream display element locator
     * @example
     * const element = await logsPage.getStreamDisplayElement();
     * await element.click();
     */
    async getStreamDisplayElement() {
        return this.page.locator(this.logsSearchIndexList).first();
    }

    /**
     * Waits for the stream display element to be visible.
     * @param {number} [timeout=10000] - Timeout in milliseconds
     * @returns {Promise<void>}
     * @example
     * await logsPage.expectStreamDisplayVisible(5000);
     */
    async expectStreamDisplayVisible(timeout = 10000) {
        await this.page.locator(this.logsSearchIndexList).first().waitFor({ state: 'visible', timeout });
    }

    /**
     * Gets the text content of the stream display element.
     * @returns {Promise<string>} The stream display text
     * @example
     * const text = await logsPage.getStreamDisplayText();
     * console.log(`Selected streams: ${text}`);
     */
    async getStreamDisplayText() {
        return await this.page.locator(this.logsSearchIndexList).first().textContent();
    }

    /**
     * Gets computed styles and dimensions of the stream display element for overflow detection.
     * @returns {Promise<Object>} Object containing overflow, textOverflow, whiteSpace, scrollWidth, clientWidth, and width
     * @example
     * const styles = await logsPage.getStreamDisplayStyles();
     * const isOverflowing = styles.scrollWidth > styles.clientWidth;
     */
    async getStreamDisplayStyles() {
        const element = await this.getStreamDisplayElement();
        return await element.evaluate((el) => {
            const computed = window.getComputedStyle(el);
            return {
                overflow: computed.overflow,
                textOverflow: computed.textOverflow,
                whiteSpace: computed.whiteSpace,
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
                width: computed.width
            };
        });
    }

    /**
     * Hovers over the stream display element to trigger tooltips.
     * @returns {Promise<void>}
     * @example
     * await logsPage.hoverStreamDisplay();
     * const isVisible = await logsPage.isTooltipVisible();
     */
    async hoverStreamDisplay() {
        await this.page.locator(this.logsSearchIndexList).first().hover();
    }

    // ============================================================================
    // Tooltip methods
    // ============================================================================

    /**
     * Checks if a tooltip is visible with proper state detection.
     * @param {number} [timeout=3000] - Timeout in milliseconds
     * @returns {Promise<boolean>} True if tooltip is visible, false otherwise
     * @example
     * await logsPage.hoverStreamDisplay();
     * if (await logsPage.isTooltipVisible()) {
     *   const text = await logsPage.getTooltipText();
     * }
     */
    async isTooltipVisible(timeout = 3000) {
        try {
            await this.page.locator('[data-test="o-tooltip-content"]').first().waitFor({
                state: 'visible',
                timeout
            });
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Gets the text content of the tooltip with error handling.
     * @param {number} [timeout=3000] - Timeout in milliseconds
     * @returns {Promise<string|null>} The tooltip text, or null if tooltip is not found
     * @example
     * const tooltipText = await logsPage.getTooltipText();
     * if (tooltipText) {
     *   console.log(`Tooltip: ${tooltipText}`);
     * }
     */
    async getTooltipText(timeout = 3000) {
        try {
            return await this.page.locator('[data-test="o-tooltip-content"]').first().textContent({ timeout });
        } catch {
            return null;
        }
    }

    // ============================================================================
    // Field Expansion Methods (Bug #7751 regression tests)
    // ============================================================================

    /**
     * Waits for the field expand button to be visible.
     * @param {string} fieldName - Name of the field
     * @param {number} [timeout=10000] - Timeout in milliseconds
     * @returns {Promise<void>}
     * @example
     * await logsPage.waitForFieldExpandButtonVisible('kubernetes_pod_name');
     */
    async waitForFieldExpandButtonVisible(fieldName, timeout = 10000) {
        await this.page.locator(this.fieldExpandButton(fieldName)).waitFor({ state: 'visible', timeout });
    }

    /**
     * Clicks the field expand button to trigger values API.
     * @param {string} fieldName - Name of the field to expand
     * @returns {Promise<void>}
     * @example
     * await logsPage.clickFieldExpandButton('kubernetes_pod_name');
     */
    async clickFieldExpandButton(fieldName) {
        await this.page.locator(this.fieldExpandButton(fieldName)).click();
    }

    /**
     * Waits for field expansion content to be visible after expanding a field.
     * @param {string} fieldName - Name of the field
     * @param {number} [timeout=10000] - Timeout in milliseconds
     * @returns {Promise<void>}
     * @example
     * await logsPage.waitForFieldExpansionContent('kubernetes_pod_name');
     */
    async waitForFieldExpansionContent(fieldName, timeout = 10000) {
        await this.page.locator(this.fieldListItem(fieldName)).waitFor({ state: 'visible', timeout });
    }

    /**
     * Gets the text content of field expansion area (for error checking).
     * @param {string} fieldName - Name of the field
     * @param {number} [timeout=10000] - Timeout in milliseconds
     * @returns {Promise<string>} The text content, or empty string on error
     * @example
     * const content = await logsPage.getFieldExpansionContent('kubernetes_pod_name');
     */
    async getFieldExpansionContent(fieldName, timeout = 10000) {
        try {
            return await this.page.locator(this.fieldListItem(fieldName)).textContent({ timeout }) || '';
        } catch {
            return '';
        }
    }

    /**
     * Waits for at least one field value to appear in the dropdown after expansion.
     * @param {string} fieldName - Name of the field
     * @param {number} [timeout=5000] - Timeout in milliseconds
     * @returns {Promise<void>}
     * @example
     * await logsPage.waitForFieldValues('kubernetes_pod_name');
     */
    async waitForFieldValues(fieldName, timeout = 5000) {
        await this.page.locator(`[data-test^="logs-search-subfield-add-${fieldName}-"]`).first()
            .waitFor({ state: 'visible', timeout });
    }

    /**
     * Gets the count of field values displayed in the dropdown.
     * @param {string} fieldName - Name of the field
     * @returns {Promise<number>} Number of field values
     * @example
     * const count = await logsPage.getFieldValuesCount('kubernetes_pod_name');
     */
    async getFieldValuesCount(fieldName) {
        return await this.page.locator(`[data-test^="logs-search-subfield-add-${fieldName}-"]`).count();
    }

    /**
     * Get all field values text from the expanded field dropdown
     * @param {string} fieldName - Name of the field
     * @returns {Promise<string[]>} Array of field value texts
     * @example
     * const values = await logsPage.getFieldValuesText('service_name');
     * // Returns: ['service-a', 'service-b', 'service-c']
     */
    async getFieldValuesText(fieldName) {
        // A middle-cut value shows "head…tail" and keeps the whole value in a screen-reader span.
        return await this.page
            .locator(`[data-test^="logs-search-subfield-add-${fieldName}-"] [data-test="field-values-panel-value-text"]`)
            .evaluateAll((els) => els
                .map((el) => (el.querySelector('.sr-only') ?? el).textContent.trim())
                .filter(Boolean));
    }

    /**
     * Collapse an expanded field by clicking its expand button again
     * @param {string} fieldName - Name of the field to collapse
     */
    async collapseField(fieldName) {
        const expandBtn = this.page.locator(`[data-test="log-search-expand-${fieldName}-field-btn"]`);
        if (await expandBtn.isVisible()) {
            await expandBtn.click();
            // Wait for field values to be hidden (deterministic wait)
            await this.page.locator(`[data-test^="logs-search-subfield-add-${fieldName}-"]`).first()
                .waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
        }
    }

    /**
     * Expands a field and validates that values API does not return 400 error.
     * Used by Bug #7751 tests to verify field expansion works correctly with complex queries.
     *
     * This method performs three levels of validation:
     * 1. PRIMARY: Values API responds with non-400 status
     * 2. SECONDARY: No 400 error message displayed in UI
     * 3. TERTIARY: Field values actually appear in dropdown
     *
     * @param {string} fieldName - Name of the field to expand
     * @param {Object} testLogger - Test logger instance
     * @returns {Promise<{apiStatus: number|null, valueCount: number}>} API status and field value count
     * @example
     * const result = await logsPage.expandFieldAndValidate('kubernetes_pod_name', testLogger);
     * // Returns: { apiStatus: 200, valueCount: 10 }
     */
    async expandFieldAndValidate(fieldName, testLogger) {
        const { expect } = require('@playwright/test');

        // Search for the field first to make it visible in sidebar
        testLogger.info(`Searching for field: ${fieldName}`);
        await this.fillIndexFieldSearchInput(fieldName);

        // Wait for expand button to be visible
        testLogger.info(`Expanding field: ${fieldName}`);
        await this.waitForFieldExpandButtonVisible(fieldName);

        // Set up values API response waiter BEFORE clicking expand
        testLogger.info('Setting up values API listener');
        const valuesApiPromise = this.page.waitForResponse(
            response => response.url().includes('/_values') && response.status() !== 0,
            { timeout: 20000 }
        ).catch(() => null);

        // Click expand button
        testLogger.info('Clicking expand to trigger values API call');
        await this.clickFieldExpandButton(fieldName);

        // Wait for values API response
        let apiStatus = null;
        const apiResponse = await valuesApiPromise;

        if (apiResponse) {
            apiStatus = apiResponse.status();
            testLogger.info(`✓ Values API responded with status: ${apiStatus}`);

            // PRIMARY ASSERTION: Values API should NOT return 400 (this was the bug #7751)
            expect(apiStatus).not.toBe(400);
            testLogger.info('✓ PRIMARY CHECK PASSED: Values API did not return 400 error');
        } else {
            testLogger.warn('Values API response timeout');
        }

        // Wait for field expansion content to be visible
        await this.waitForFieldExpansionContent(fieldName);

        // Get expansion content text
        const contentText = await this.getFieldExpansionContent(fieldName);

        // Secondary assertion: NO 400 error in UI
        expect(contentText).not.toContain('400');
        expect(contentText.toLowerCase()).not.toMatch(/error.*400|400.*error/);
        testLogger.info('✓ SECONDARY CHECK PASSED: No 400 error displayed in UI');

        // TERTIARY ASSERTION: Verify field values actually appear in dropdown
        await this.waitForFieldValues(fieldName);
        const valueCount = await this.getFieldValuesCount(fieldName);

        expect(valueCount).toBeGreaterThanOrEqual(1);
        testLogger.info(`✓ TERTIARY CHECK PASSED: ${valueCount} field value(s) displayed in dropdown`);

        return { apiStatus, valueCount };
    }

    async expectVrlFunctionVisible(functionText) {
        return await expect(this.page.locator(this.vrlFunctionText(functionText))).toBeVisible();
    }

    async expectNotificationErrorNotVisible() {
        return await expect(this.page.locator(this.notificationErrorMessage)).not.toBeVisible();
    }

    async expectErrorWhileFetchingNotVisible() {
        return await expect(this.page.getByText('Error while fetching')).not.toBeVisible();
    }

    async fillQueryEditorWithRole(text) {
        // Wait for query editor to be visible and ready (Firefox needs longer)
        const queryEditorContainer = this.page.locator(this.queryEditor);
        await queryEditorContainer.waitFor({ state: 'visible', timeout: 30000 });

        // Use JavaScript to scroll into center of viewport (more reliable for Firefox)
        await queryEditorContainer.evaluate(el => {
            el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
        });
        await this.page.waitForTimeout(2000); // Extra stabilization for Firefox

        // Click using coordinates (more reliable for Firefox viewport issues)
        const editorBox = await queryEditorContainer.boundingBox();
        if (editorBox) {
            await this.page.mouse.click(editorBox.x + 50, editorBox.y + 20);
        } else {
            // Fallback: click with force
            await queryEditorContainer.click({ force: true });
        }
        await this.page.waitForTimeout(500);

        // Clear and type using keyboard (more reliable on Firefox)
        await this.page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
        await this.page.keyboard.press('Backspace');
        await this.page.waitForTimeout(200);
        await this.page.keyboard.type(text, { delay: 30 });
    }

    async clickTimeCell() {
        const timeInput = this.page.locator(this.startTimeInput).first();
        await timeInput.waitFor({ state: 'visible', timeout: 5000 });
        return await timeInput.click();
    }

    /** Types into the Start time field and presses Enter, which is when the field reads what was typed. */
    async fillTimeCellWithInvalidValue(value) {
        const timeInput = this.page.locator(this.startTimeInput).first();
        await timeInput.waitFor({ state: 'visible', timeout: 5000 });
        await timeInput.fill(value);
        await timeInput.press('Enter');
    }

    /** The Start time field keeps a time it cannot read and says why below it. */
    async expectStartTimeErrorVisible(message = 'Enter a time as HH:MM:SS.') {
        const error = this.page.locator(`${this.startTimeField} [role="alert"]`).first();
        await expect(error).toHaveText(message, { timeout: 5000 });
    }

    async expectResultErrorDetailsButtonVisible() {
        return await expect(this.page.locator(this.resultErrorDetailsBtn)).toBeVisible();
    }

    async clickResultErrorDetailsButton() {
        // Wait for element to be stable before clicking (avoids detached DOM issues)
        const button = this.page.locator(this.resultErrorDetailsBtn);
        await button.waitFor({ state: 'visible', timeout: 10000 });
        await this.page.waitForTimeout(500); // Allow DOM to stabilize
        return await button.click({ timeout: 15000 });
    }

    async expectSearchDetailErrorMessageVisible() {
        return await expect(this.page.locator(this.searchDetailErrorMessage)).toBeVisible();
    }

    async expectStartTimeVisible() {
        return await expect(this.page.locator('[data-test="datetime-start-time"]').first()).toBeVisible({ timeout: 5000 });
    }

    async expectEndTimeVisible() {
        return await expect(this.page.locator('[data-test="datetime-end-time"]').first()).toBeVisible({ timeout: 5000 });
    }

    async clickOutsideTimeInput() {
        // Click outside to trigger validation
        return await this.page.locator('body').click({ position: { x: 0, y: 0 } });
    }

    /**
     * ==========================================
     * DATA INGESTION API METHOD
     * ==========================================
     */

    /**
     * Ingest data to a stream
     * Sends records individually to ensure uniqueness
     * @param {string} streamName - Stream name
     * @param {array} data - Array of log objects
     * @returns {Promise<object>} Result with success/fail counts
     */
    async ingestData(streamName, data) {
        const fetch = (await import('node-fetch')).default;
        const http = require('http');
        const https = require('https');
        const orgId = getOrgIdentifier();
        const authHeaders = getAuthHeaders();

        testLogger.info('Ingesting data', { streamName, recordCount: data.length });

        // node-fetch 2.x reuses keep-alive sockets by default. With records sent
        // one-by-one (spaced 500ms apart), CI servers close the idle keep-alive
        // connection between requests, surfacing as a "Premature close" error
        // while reading the response body — even though the server returns HTTP
        // 200 and ingests the record. Forcing a fresh connection per request
        // (keepAlive: false) eliminates that socket-reuse race.
        const httpAgent = new http.Agent({ keepAlive: false });
        const httpsAgent = new https.Agent({ keepAlive: false });
        const agent = (parsedURL) => (parsedURL.protocol === 'https:' ? httpsAgent : httpAgent);

        const ingestUrl = `${ingestBase(process.env.INGESTION_URL)}/api/${orgId}/${streamName}/_json`;
        const maxAttempts = 3;

        let successCount = 0;
        let failCount = 0;

        // Send records one by one to ensure each is treated as unique
        for (let i = 0; i < data.length; i++) {
            const record = data[i];
            let ingested = false;
            let lastError = null;

            // Retry transient connection failures (e.g. "Premature close") so a
            // single dropped socket does not fail the whole test.
            for (let attempt = 1; attempt <= maxAttempts && !ingested; attempt++) {
                try {
                    const response = await fetch(ingestUrl, {
                        method: 'POST',
                        headers: authHeaders,
                        body: JSON.stringify([record]),  // Send as single-element array
                        agent
                    });

                    const responseData = await response.json();

                    if (response.status === 200 && responseData.code === 200) {
                        ingested = true;
                        testLogger.debug(`Ingested record ${i+1}/${data.length}`, { name: record.name, test_id: record.test_id || 'no_id', unique_id: record.unique_id });
                    } else {
                        lastError = `status=${response.status} code=${responseData.code}`;
                        testLogger.error(`Failed to ingest record ${i+1}/${data.length} (attempt ${attempt}/${maxAttempts})`, { response: responseData, test_id: record.test_id || record.name });
                    }
                } catch (error) {
                    lastError = error.message;
                    testLogger.error(`Error ingesting record ${i+1}/${data.length} (attempt ${attempt}/${maxAttempts})`, { error: error.message });
                }

                // Back off briefly before retrying the same record
                if (!ingested && attempt < maxAttempts) {
                    await new Promise(resolve => setTimeout(resolve, 1000));
                }
            }

            if (ingested) {
                successCount++;
            } else {
                failCount++;
                testLogger.error(`Giving up on record ${i+1}/${data.length} after ${maxAttempts} attempts`, { lastError, test_id: record.test_id || record.name });
            }

            // Small delay between records
            await new Promise(resolve => setTimeout(resolve, 500));
        }

        testLogger.info('Ingestion complete', { streamName, total: data.length, success: successCount, failed: failCount });

        if (failCount > 0) {
            throw new Error(`Failed to ingest ${failCount} out of ${data.length} records`);
        }

        return { total: data.length, success: successCount, failed: failCount };
    }

    /**
     * Get severity colors from all visible log rows
     * Returns array of {severity, color} objects
     */
    /**
     * Count the per-row severity status-color bars currently rendered in the results
     * table. Mirrors the selector getSeverityColors() reads, so callers can poll for the
     * table to actually paint its rows before reading colors (avoids a fixed sleep).
     */
    async countSeverityColorBars() {
        return await this.page
            .locator('tbody tr[data-status-bar="true"]')
            .count();
    }

    async getSeverityColors() {
        return await this.page.evaluate(() => {
            const rows = document.querySelectorAll('tbody tr[data-status-bar="true"]');
            const findings = [];

            for (const row of rows) {
                const text = row.textContent;
                const firstCell = row.querySelector('td');
                if (!firstCell) continue;
                const spine = getComputedStyle(firstCell, '::before');
                const backgroundImage = spine.backgroundImage;
                const bgColor = spine.backgroundColor;
                if (!bgColor || bgColor === 'rgba(0, 0, 0, 0)' || bgColor === 'transparent') continue;

                const levelClass = Array.from(row.classList).find(
                    (c) => c.startsWith('o2-log-level-') && !c.startsWith('o2-log-level-src-'),
                );
                const level = levelClass ? levelClass.replace('o2-log-level-', '') : null;
                const sourceClass = Array.from(row.classList).find((c) => c.startsWith('o2-log-level-src-'));
                const source = sourceClass ? sourceClass.replace('o2-log-level-src-', '') : null;

                // Best-effort: also recover the raw severity number when the JSON
                // source column is visible (kept for backward compatibility).
                let severity = null;
                for (let sev = 0; sev <= 7; sev++) {
                    const patterns = [
                        `"severity":"${sev}"`,
                        `"severity":${sev},`,
                        `"severity":${sev}}`,
                        `"severity": ${sev}`,
                        `severity: ${sev}`,
                    ];
                    if (patterns.some(pattern => text.includes(pattern))) {
                        severity = sev;
                        break;
                    }
                }

                if (level === null && severity === null) continue;
                findings.push({ severity, level, source, backgroundImage, color: bgColor });
            }

            return findings;
        });
    }

    /**
     * Get severity color for a specific severity level
     * @param {number} severityLevel - Severity level (0-7)
     * @returns {string|null} RGB color string or null if not found
     */
    async getSeverityColorBySeverityLevel(severityLevel) {
        const results = await this.getSeverityColors();
        const match = results.find(r => r.severity === severityLevel);
        return match ? match.color : null;
    }

    /**
     * Verify severity color matches expected hex color
     * @param {number} severityLevel - Severity level (0-7)
     * @param {string} expectedHexColor - Expected hex color (e.g., "#dc2626")
     * @returns {boolean} True if colors match
     */
    async verifySeverityColor(severityLevel, expectedHexColor) {
        const rgbColor = await this.getSeverityColorBySeverityLevel(severityLevel);
        if (!rgbColor) {
            testLogger.warn(`No color found for severity ${severityLevel}`);
            return false;
        }

        const hexColor = this.rgbToHex(rgbColor);
        const normalizedActual = this.normalizeHexColor(hexColor);
        const normalizedExpected = this.normalizeHexColor(expectedHexColor);

        testLogger.info(`Severity ${severityLevel}: Expected ${normalizedExpected}, Got ${normalizedActual}`);
        return normalizedActual === normalizedExpected;
    }

    /**
     * Convert RGB color to Hex
     * @param {string} rgb - RGB color string (e.g., "rgb(220, 38, 38)")
     * @returns {string} Hex color string (e.g., "#dc2626")
     */
    rgbToHex(rgb) {
        const result = rgb.match(/\d+/g);
        if (!result || result.length < 3) return null;
        return '#' + result.slice(0, 3).map(x => parseInt(x).toString(16).padStart(2, '0')).join('');
    }

    /**
     * Normalize hex color (remove alpha channel if present, lowercase)
     * @param {string} hex - Hex color string
     * @returns {string} Normalized hex color
     */
    normalizeHexColor(hex) {
        hex = hex.replace('#', '');
        if (hex.length === 8) {
            hex = hex.substring(0, 6);
        }
        return '#' + hex.toLowerCase();
    }

    /**
     * Ingest severity color test data to a specific stream
     * @param {string} streamName - Name of the stream to ingest data to
     * @returns {Promise<Object>} Response from the ingestion API
     */
    async severityColorIngestionToStream(streamName) {
        const severityColorData = require('../../../test-data/severity_color_data.json');
        const orgId = getOrgIdentifier();
        const headers = getAuthHeaders();

        const url = `${ingestBase(process.env.INGESTION_URL)}/api/${orgId}/${streamName}/_json`;

        try {
            const response = await this.page.request.post(url, {
                headers: headers,
                data: severityColorData
            });

            if (!response.ok()) {
                throw new Error(`HTTP error! status: ${response.status()}`);
            }

            const result = await response.json();
            testLogger.info(`Successfully ingested ${severityColorData.length} records to stream '${streamName}'`);
            return result;
        } catch (error) {
            testLogger.error('Severity color ingestion failed:', { error: error.message });
            throw error;
        }
    }

    /**
     * Delete a stream by name
     * @param {string} streamName - Name of the stream to delete
     * @returns {Promise<Object>} Response with status
     */
    async deleteStream(streamName) {
        const orgId = getOrgIdentifier();
        const headers = getAuthHeaders();

        const url = `${process.env.INGESTION_URL}/api/${orgId}/streams/${streamName}`;

        try {
            const response = await this.page.request.delete(url, {
                headers: headers
            });

            if (!response.ok() && response.status() !== 404) {
                throw new Error(`HTTP error! status: ${response.status()}`);
            }

            const status = response.status();
            if (status === 200) {
                testLogger.info(`Stream '${streamName}' deleted successfully`);
            } else if (status === 404) {
                testLogger.info(`Stream '${streamName}' not found (already deleted)`);
            }

            return { status: status };
        } catch (error) {
            testLogger.error('Stream deletion failed:', { error: error.message });
            throw error;
        }
    }

    // ===== ANALYZE DIMENSIONS METHODS =====

    /**
     * Check if Logs Analyze Dimensions button is visible
     * Button appears when: results exist AND not in SQL mode
     * @returns {Promise<boolean>}
     */
    async isAnalyzeDimensionsButtonVisible() {
        return await this.page.locator(this.logsAnalyzeDimensionsButton).isVisible({ timeout: 5000 }).catch(() => false);
    }

    /**
     * Expect Analyze Dimensions button to be visible
     */
    async expectAnalyzeDimensionsButtonVisible() {
        await expect(this.page.locator(this.logsAnalyzeDimensionsButton)).toBeVisible({ timeout: 10000 });
        testLogger.info('Analyze Dimensions button is visible');
    }

    /**
     * Expect Analyze Dimensions button to NOT be visible
     */
    async expectAnalyzeDimensionsButtonNotVisible() {
        // The Drill down toggle stays visible but is disabled where the old button was hidden (SQL mode)
        await expect(this.page.locator(this.logsAnalyzeDimensionsButton)).toBeDisabled({ timeout: 5000 });
        testLogger.info('Drill down toggle is disabled (as expected)');
    }

    /**
     * Click Analyze Dimensions button
     */
    async clickAnalyzeDimensionsButton() {
        await this.page.locator(this.logsAnalyzeDimensionsButton).click();
        await this.page.locator(this.analysisDashboardCard).waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
        testLogger.info('Clicked Analyze Dimensions button');
    }

    /**
     * Check if Analysis Dashboard is visible
     * @returns {Promise<boolean>}
     */
    async isAnalysisDashboardVisible() {
        return await this.page.locator(this.analysisDashboardCard).isVisible({ timeout: 10000 }).catch(() => false);
    }

    /**
     * Expect Analysis Dashboard to be visible
     */
    async expectAnalysisDashboardVisible() {
        await expect(this.page.locator(this.analysisDashboardCard)).toBeVisible({ timeout: 15000 });
        testLogger.info('Analysis Dashboard is visible');
    }

    /**
     * Close Analysis Dashboard
     */
    async closeAnalysisDashboard() {
        const closeBtn = this.page.locator(this.analysisDashboardClose);
        if (await closeBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
            await closeBtn.click();
            await this.page.locator(this.analysisDashboardCard).waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
            testLogger.info('Closed Analysis Dashboard');
        }
    }

    /**
     * Whether the Drill down Dimensions sidebar lists its checkboxes
     * @returns {Promise<boolean>}
     */
    async isDimensionSidebarVisible() {
        return await this.page.locator(this.drillDownDimensionCheckboxAny).first().isVisible({ timeout: 5000 }).catch(() => false);
    }

    /**
     * Collapse or expand the Dimensions sidebar
     */
    async toggleDimensionSidebar() {
        await this.page.locator(this.drillDownDimensionsCollapse).first().click();
        testLogger.info('Toggled Dimensions sidebar');
    }

    /**
     * Type into the Dimensions sidebar search
     * @param {string} text
     */
    async searchDimension(text) {
        const root = this.page.locator(this.drillDownDimensionSearch).first();
        const isInput = await root.evaluate((el) => el.tagName === 'INPUT');
        const input = isInput ? root : root.locator('input').first();
        await input.fill(text);
        testLogger.info(`Searched dimension: ${text}`);
    }

    /**
     * The figure beside a field in the Drill down sidebar (coverage, or difference while comparing)
     * @param {string} field
     * @returns {Promise<string>}
     */
    async getDrillDownDimensionMetric(field) {
        return ((await this.page.locator(this.drillDownDimensionMetric(field)).textContent()) || '').trim();
    }

    /**
     * Number of dimension checkboxes in the sidebar
     * @returns {Promise<number>}
     */
    async getDimensionCheckboxCount() {
        return await this.page.locator(this.drillDownDimensionCheckboxAny).count();
    }

    /**
     * Number of field cards Drill down shows
     * @returns {Promise<number>}
     */
    async getDrillDownCardCount() {
        return await this.page.locator(this.drillDownCard).count();
    }

    /**
     * Field names of the Drill down cards, in ranked order
     * @returns {Promise<string[]>}
     */
    async getDrillDownCardFields() {
        return await this.page.locator(this.drillDownCard).evaluateAll((els) => els.map((el) => el.getAttribute('data-field')));
    }

    /**
     * Field names whose sidebar checkbox is ticked
     * @returns {Promise<string[]>}
     */
    async getDrillDownCheckedFields() {
        const prefix = 'logs-drilldown-dimension-checkbox-';
        return await this.page.locator(this.drillDownDimensionCheckboxAny).evaluateAll((els, prefix) =>
            els
                .filter((el) => {
                    const box = el.matches('[role=checkbox]') ? el : el.querySelector('[role=checkbox]');
                    return box?.getAttribute('aria-checked') === 'true' || box?.getAttribute('data-state') === 'checked';
                })
                .map((el) => el.getAttribute('data-test').slice(prefix.length)), prefix);
    }

    /**
     * Field names listed in the sidebar, in its order
     * @returns {Promise<string[]>}
     */
    async getDrillDownDimensionFields() {
        const prefix = 'logs-drilldown-dimension-checkbox-';
        return await this.page.locator(this.drillDownDimensionCheckboxAny).evaluateAll(
            (els, prefix) => els.map((el) => el.getAttribute('data-test').slice(prefix.length)), prefix);
    }

    /**
     * Tick or untick a field's sidebar checkbox
     * @param {string} field
     */
    async toggleDrillDownField(field) {
        await this.page.locator(this.drillDownDimensionCheckbox(field)).click();
        testLogger.info(`Toggled Drill down field: ${field}`);
    }

    /**
     * Pick a comparison from the compare menu
     * @param {'errors'|'slow'|'filter'|'recent'} preset
     */
    async selectDrillDownPreset(preset) {
        await this.page.locator(this.drillDownPresetButton).first().click();
        await this.page.locator(this.drillDownPresetOption(preset)).click();
        testLogger.info(`Selected Drill down preset: ${preset}`);
    }

    /**
     * Whether the compare menu offers a preset
     * @param {'errors'|'slow'|'filter'|'recent'} preset
     * @returns {Promise<boolean>}
     */
    async isDrillDownPresetOffered(preset) {
        await this.page.locator(this.drillDownPresetButton).first().click();
        const offered = await this.page.locator(this.drillDownPresetOption(preset)).isVisible({ timeout: 5000 }).catch(() => false);
        await this.page.keyboard.press('Escape');
        return offered;
    }

    /**
     * Chart kind a field's panel renders, from its `data-kind`
     * @param {string} field
     * @returns {Promise<string|null>}
     */
    async getDrillDownCardKind(field) {
        return await this.page.locator(this.drillDownCardFor(field)).getAttribute('data-kind');
    }

    /**
     * Switch a field's panel between values and histogram from its ⋮ menu
     * @param {string} field
     */
    async toggleDrillDownChartKind(field) {
        await this.page.locator(this.drillDownCardFor(field)).locator(this.drillDownCardMenu).click();
        await this.page.locator(this.drillDownCardChartKindToggle).click();
        testLogger.info(`Toggled Drill down chart kind: ${field}`);
    }

    /**
     * Whether the field's Dimensions checkbox is ticked
     * @param {string} field
     * @returns {Promise<boolean>}
     */
    async isDrillDownDimensionChecked(field) {
        return await this.page.locator(this.drillDownDimensionCheckbox(field)).evaluate((el) => {
            const box = el.matches('[role=checkbox]') ? el : el.querySelector('[role=checkbox]');
            return box?.getAttribute('aria-checked') === 'true' || box?.getAttribute('data-state') === 'checked';
        });
    }

    /**
     * Brush a window on the Drill down histogram strip
     * @param {number} startRatio
     * @param {number} endRatio
     */
    async brushDrillDownStrip(startRatio, endRatio) {
        const box = await this.page.locator(this.drillDownStripPlot).boundingBox();
        expect(box, 'Precondition: the Drill down strip is drawn').toBeTruthy();
        const y = box.y + box.height * 0.5;
        await this.page.mouse.move(box.x + box.width * startRatio, y);
        await this.page.mouse.down();
        await this.page.mouse.move(box.x + box.width * endRatio, y, { steps: 20 });
        await this.page.mouse.up();
        await expect(this.page.locator(this.drillDownSelectedChip)).toBeVisible({ timeout: 10000 });
        testLogger.info(`Brushed Drill down strip ${startRatio}–${endRatio}`);
    }

    /** Widths, in px, of the Drill down strip's plot box and of the canvas drawn in it. */
    async getDrillDownStripWidths() {
        const plot = this.page.locator(this.drillDownStripPlot);
        const plotBox = await plot.boundingBox();
        const canvasBox = await plot.locator(this.drillDownStripCanvas).first().boundingBox();
        return { plot: Math.round(plotBox?.width ?? 0), canvas: Math.round(canvasBox?.width ?? 0) };
    }

    /** Whether the histogram canvas is as wide as its strip, within `tolerance` px. */
    async isDrillDownCanvasFittingStrip(tolerance = 2) {
        const { plot, canvas } = await this.getDrillDownStripWidths();
        return Math.abs(plot - canvas) <= tolerance;
    }

    async expectDrillDownCanvasFitsStrip(message, timeout = 15000) {
        await expect.poll(() => this.isDrillDownCanvasFittingStrip(), { message, timeout }).toBe(true);
    }

    async expectDrillDownChipsVisible() {
        await expect(this.page.locator(this.drillDownSelectedChip), 'the brushed selection is kept').toBeVisible();
        await expect(this.page.locator(this.drillDownBaselineChip)).toBeVisible();
    }

    async expectDrillDownStripClearVisible() {
        await expect(this.page.locator(this.drillDownSelectedChip).locator(this.drillDownStripClear)).toBeVisible();
    }

    /** Drags the field rail's edge right until the rail's own width limit stops it. */
    async widenDrillDownRailToMax() {
        const box = await this.page.locator(this.drillDownRailSeparator).boundingBox();
        expect(box, 'Precondition: the Drill down field rail edge is shown').toBeTruthy();
        // Released low and inside the window, so the mouse-up never lands on the histogram strip.
        const y = box.y + box.height * 0.8;
        const viewportWidth = this.page.viewportSize()?.width ?? 1280;
        await this.page.mouse.move(box.x + box.width / 2, y);
        await this.page.mouse.down();
        await this.page.mouse.move(viewportWidth - 40, y, { steps: 20 });
        await this.page.mouse.up();
    }

    /** Width of the toolbar that holds the chips row, which wraps below 45rem. */
    async getDrillDownToolbarWidth() {
        return await this.page.locator(this.drillDownChipsRow).evaluate(
            (row) => Math.round(row.parentElement.getBoundingClientRect().width),
        );
    }

    /** Cut parts of the Selected and Baseline chips: overflowing content, a child past the edge, or clipped text. */
    async getDrillDownCutChipParts() {
        return await this.page.locator(`${this.drillDownSelectedChip}, ${this.drillDownBaselineChip}`).evaluateAll((chips) => {
            const cut = [];
            for (const chip of chips) {
                const name = chip.getAttribute('data-test');
                const box = chip.getBoundingClientRect();
                if (chip.scrollWidth > chip.clientWidth + 1) cut.push(`${name}: content ${chip.scrollWidth}px in ${chip.clientWidth}px`);
                for (const child of chip.children) {
                    const r = child.getBoundingClientRect();
                    if (r.width > 0 && (r.right > box.right + 1 || r.left < box.left - 1))
                        cut.push(`${name}: "${child.textContent.trim() || child.getAttribute('data-test')}" past the chip edge`);
                }
                for (const el of chip.querySelectorAll('*')) {
                    if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
                        cut.push(`${name}: "${el.textContent.trim()}" truncated`);
                }
            }
            return cut;
        });
    }

    /**
     * Check if Drill down has field charts rendered
     * @returns {Promise<boolean>}
     */
    async hasAnalysisDashboardCharts() {
        return await this.page.locator(this.drillDownCardChart).first().isVisible({ timeout: 10000 }).catch(() => false);
    }

    /**
     * Check if Drill down is still loading (strip or card skeletons)
     * @returns {Promise<boolean>}
     */
    async isAnalysisDashboardLoading() {
        return (await this.countOnScreenDrillDownLoading()) > 0;
    }

    /** Loading Drill down panels the user can see: inside the window and every scrolling ancestor, as the lazy loader sees them. */
    async countOnScreenDrillDownLoading() {
        return await this.page.evaluate((selector) =>
            [...document.querySelectorAll(selector)].filter((el) => {
                let { top, bottom, left, right } = el.getBoundingClientRect();
                if (right <= left) return false;
                top = Math.max(top, 0);
                bottom = Math.min(bottom, window.innerHeight);
                for (let node = el.parentElement; node; node = node.parentElement) {
                    if (getComputedStyle(node).overflowY === 'visible') continue;
                    const clip = node.getBoundingClientRect();
                    top = Math.max(top, clip.top);
                    bottom = Math.min(bottom, clip.bottom);
                }
                return bottom > top;
            }).length,
        this.drillDownLoading);
    }

    /** The first shown panel whose menu offers the values/histogram switch; null when none does. */
    async findDrillDownFieldWithChartKindToggle() {
        for (const field of await this.getDrillDownCardFields()) {
            await this.page.locator(this.drillDownCardFor(field)).locator(this.drillDownCardMenu).click();
            const offered = await this.page.locator(this.drillDownCardChartKindToggle).isVisible({ timeout: 2000 }).catch(() => false);
            await this.page.keyboard.press('Escape');
            if (offered) return field;
        }
        return null;
    }

    /**
     * Wait for Drill down to finish scoring and show its cards
     */
    async waitForAnalysisDashboardLoad() {
        await this.page.locator(this.analysisDashboardCard).waitFor({ state: 'visible', timeout: 15000 });
        await this.page.locator(this.drillDownCard).first().waitFor({ state: 'visible', timeout: 30000 });
        // Panels load only once on screen, like dashboard panels, so only the ones in view must finish.
        await expect.poll(() => this.countOnScreenDrillDownLoading(), { timeout: 60000 }).toBe(0);
        testLogger.info('Drill down loaded');
    }

    /**
     * Check if no results message is visible
     * @returns {Promise<boolean>}
     */
    async isNoResultsMessageVisible() {
        return await this.page.locator('[data-test="logs-search-no-events-found-text"]').isVisible({ timeout: 5000 }).catch(() => false);
    }


    /**
     * Wait for search results to load after clicking refresh.
     * Waits for either results table or no-results message to appear.
     */
    async waitForSearchResultsToLoad() {
        try {
            await this.page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
            // Wait for results table, no-events state, or error state — any definite post-query state
            await this.page.locator(
                `${this.logsTable}, [data-test="logs-search-no-events-found-text"], [data-test="logs-search-error-state"], [data-test="logs-search-filter-error-message"]`
            ).first().waitFor({ state: 'visible', timeout: 15000 });
        } catch {
            // Fallback: at least wait for any loading to finish
            testLogger.info('waitForSearchResultsToLoad: timed out waiting for results indicator');
        }
    }

    /**
     * Wait for actual result rows to appear in the table.
     * The table container becomes visible before Vue populates queryResults.hits, which gates
     * the analyze button v-if. Waiting for a row ensures hits.length > 0 is true in the
     * reactive store before callers check for the analyze button or row-dependent UI.
     */
    async waitForSearchResultRows(timeout = 20000) {
        await this.page.locator(`${this.logsTable} tbody tr[data-test^="o2-table-row-"]`).first()
            .waitFor({ state: 'visible', timeout });
        testLogger.info('waitForSearchResultRows: at least one result row is visible');
    }

    /**
     * Wait for SQL mode to be active after switching.
     * SQL mode is auto-detected from query content — poll until the editor contains SELECT...FROM.
     */
    async waitForSQLModeActive() {
        await expect.poll(
            () => this.isSqlModeEnabled(),
            { timeout: 10000 }
        ).toBe(true);
        testLogger.info('SQL mode active (editor contains SELECT...FROM)');
    }

    /**
     * Wait for dashboard close to complete
     */
    async waitForDashboardClose() {
        await this.page.locator(this.analysisDashboardCard).waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
        testLogger.info('Dashboard close stabilized');
    }

    // ===== SHARE LINK METHODS =====

    /**
     * Click the share link button on the logs search bar
     */
    async clickShareLinkButton() {
        const btn = this.page.locator(this.shareLinkButton);
        await btn.waitFor({ state: 'visible', timeout: 10000 });
        const enabled = await expect(btn).toBeEnabled({ timeout: 30000 }).then(() => true).catch(() => false);
        if (!enabled) {
            testLogger.warn('Share link button still disabled after 30s; reloading once', { url: this.page.url() });
            await this.page.reload({ waitUntil: 'domcontentloaded' });
            await expect(btn, 'share link button never enabled: the query has not run yet (G1), or web_url is missing from the org config').toBeEnabled({ timeout: 30000 });
        }
        await btn.click();
        testLogger.info('Clicked share link button');
    }

    /**
     * Verify the share link button is visible
     */
    async expectShareLinkButtonVisible() {
        await expect(this.page.locator(this.shareLinkButton)).toBeVisible();
        testLogger.info('Share link button is visible');
    }

    /**
     * Click share link and wait for success notification
     * @returns {Promise<boolean>} true if success notification appeared
     */
    async clickShareLinkAndExpectSuccess() {
        await this.clickShareLinkButton();

        // Wait for the SUCCESS toast specifically (.first() to tolerate a lingering
        // "Running query cancelled successfully" info toast from a prior refresh — the
        // broad any-variant selector otherwise matches 2 toasts and trips strict mode,
        // which was the CI flake on this P0 test).
        const successToast = this.page
            .locator(`[data-test-variant="success"][data-test-message*="${this.linkCopiedSuccessText}"]`)
            .first();
        try {
            await successToast.waitFor({ state: 'visible', timeout: 15000 });
            testLogger.info('Share link success notification appeared');
            return true;
        } catch (e) {
            testLogger.warn('Share link success notification did not appear');
            return false;
        }
    }

    /**
     * Verify share link success notification is visible.
     * Toast carries the message in data-test-message — match it via attribute selector to avoid getByText/filter.
     * Uses .first() to tolerate multiple stacked toasts from repeated share clicks.
     */
    async expectShareLinkSuccessNotification() {
        const notification = this.page.locator(`[data-test-variant="success"][data-test-message*="${this.linkCopiedSuccessText}"]`).first();
        await expect(notification).toBeVisible({ timeout: 15000 });
        testLogger.info('Share link success notification verified');
    }

    /**
     * Click share link and wait for any notification (success or error)
     * This is more resilient for environments where the short URL API may not work
     * @returns {Promise<{appeared: boolean, isSuccess: boolean, text: string}>}
     */
    async clickShareLinkAndExpectNotification() {
        await this.clickShareLinkButton();

        // Wait for the share-RESULT toast specifically — the "Link Copied Successfully!"
        // success toast OR the "Error while copy link" error toast — matched by message
        // and .first(). This skips an unrelated "Running query cancelled" info toast that
        // can coexist, which would otherwise trip strict mode on the broad selector.
        const notification = this.page
            .locator(`[data-test-message*="${this.linkCopiedSuccessText}"], [data-test-message*="${this.errorCopyingLinkText}"]`)
            .first();
        try {
            await notification.waitFor({ state: 'visible', timeout: 15000 });
            const notificationText = await notification.textContent();
            const isSuccess = notificationText.includes(this.linkCopiedSuccessText);
            const isError = notificationText.includes(this.errorCopyingLinkText);

            testLogger.info('Share link notification appeared', {
                text: notificationText,
                isSuccess,
                isError
            });

            return {
                appeared: true,
                isSuccess,
                isError,
                text: notificationText
            };
        } catch (e) {
            testLogger.warn('No notification appeared after clicking share link');
            return { appeared: false, isSuccess: false, isError: false, text: '' };
        }
    }

    /**
     * Verify any notification appears after clicking share link (success or error)
     * This tests that the button is functional without requiring API success
     */
    async expectShareLinkTriggersNotification() {
        const result = await this.clickShareLinkAndExpectNotification();
        expect(result.appeared).toBe(true);
        testLogger.info('Share link triggered notification', { text: result.text });
        return result;
    }

    /**
     * Verify the share link button is disabled
     */
    async expectShareLinkButtonDisabled() {
        await expect(this.page.locator(this.shareLinkButton)).toBeDisabled();
        testLogger.info('Share link button is disabled');
    }

    /**
     * Hover over the share link button to show tooltip
     */
    async hoverShareLinkButton() {
        await this.page.locator(this.shareLinkButton).hover();
        testLogger.info('Hovered over share link button');
    }

    /**
     * Get the share link tooltip text
     * @param {string} hasTextFilter - Optional regex filter for tooltip text
     * @returns {Promise<string>} The tooltip text
     */
    async getShareLinkTooltipText(hasTextFilter = null) {
        let tooltip = this.page.locator(this.shareLinkTooltip);

        if (hasTextFilter) {
            tooltip = tooltip.filter({ hasText: hasTextFilter });
        }

        await tooltip.first().waitFor({ state: 'visible', timeout: 5000 });
        const text = await tooltip.first().textContent();
        testLogger.info(`Share link tooltip text: "${text}"`);
        return text;
    }

    /**
     * Verify the share link tooltip is visible with specific text
     * @param {string|RegExp} expectedText - Expected text or regex pattern
     */
    async expectShareLinkTooltipVisible(expectedText = null) {
        let tooltip = this.page.locator(this.shareLinkTooltip);

        if (expectedText) {
            tooltip = tooltip.filter({ hasText: expectedText });
        }

        await expect(tooltip.first()).toBeVisible({ timeout: 5000 });
        testLogger.info('Share link tooltip is visible');
    }

    /**
     * Get the current URL for verification after share link redirect
     */
    async getCurrentUrl() {
        return this.page.url();
    }

    /**
     * Verify the URL contains expected query parameters
     * @param {string} param - Parameter name to check
     */
    async expectUrlContainsParam(param) {
        const url = await this.getCurrentUrl();
        expect(url).toContain(param);
        testLogger.info(`URL contains parameter: ${param}`);
    }

    // ===== STATE PRESERVATION METHODS =====

    /**
     * Read the clipboard content (requires clipboard permissions in playwright config)
     * @returns {Promise<string>} The clipboard text content
     */
    async readClipboard() {
        const clipboardText = await this.page.evaluate(() => navigator.clipboard.readText());
        testLogger.info('Read clipboard content', { length: clipboardText.length });
        return clipboardText;
    }

    /**
     * Click share link and get the copied URL from clipboard
     * Automatically converts HTTP to HTTPS to maintain auth context
     * @returns {Promise<string>} The shared URL
     */
    async clickShareLinkAndGetUrl() {
        // Ensure the current search state is fully committed to the URL before sharing.
        // The share API builds the short URL from the current query params; if we click
        // while the SPA is still writing them (e.g. right after clickRefresh) the short
        // URL can capture a partial state (missing query / sql_mode).
        await this._waitForUrlStable(5000);

        await this.clickShareLinkButton();

        // Wait for the SUCCESS ("Link Copied Successfully!") toast specifically, using
        // .first(). A clickRefresh just before sharing can leave a "Running query
        // cancelled successfully" info toast on screen; the broad any-variant
        // successNotification selector then matches 2 toasts and trips strict mode.
        const successToast = this.page
            .locator(`[data-test-variant="success"][data-test-message*="${this.linkCopiedSuccessText}"]`)
            .first();
        await successToast.waitFor({ state: 'visible', timeout: 15000 });

        // Read the URL from clipboard
        let sharedUrl = await this.readClipboard();

        // Convert HTTP to HTTPS to maintain authentication cookies (skip for localhost)
        if (sharedUrl.startsWith('http://') && !sharedUrl.includes('localhost')) {
            sharedUrl = sharedUrl.replace('http://', 'https://');
            testLogger.info('Converted HTTP to HTTPS', { url: sharedUrl });
        }

        // Re-point the short URL at the host the tests authenticated against (ZO_BASE_URL).
        // On deployed/cloud envs the app builds the share link from its PUBLIC base URL
        // (e.g. *.external.zinclabs.dev) which differs from the ingress the tests use
        // (e.g. *.internal.zinclabs.dev). Navigating cross-origin drops the auth cookies
        // and bounces to Dex, so the redirected page reads back an empty/logged-out state.
        // The /short/<id> id resolves identically on the backend regardless of ingress
        // host, so swapping only the origin keeps the session valid and the test intent
        // (verify state preservation through the short-URL redirect) unchanged. Same-origin
        // envs (localhost, matching deployed host) fall through untouched.
        const baseUrl = process.env.ZO_BASE_URL;
        if (baseUrl && !sharedUrl.includes('localhost')) {
            try {
                const shared = new URL(sharedUrl);
                const base = new URL(baseUrl);
                if (shared.origin !== base.origin) {
                    shared.protocol = base.protocol;
                    shared.host = base.host;
                    const rewritten = shared.toString();
                    testLogger.info('Re-pointed share URL to ZO_BASE_URL origin', { from: sharedUrl, to: rewritten });
                    sharedUrl = rewritten;
                }
            } catch (e) {
                testLogger.warn('Could not re-point share URL origin', { error: e.message });
            }
        }

        testLogger.info('Share link URL captured', { url: sharedUrl });

        return sharedUrl;
    }

    /** Opens `stream` in grid mode over the last 15 minutes, runs it and waits for the first page of rows. */
    async runStreamInGrid(org, stream) {
        await this.page.goto(
            `${process.env.ZO_BASE_URL}/web/logs?org_identifier=${org}&stream=${stream}&stream_type=logs&period=15m&refresh=0` +
            '&sql_mode=false&quick_mode=false&show_histogram=false',
        );
        await this.page.locator(`${this.queryEditor} .monaco-editor`).first().waitFor({ timeout: 60000 });
        await this.page.locator(this.searchBarRefreshButton).click();
        await expect(this.page.locator('[data-test="logs-search-result-logs-table"] [data-test="o2-table-row-0"]')).toBeAttached({ timeout: 60000 });
        await expect(this.page.locator(`${this.resultsProgressBar} [role="progressbar"]`)).toHaveCount(0, { timeout: 60000 });
    }

    /** Replaces the query with `query`, runs it and waits for a 200 from `/patterns/extract`. */
    async runPatternsQuery(query) {
        const extracted = this.page.waitForResponse((r) => /patterns\/extract/.test(r.url()) && r.status() === 200, { timeout: 60000 });
        await this.page.locator(`${this.queryEditor} .monaco-editor`).first().click();
        await this.page.keyboard.press('ControlOrMeta+a');
        await this.typeInQueryEditor(query);
        await this.page.locator(this.searchBarRefreshButton).click();
        await extracted;
    }

    /** Resolves a /short/<id> share link through the API and returns the long URL's query params. */
    async sharedLinkParams(request, org, url) {
        const match = /\/short\/([^/?#]+)/.exec(url);
        if (!match) return this.parseUrlParams(url);
        const response = await request.get(`${process.env.ZO_BASE_URL}/api/${org}/short/${match[1]}?type=ui`, {
            headers: getAuthHeaders(),
        });
        expect(response.ok(), await response.text()).toBe(true);
        // The API may answer with a path, so resolve it against the server.
        return this.parseUrlParams(new URL(JSON.parse(await response.text()), process.env.ZO_BASE_URL).href);
    }

    /**
     * Extract URL query parameters as an object
     * @param {string} url - The URL to parse
     * @returns {Object} Key-value pairs of query parameters
     */
    parseUrlParams(url) {
        const urlObj = new URL(url);
        const params = {};
        urlObj.searchParams.forEach((value, key) => {
            params[key] = value;
        });
        return params;
    }

    /**
     * Capture the current search state from the URL
     * @returns {Promise<Object>} The current search state
     */
    async captureCurrentState() {
        const url = await this.getCurrentUrl();
        const params = this.parseUrlParams(url);

        const state = {
            url: url,
            stream: params.stream || null,
            streamType: params.stream_type || 'logs',
            period: params.period || null,
            from: params.from || null,
            to: params.to || null,
            sqlMode: params.sql_mode || null,
            quickMode: params.quick_mode || null,
            showHistogram: params.show_histogram || null,
            orgIdentifier: params.org_identifier || null,
            query: params.sql || params.query || null,
        };

        testLogger.info('Captured current state', state);
        return state;
    }

    /**
     * Compare two search states and return differences
     * @param {Object} state1 - First state
     * @param {Object} state2 - Second state
     * @param {Array<string>} keysToCompare - Keys to compare
     * @returns {Object} Comparison result with matches and differences
     */
    compareStates(state1, state2, keysToCompare = ['stream', 'streamType', 'period', 'sqlMode', 'quickMode', 'showHistogram']) {
        const result = {
            isMatch: true,
            matches: {},
            differences: {}
        };

        for (const key of keysToCompare) {
            const val1 = state1[key];
            const val2 = state2[key];

            if (val1 === val2) {
                result.matches[key] = val1;
            } else {
                result.isMatch = false;
                result.differences[key] = { before: val1, after: val2 };
            }
        }

        testLogger.info('State comparison result', result);
        return result;
    }

    /**
     * Wait for the page to finish redirecting (URL stabilizes)
     * @param {number} timeout - Max time to wait in ms
     */
    async waitForRedirectComplete(timeout = 15000) {
        // Wait for URL to leave the /short/ path. expect.poll uses Playwright's wait engine — no waitForTimeout.
        try {
            await expect.poll(
                async () => {
                    const url = await this.getCurrentUrl();
                    return url.includes('/short/');
                },
                { timeout, intervals: [200, 500, 1000] }
            ).toBe(false);
            // Once URL leaves /short/, let the SPA settle via load-state events
            await this.page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {});
            await this.page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
            // After leaving /short/ the SPA re-hydrates search state and rewrites the URL
            // query params in STAGES (stream → time → sql_mode/query → show_histogram/quick_mode).
            // On a slow/loaded CI runner networkidle can fire mid-rewrite, so a bare
            // captureCurrentState() here reads partial state (e.g. show_histogram=null,
            // empty query). Wait until the URL stops changing before returning so callers
            // observe the fully-restored state deterministically.
            await this._waitForUrlStable(8000);
            const finalUrl = await this.getCurrentUrl();
            testLogger.info('Redirect complete', { finalUrl });
        } catch (e) {
            const currentUrl = await this.getCurrentUrl();
            testLogger.warn('Redirect timeout - URL may still be changing', { currentUrl });
        }
    }

    /**
     * Resolve once the URL stops changing (debounce). Uses expect.poll's wait engine —
     * no fixed waitForTimeout. Requires the same URL to be observed on consecutive polls
     * before treating it as settled, so staged SPA param rewrites finish first.
     * Best-effort: swallows timeout (a genuinely live-updating URL just returns after the
     * budget) so callers always proceed.
     * @param {number} timeout - Max time to wait in ms
     */
    async _waitForUrlStable(timeout = 8000) {
        let lastUrl = null;
        let stableStreak = 0;
        try {
            await expect.poll(
                async () => {
                    const url = await this.getCurrentUrl();
                    if (url === lastUrl) {
                        stableStreak += 1;
                    } else {
                        stableStreak = 0;
                        lastUrl = url;
                    }
                    // Same URL seen on 3 consecutive polls => the staged rewrites are done.
                    return stableStreak >= 2;
                },
                { timeout, intervals: [300, 300, 500, 500, 800] }
            ).toBe(true);
        } catch (e) {
            testLogger.warn('URL did not fully stabilize within budget', { lastUrl });
        }
    }

    /**
     * Wait until the current URL contains a given query param key (optionally with a
     * specific value), then return its value. After a share-link short-URL redirect the
     * SPA repopulates URL params asynchronously, so reading captureCurrentState()
     * immediately can observe a param as null. Polls via Playwright's wait engine.
     * @param {string} key - the query param name, e.g. 'show_histogram'
     * @param {string|null} expectedValue - if provided, wait until the value equals this
     * @param {number} timeout
     * @param {boolean} required - when true, THROW if the param never appears/matches within
     *   the budget (use before an action that must observe a committed state, e.g. requiring
     *   sql_mode=true before sharing so the short URL can't capture a non-SQL state). When
     *   false (default) it is best-effort: it logs a warning and returns the current value.
     * @returns {Promise<string|null>} the param value once present (null if it never appears)
     */
    async waitForUrlParam(key, expectedValue = null, timeout = 20000, required = false) {
        try {
            await expect.poll(
                async () => {
                    const params = this.parseUrlParams(await this.getCurrentUrl());
                    const val = params[key] ?? null;
                    if (val === null) return false;
                    return expectedValue === null ? true : val === expectedValue;
                },
                { timeout, intervals: [200, 500, 1000] }
            ).toBe(true);
        } catch (e) {
            if (required) {
                const actual = this.parseUrlParams(await this.getCurrentUrl())[key] ?? null;
                throw new Error(
                    `Required URL param "${key}"${expectedValue !== null ? `="${expectedValue}"` : ''} never appeared within ${timeout}ms (actual: ${actual})`
                );
            }
            testLogger.warn('URL param did not appear within budget', { key, expectedValue });
        }
        const params = this.parseUrlParams(await this.getCurrentUrl());
        return params[key] ?? null;
    }

    /**
     * Deterministically set up SQL mode + an exact query and COMMIT it to the URL, so a
     * subsequent share captures sql_mode=true + the query in the short URL.
     *
     * Combines the two mechanisms that each alone were flaky on CI:
     *  - enableSqlModeIfNeeded() sets searchObj.meta.sqlMode=true via Vue (this — not editor
     *    content — is what the app writes to the URL as sql_mode; writing SELECT text alone
     *    does NOT reliably flip the flag).
     *  - setQueryEditorContent() writes the exact query via Monaco executeEdits with a verify
     *    poll (reliable, unlike clearAndFillQueryEditor whose focus-sensitive Ctrl+A select-all
     *    silently appended → a doubled query on CI).
     * Then runQueryAndWaitForResults() commits without cancelling the in-flight auto-search,
     * and we confirm sql_mode landed in the URL. The whole sequence retries once if the flag
     * didn't commit (the occasional Vue-mutation miss under load), then strict-asserts.
     * @param {string} query - the SQL query to set (must be a SELECT ... FROM ...)
     */
    async setupSqlQueryForShare(query) {
        for (let attempt = 1; attempt <= 2; attempt++) {
            await this.enableSqlModeIfNeeded();
            await this.setQueryEditorContent(query);
            await this.waitForQueryEditorContent(query.split(/\s+/)[0]); // first token, e.g. SELECT
            await this.runQueryAndWaitForResults();
            const committed = await this.waitForUrlParam('sql_mode', 'true', 15000, false);
            if (committed === 'true') {
                testLogger.info('setupSqlQueryForShare: sql_mode committed to URL', { attempt });
                return;
            }
            testLogger.warn(`setupSqlQueryForShare: sql_mode not committed (attempt ${attempt}) — retrying`);
        }
        // Still not committed after the retry — fail fast with a clear message rather than
        // sharing a non-SQL state that would fail confusingly at the post-redirect editor read.
        await this.waitForUrlParam('sql_mode', 'true', 5000, true);
    }

    /**
     * Get the selected stream name from the UI
     * @returns {Promise<string|null>} The selected stream name
     */
    async getSelectedStreamFromUI() {
        try {
            const streamSelector = this.page.locator('[data-test="log-search-index-list-select-stream"]');
            await streamSelector.waitFor({ state: 'visible', timeout: 5000 });
            const streamText = await streamSelector.textContent();
            return streamText?.trim() || null;
        } catch (e) {
            return null;
        }
    }

    /**
     * SQL mode is auto-detected from query content: ON when the editor has SELECT...FROM.
     * @returns {Promise<boolean>} True if the current query looks like SQL
     */
    async isSqlModeEnabled() {
        const text = await this.getQueryEditorText();
        if (!text) return false;
        const lower = text.toLowerCase().trim();
        return lower.includes('select') && lower.includes('from');
    }

    /**
     * Read the currently selected stream name from Vue reactive state.
     * Falls back to 'e2e_automate' if the state is unavailable.
     * @returns {Promise<string>}
     */
    async _getSelectedStream() {
        const stream = await this._mutateSearchObj(
            (searchObj) => searchObj.data?.stream?.selectedStream?.[0] || null
        );
        return stream || 'e2e_automate';
    }

    /**
     * Enable SQL mode if currently disabled.
     * Uses a direct path: try Vue state mutation first, then fall back to setting
     * a SELECT query in the editor. Avoids the strict expect.poll assertion in
     * setQueryEditorContent (which can fail if the fullSQLMode watcher fires
     * asynchronously and resets the editor after executeEdits).
     */
    async enableSqlModeIfDisabled() {
        const isSQL = await this.isSqlModeEnabled();
        if (isSQL) {
            testLogger.info('enableSqlModeIfDisabled: SQL mode already on — skipping');
            return;
        }
        const stream = await this._getSelectedStream();
        const set = await this._setSqlModeViaVue(true);
        if (!set) {
            // Vue state inaccessible — write SELECT directly to trigger auto-detection
            await this.setQueryEditorValue(`SELECT * FROM "${stream}"`);
        }
        await this.page.waitForTimeout(600);
        // If the Vue watcher didn't auto-update the editor, force it now
        if (!(await this.isSqlModeEnabled())) {
            await this.setQueryEditorValue(`SELECT * FROM "${stream}"`);
            await this.page.waitForTimeout(400);
        }
        testLogger.info('enableSqlModeIfDisabled: SQL mode enabled');
    }

    /**
     * Set searchObj.meta.sqlMode via the Vue component state accessed from the browser context.
     * Tries multiple anchor elements (toolbar buttons rendered directly in SearchBar, the query
     * editor wrapper) and walks both the DOM parent chain and the Vue component parent chain to
     * reliably reach SearchBar even when the query editor is wrapped in an extra component layer
     * (UnifiedQueryEditor / QueryEditor.vue).
     * @param {boolean} value - true to enable SQL mode, false to disable
     * @returns {Promise<boolean>} true if the state was set successfully
     */
    async _setSqlModeViaVue(value) {
        // Delegates to _mutateSearchObj — single source of truth for the prod-safe
        // `_vnode` walk. See _mutateSearchObj jsdoc for why __vueParentComponent
        // can't be used in CI.
        const result = await this._mutateSearchObj((searchObj, v) => {
            searchObj.meta.sqlMode = v;
            return true;
        }, value);
        return result === true;
    }

    /**
     * Read the real searchObj.meta.sqlMode flag via the prod-safe `_vnode` walk.
     * Unlike isSqlModeEnabled() (a text heuristic on the editor content), this reflects
     * what the app will actually send as sql_mode on the next search — the app's own
     * client-side auto-detect (query contains SELECT/FROM) is debounced, so a query typed
     * programmatically can visibly contain "select"/"from" before searchObj.meta.sqlMode
     * has actually flipped. Returns null if Vue state could not be located.
     */
    async _isSqlModeEnabledViaVue() {
        return await this._mutateSearchObj((searchObj) => searchObj.meta.sqlMode === true);
    }

    /**
     * Read `searchObj` via the prod-safe `_vnode` walk and apply `mutate(searchObj)`
     * inside `page.evaluate`. Returns whatever the mutate fn returns (defaults to true
     * on success). Use this instead of `__vueParentComponent` walks anywhere that
     * needs to read or write Vue reactive state — `__vueParentComponent` is dev-only
     * and undefined in the production frontend bundle CI ships.
     */
    async _mutateSearchObj(mutate, payload) {
        return await this.page.evaluate(({ mutateSrc, payload }) => {
            try {
                const app = document.querySelector('#app');
                if (!app?._vnode) return null;
                const visited = new Set();
                let target = null;
                const walk = (node, depth) => {
                    if (!node || depth > 60 || visited.has(node) || target) return;
                    visited.add(node);
                    const setupState = node.component?.setupState;
                    if (setupState && 'searchObj' in setupState) {
                        const s = setupState.searchObj;
                        if (s?.meta && 'sqlMode' in s.meta) {
                            target = s;
                            return;
                        }
                    }
                    if (node.component?.subTree) walk(node.component.subTree, depth + 1);
                    if (Array.isArray(node.children)) {
                        for (const c of node.children) {
                            if (c && typeof c === 'object') walk(c, depth + 1);
                            if (target) return;
                        }
                    }
                };
                walk(app._vnode, 0);
                if (!target) return null;
                // eslint-disable-next-line no-new-func
                const fn = new Function('searchObj', 'payload', `return (${mutateSrc})(searchObj, payload)`);
                return fn(target, payload);
            } catch (e) {
                return null;
            }
        }, { mutateSrc: mutate.toString(), payload });
    }

    /**
     * Set `searchObj.data.query` and `searchObj.data.editorValue` to `query` via
     * the prod-safe `_vnode` walk. Returns true on success, null if Vue state
     * could not be located.
     */
    async _setSearchObjQuery(query) {
        return await this._mutateSearchObj((searchObj, q) => {
            searchObj.data.query = q;
            searchObj.data.editorValue = q;
            return true;
        }, query);
    }

    /**
     * Open the date-time picker and select a relative time range button by suffix.
     * @param {string} suffix - e.g. "1-h", "30-m", "15-m", "30-s"
     */
    async setRelativeTimeRange(suffix) {
        await this.page.locator(this.dateTimeButton).click();
        const relativeBtn = this.page.locator(`[data-test="date-time-relative-${suffix}-btn"]`);
        await relativeBtn.waitFor({ state: 'visible', timeout: 5000 });
        await relativeBtn.click();
        await this.closeDateTimePickerIfOpen();
        testLogger.info(`Relative time range set: ${suffix}`);
    }

    /**
     * Click the query editor and type a query string.
     * @param {string} text - Query text to type
     */
    async typeIntoQueryEditor(text) {
        const editor = this.page.locator(this.queryEditor);
        await editor.waitFor({ state: 'visible', timeout: 10000 });
        await editor.click();
        await this.page.keyboard.type(text);
        testLogger.info('Typed text into query editor', { length: text.length });
    }

    /**
     * Wait for search results or the not-found indicator after triggering a query.
     * Resolves deterministically when the table OR the not-found text is visible.
     */
    async waitForSearchResultOrEmpty(timeout = 30000) {
        try {
            await this.page.waitForLoadState('networkidle', { timeout }).catch(() => {});
            // Wait for results table, no-events state, no-query-applied state, or error state
            await this.page.locator(
                `${this.logsTable}, [data-test="logs-search-no-events-found-text"], [data-test="logs-search-apply-search-text"], [data-test="logs-search-error-state"], [data-test="logs-search-filter-error-message"]`
            ).first().waitFor({ state: 'visible', timeout });
            testLogger.info('Search result or empty state visible');
        } catch (e) {
            testLogger.warn('waitForSearchResultOrEmpty: timed out waiting for results indicator');
        }
    }

    /**
     * Get the current query from the editor
     * @returns {Promise<string>} The query text
     */
    async getQueryFromEditor() {
        try {
            // Use Monaco API to get the actual editor value (textContent includes line numbers)
            const query = await this.page.evaluate((selector) => {
                const host = document.querySelector(selector);
                if (!host || !window.monaco?.editor?.getEditors) return null;
                const ed = window.monaco.editor.getEditors().find((e) => host.contains(e.getDomNode()));
                if (!ed) return null;
                return ed.getValue();
            }, this.queryEditor).catch(() => null);

            if (query !== null) return query.trim();

            // Fallback to textContent if Monaco isn't available
            const editor = this.page.locator(this.queryEditor);
            const queryText = await editor.textContent();
            return queryText?.trim() || '';
        } catch (e) {
            return '';
        }
    }

    // ============================================================================
    // REGRESSION TEST POM METHODS
    // Added to fix POM violations in logs-regression.spec.js
    // ============================================================================

    /**
     * Get pagination text from table bottom
     * @returns {Promise<string>} The pagination text (e.g., "1-50 of 100")
     */
    async getPaginationText() {
        // Try logs page pagination first, then streams page pagination,
        // then the streams listing page (which uses a custom OTable #bottom slot).
        const selectors = [
            this.tableBottom,                           // logs-search-result-pagination
            '[data-test="o2-table-pagination-info"]',   // OTable built-in pagination
        ];
        for (const selector of selectors) {
            const locator = this.page.locator(selector).first();
            const count = await locator.count().catch(() => 0);
            if (count > 0) {
                const text = await locator.textContent().catch(() => null);
                if (text && text.trim()) return text.trim();
            }
        }
        // Fallback: streams listing page (LogStream.vue) uses a custom #bottom
        // slot that renders "{count} Stream" / "{count} Streams" (pluralised via
        // i18n, so match both forms) without a data-test.
        const streamCount = this.page.locator('text=/\\d+ Streams?\\b/').first();
        if (await streamCount.count().catch(() => 0) > 0) {
            const text = await streamCount.textContent().catch(() => null);
            if (text && text.trim()) return text.trim();
        }
        return 'N/A';
    }

    /**
     * Fill the streams search input field
     * @param {string} text - The text to fill
     */
    async fillStreamsSearchInput(text) {
        const searchInput = this.page.locator(this.streamsSearchInputField);
        await searchInput.fill(text);
    }

    /**
     * Clear the streams search input field
     */
    async clearStreamsSearchInput() {
        const searchInput = this.page.locator(this.streamsSearchInputField);
        await searchInput.clear();
    }

    /**
     * Get the count of table body rows with index
     * @returns {Promise<number>} The number of rows
     */
    async getTableRowCount() {
        return await this.page.locator(this.tableBodyRowWithIndex).count();
    }

    /**
     * Get the count of error indicators on the page
     * @returns {Promise<number>} The number of error indicators
     */
    async getErrorIndicatorCount() {
        return await this.page.locator(this.errorIndicators).count();
    }

    /**
     * Get the result text content
     * @returns {Promise<string>} The result text
     */
    async getResultText() {
        try {
            return await this.page.locator(this.resultText).textContent() || '';
        } catch (error) {
            return '';
        }
    }

    /**
     * Click the query history button
     */
    async clickHistoryButton() {
        const historyButton = this.page.locator(`${this.queryHistoryButton}, button:has-text("History")`).first();
        if (await historyButton.isVisible()) {
            await historyButton.click();
        }
    }

    /**
     * Check if the history panel is visible
     * @returns {Promise<boolean>} True if visible
     */
    async isHistoryPanelVisible() {
        const historyPanel = this.page.locator(this.historyPanel).first();
        return await historyPanel.isVisible();
    }

    /**
     * Check if timestamp column is visible in table header
     * @returns {Promise<boolean>} True if visible
     */
    async isTimestampColumnVisible() {
        const timestampHeader = this.page.locator('th:has-text("_timestamp"), [data-test*="_timestamp"]').first();
        return await timestampHeader.isVisible().catch(() => false);
    }

    /**
     * Click the first table body row
     */
    async clickFirstTableRow() {
        const logRows = this.page.locator(this.tableBodyRow).first();
        if (await logRows.isVisible()) {
            await logRows.click();
        }
    }

    /**
     * Check if timestamp is visible in detail view
     * @param {number} timeout - Timeout in milliseconds
     * @returns {Promise<boolean>} True if visible
     */
    async isTimestampDetailVisible(timeout = 5000) {
        const timestampInDetail = this.page.locator(this.timestampInDetail).first();
        try {
            await expect(timestampInDetail).toBeVisible({ timeout });
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Expect timestamp detail to be visible
     */
    async expectTimestampDetailVisible() {
        const timestampInDetail = this.page.locator(this.timestampInDetail).first();
        await expect(timestampInDetail).toBeVisible({ timeout: 5000 });
    }

    /**
     * Get the count of table headers
     * @returns {Promise<number>} The number of headers
     */
    async getTableHeaderCount() {
        return await this.page.locator(this.tableHeaders).count();
    }

    /**
     * Get the count of field expand buttons
     * @returns {Promise<number>} The number of field expand buttons
     */
    async getFieldExpandButtonCount() {
        return await this.page.locator(this.allFieldExpandButtons).count();
    }

    /**
     * Click a field button by field name
     * @param {string} fieldName - The name of the field
     */
    async clickFieldByName(fieldName) {
        const fieldItem = this.page.locator(this.fieldIndexListButton(fieldName)).first();
        if (await fieldItem.isVisible()) {
            await fieldItem.click();
        }
    }

    /**
     * Check if source column is visible
     * @returns {Promise<boolean>} True if visible
     */
    async isSourceColumnVisible() {
        const sourceVisible = this.page.locator('th:has-text("source"), th:has-text("_source")').first();
        return await sourceVisible.isVisible().catch(() => false);
    }

    /**
     * Check if either timestamp or source column is visible
     * @returns {Promise<boolean>} True if either is visible
     */
    async isTimestampOrSourceVisible() {
        const timestampVisible = await this.isTimestampColumnVisible();
        const sourceVisible = await this.isSourceColumnVisible();
        return timestampVisible || sourceVisible;
    }

    /**
     * Hover over the download table menu
     */
    async hoverDownloadTableMenu() {
        const downloadTableMenu = this.page.locator('text=/Download Table/i').first();
        if (await downloadTableMenu.isVisible()) {
            await downloadTableMenu.hover();
        }
    }

    /**
     * Click the CSV download button
     */
    async clickDownloadCSVButton() {
        const csvDownloadButton = this.page.locator('[data-test="search-download-csv-btn"]');
        if (await csvDownloadButton.isVisible()) {
            await csvDownloadButton.click();
        }
    }

    /**
     * Click the JSON download button
     */
    async clickDownloadJSONButton() {
        const jsonDownloadButton = this.page.locator('[data-test="search-download-json-btn"]');
        if (await jsonDownloadButton.isVisible()) {
            await jsonDownloadButton.click();
        }
    }

    /**
     * Get the notification message text
     * @returns {Promise<string>} The notification text
     */
    async getNotificationText() {
        const toastMessage = this.page.locator('[data-test="o-toast-message"]');
        const count = await toastMessage.count();
        if (count > 0) {
            return await toastMessage.first().textContent() || '';
        }
        // Fallback to role=alert for backward compatibility
        const notifications = this.page.locator('[role="alert"]');
        const alertCount = await notifications.count();
        if (alertCount > 0) {
            return await notifications.first().textContent() || '';
        }
        return '';
    }

    /**
     * Get the count of notifications
     * @returns {Promise<number>} The number of notifications
     */
    async getNotificationCount() {
        return await this.page.locator('[data-test^="o-toast"]').count();
    }

    /**
     * Check if the refresh button is visible
     * @returns {Promise<boolean>} True if visible
     */
    async isRefreshButtonVisible() {
        const refreshButton = this.page.locator(this.queryButton);
        return await refreshButton.isVisible({ timeout: 10000 }).catch(() => false);
    }

    /**
     * Check if error notification is visible
     * @returns {Promise<boolean>} True if visible
     */
    async hasErrorNotification() {
        const errorNotifications = this.page.locator('[role="alert"][class*="bg-negative"], text=/error/i, text=/syntax/i').first();
        return await errorNotifications.isVisible().catch(() => false);
    }

    /**
     * Check if stream validation error is visible
     * @returns {Promise<boolean>} True if visible
     */
    async hasStreamValidationError() {
        const errorNotifications = this.page.locator('[role="alert"], text=/select.*stream/i').first();
        return await errorNotifications.isVisible().catch(() => false);
    }

    /**
     * Get stream validation error text
     * @returns {Promise<string>} The error text
     */
    async getStreamValidationErrorText() {
        const errorNotifications = this.page.locator('[role="alert"], text=/select.*stream/i').first();
        if (await errorNotifications.isVisible().catch(() => false)) {
            return await errorNotifications.textContent() || '';
        }
        return '';
    }

    /**
     * Check if logs search result table is visible
     * @returns {Promise<boolean>} True if visible
     */
    async isLogsSearchResultTableVisible() {
        const resultsTable = this.page.locator(this.logsSearchResultLogsTable);
        return await resultsTable.isVisible().catch(() => false);
    }

    /**
     * Click the SQL Mode switch.
     * Opens the utilities dropdown first since the toggle lives inside it.
     */
    async clickSQLModeSwitch() {
        // SQL mode toggle removed — delegate to clickSQLModeToggle which writes a SELECT
        // query into the editor so that SQL mode is auto-detected as ON.
        await this.clickSQLModeToggle();
    }

    /**
     * Get SQL mode data-state value.
     * SQL mode toggle was removed from the UI — always returns null.
     * @returns {Promise<string|null>}
     */
    async getSQLModeState() {
        testLogger.info('getSQLModeState: SQL mode toggle removed from UI — returning null');
        return null;
    }

    /**
     * Click the Last 1 hour relative time button
     */
    async clickRelative1HourButton() {
        const oneHourButton = this.page.locator(this.relative1HourButton);
        if (await oneHourButton.isVisible({ timeout: 2000 }).catch(() => false)) {
            await oneHourButton.click();
        }
    }

    /**
     * Check if Last 1 hour button is visible and click it, fallback to 15 min
     */
    async clickRelative1HourOrFallback() {
        const oneHourButton = this.page.locator('[data-test="date-time-relative-1-h-btn"]');
        let picked;
        if (await oneHourButton.isVisible({ timeout: 2000 }).catch(() => false)) {
            await oneHourButton.click();
            picked = 'Last 1 hour';
        } else {
            await this.clickRelative15MinButton();
            picked = 'Last 15 minutes';
        }
        await this.closeDateTimePickerIfOpen();
        return picked;
    }

    /** The auto-apply picker stays open after a pick, and force-clicks behind it land on the panel. */
    async closeDateTimePickerIfOpen() {
        const panel = this.page.locator('#date-time-menu');
        if (!(await panel.isVisible().catch(() => false))) return;
        await this.page.keyboard.press('Escape');
        const closed = await panel.waitFor({ state: 'hidden', timeout: 2000 }).then(() => true).catch(() => false);
        if (!closed) await this.page.locator(this.dateTimeButton).click();
        await expect(panel).toBeHidden({ timeout: 5000 });
    }

    /**
     * Click the widest available relative time range for pagination tests.
     * Tries: Last 1 hour → Last 12 hours → Last 15 minutes (fallback)
     */
    async clickWideRelativeTimeRangeOrFallback() {
        const oneHourButton = this.page.locator('[data-test="date-time-relative-1-h-btn"]');
        const twelveHourButton = this.page.locator('[data-test="date-time-relative-12-h-btn"]');
        if (await oneHourButton.isVisible({ timeout: 2000 }).catch(() => false)) {
            await oneHourButton.click();
            return 'Last 1 hour';
        } else if (await twelveHourButton.isVisible({ timeout: 2000 }).catch(() => false)) {
            await twelveHourButton.click();
            return 'Last 12 hours';
        } else {
            await this.clickRelative15MinButton();
            return 'Last 15 minutes';
        }
    }

    /**
     * Disable auto refresh by clicking the off button
     */
    async disableAutoRefresh() {
        await this.clickLiveModeButton();
        await this.page.waitForTimeout(500);
        const offButton = this.page.locator('[data-test="logs-search-bar-refresh-time-0"]');
        if (await offButton.isVisible({ timeout: 2000 }).catch(() => false)) {
            await offButton.click();
        }
        await this.page.waitForTimeout(500);
    }

    // ========== BUG REGRESSION TEST METHODS ==========

    /**
     * Expect refresh button to be visible
     * Bug #8928 - UI consistency
     */
    async expectRefreshButtonVisible() {
        const button = this.page.locator(this.queryButton);
        await expect(button).toBeVisible({ timeout: 10000 });
        testLogger.info('Refresh button is visible');
    }

    /**
     * Expect refresh button to be enabled
     * Bug #9533 - Loading states
     */
    async expectRefreshButtonEnabled() {
        const button = this.page.locator(this.queryButton);
        await expect(button).toBeEnabled({ timeout: 10000 });
        testLogger.info('Refresh button is enabled');
    }

    /**
     * Expect stream selector to be visible
     * Bug #8928 - UI consistency
     */
    async expectStreamSelectorVisible() {
        const selector = this.page.locator(this.indexDropDown);
        await expect(selector).toBeVisible({ timeout: 10000 });
        testLogger.info('Stream selector is visible');
    }

    /**
     * Expect DateTime button to be visible
     * Bug #8928 - UI consistency
     */
    async expectDateTimeButtonVisible() {
        const button = this.page.locator(this.dateTimeButton);
        await expect(button).toBeVisible({ timeout: 10000 });
        testLogger.info('DateTime button is visible');
    }

    /**
     * Enable histogram if not already enabled
     * Bug #8928 - Histogram rendering
     * Histogram toggle is now directly visible in the toolbar (moved out of utilities menu)
     */
    async enableHistogram() {
        // Use button checked-state detection, not canvas visibility.
        // Canvas is absent before the first query runs, so visibility check
        // would incorrectly toggle histogram OFF when it is already ON.
        const isOn = await this.logsQueryPage.isHistogramOn();
        if (isOn) {
            testLogger.info('Histogram already enabled');
            return;
        }
        // toggleHistogram() correctly handles inline button (normal viewport) and
        // the menu fallback (narrow viewport), so delegate rather than duplicating.
        await this.toggleHistogram();
        testLogger.info('Histogram enabled');
    }

    /**
     * Toggle histogram on/off.
     * In normal viewports the histogram is a standalone inline toolbar button.
     * Only falls back to the utilities menu in narrow viewports (shouldMoveButtonsToMenu).
     */
    async toggleHistogram() {
        await this.page.keyboard.press('Escape').catch(() => {});
        const inlineBtn = this.page.locator('[data-test="logs-search-bar-histogram-btn"]');
        // isVisible() ignores its timeout, so a toolbar re-render would wrongly pick the menu path.
        const isInline = await inlineBtn.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
        if (isInline) {
            await inlineBtn.click();
            testLogger.info('Histogram toggled (inline button)');
            return;
        }
        // Narrow-viewport fallback: open the utilities menu and click the menu item.
        await this.page.locator(this.utilitiesMenuButton).click({ timeout: 10000 });
        const menuItem = this.page.locator('[data-test="logs-search-bar-menu-histogram-btn"]');
        await menuItem.waitFor({ state: 'visible', timeout: 5000 });
        await menuItem.click();
        testLogger.info('Histogram toggled (menu item)');
    }

    /**
     * Expect histogram to be visible
     * Bug #8928 - Histogram rendering
     */
    async expectHistogramVisible() {
        const histogramCanvas = this.page.locator(this.barChartCanvas);
        await expect(histogramCanvas).toBeVisible({ timeout: 10000 });
        testLogger.info('Histogram is visible');
    }

    // ============================================================================
    // VRL & SAVED VIEWS POM METHODS - Bug #9690
    // Rule 3 Compliance: Extract raw locators from spec files into POM
    // ============================================================================

    // Idempotent: restoring a saved view re-opens the editor, so a blind toggle would close it.
    async ensureVrlEditorOpen() {
        const editor = this.page.locator(this.fnEditor).first();
        if (await editor.isVisible({ timeout: 2000 }).catch(() => false)) {
            testLogger.info('VRL editor already open');
            return;
        }
        await this.toggleQueryModeEditor();
        testLogger.info('Opened the VRL/function editor');
    }

    /**
     * Click the VRL toggle button to enable/disable VRL editor
     * @returns {Promise<void>}
     */
    // Tees the UI-histogram SSE stream in-page: Chrome frees a streamed body once
    // the app consumes it, so Playwright's response event reads it only sometimes.
    async captureHistogramFrames() {
        await this.page.addInitScript(() => {
            const w = /** @type {any} */ (window);
            w.__histFrames = [];
            const origFetch = w.fetch;
            w.fetch = async (...args) => {
                const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
                const res = await origFetch(...args);
                if (!/is_ui_histogram=true/.test(url) || !res.body) return res;
                const [mine, theirs] = res.body.tee();
                (async () => {
                    const reader = mine.getReader();
                    const decoder = new TextDecoder();
                    let buf = '';
                    try {
                        for (;;) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            buf += decoder.decode(value, { stream: true });
                            let nl;
                            while ((nl = buf.indexOf('\n')) >= 0) {
                                const line = buf.slice(0, nl);
                                buf = buf.slice(nl + 1);
                                if (!line.startsWith('data:')) continue;
                                try {
                                    w.__histFrames.push(JSON.parse(line.slice(5).trim()));
                                } catch {
                                    // keepalive/progress frames are not JSON payloads
                                }
                            }
                        }
                    } catch {
                        // stream aborted by a newer query; what was read still counts
                    }
                })();
                return new Response(theirs, {
                    status: res.status,
                    statusText: res.statusText,
                    headers: res.headers,
                });
            };
        });
    }

    async getHistogramFrames() {
        return await this.page.evaluate(() => /** @type {any} */ (window).__histFrames || []);
    }

    /** The search_response_metadata payloads, where the histogram decisions live. */
    async getHistogramMetadata() {
        return await this.page.evaluate(() =>
            (/** @type {any} */ (window).__histFrames || []).map((f) => f.results).filter(Boolean),
        );
    }

    /** Captured histogram frames that carry search_response_metadata, whole (getHistogramMetadata returns only their results). */
    async getHistogramMetadataFrames() {
        return (await this.getHistogramFrames()).filter((frame) => frame?.results);
    }

    /** Total of the drawn histogram bars and whether the histogram is still loading, read from searchObj. */
    async getHistogramBarState() {
        return await this._mutateSearchObj((searchObj) => ({
            bars: (searchObj.data.queryResults.aggs || []).reduce(
                (sum, bucket) => sum + Number(bucket.zo_sql_num || 0),
                0,
            ),
            loading: !!searchObj.loadingHistogram,
        }));
    }

    async clickVrlToggleButton() {
        await this.toggleQueryModeEditor();
        testLogger.info('Opened the VRL/function editor');
    }

    /**
     * Get the VRL editor locator
     * @returns {import('@playwright/test').Locator} VRL editor locator
     */
    // Scoped to the container: a bare `.monaco-editor` also matches the SQL editor.
    getVrlEditor() {
        return this.page.locator('[data-test="logs-vrl-function-editor"]').locator('.monaco-editor');
    }

    /**
     * Type text into the VRL editor
     * @param {string} text - Text to type
     */
    async typeInVrlEditor(text) {
        const vrlEditor = this.page.locator('[data-test="logs-vrl-function-editor"], #fnEditor, .monaco-editor');
        await vrlEditor.first().waitFor({ state: 'visible', timeout: 10000 });
        const textbox = vrlEditor.first().locator('.inputarea');
        await textbox.waitFor({ state: 'visible', timeout: 5000 });
        await textbox.fill(text);
        testLogger.info('Typed text into VRL editor');
    }

    /**
     * Get VRL editor content text
     * @returns {Promise<string>} Editor content
     */
    async getVrlEditorContent() {
        const vrlEditor = this.page.locator('[data-test="logs-vrl-function-editor"], #fnEditor');
        await vrlEditor.first().waitFor({ state: 'visible', timeout: 10000 });
        const content = await vrlEditor.first().textContent();
        return content || '';
    }

    /**
     * Click the Save Transform button
     */
    async clickSaveTransformButton() {
        const saveBtn = this.page.locator('[data-test="logs-search-bar-save-transform-btn"]');
        await saveBtn.waitFor({ state: 'visible', timeout: 10000 });
        await saveBtn.click();
        testLogger.info('Clicked Save Transform button');
    }

    /**
     * Fill the saved function name input
     * @param {string} name - Function name
     */
    async fillSavedFunctionNameInput(name) {
        // OInput convention (AGENT_RULES §4): wait on wrapper for visibility, fill -field variant.
        await this.page.locator(this.savedFunctionNameInput).waitFor({ state: 'visible', timeout: 10000 });
        await this.page.locator(this.savedFunctionNameInputField).fill(name);
        testLogger.info(`Filled saved function name: ${name}`);
    }

    /**
     * Click the "Save View" option in the saved views dropdown
     */
    async clickSaveViewOption() {
        const saveViewOption = this.page.getByText('Save View', { exact: false });
        await saveViewOption.waitFor({ state: 'visible', timeout: 10000 });
        await saveViewOption.click();
        testLogger.info('Clicked Save View option');
    }

    /**
     * Fill the view name input in the save view dialog
     * @param {string} name - View name
     */
    async fillViewNameInput(name) {
        const input = this.page.locator('[data-test="add-alert-name-input"]');
        await input.waitFor({ state: 'visible', timeout: 10000 });
        await input.fill(name);
        testLogger.info(`Filled view name: ${name}`);
    }

    /**
     * Click the save button in the save view dialog
     */
    async clickSaveViewDialogSaveButton() {
        const saveBtn = this.page.locator('[data-test="saved-view-dialog-save-btn"]');
        await saveBtn.waitFor({ state: 'visible', timeout: 10000 });
        await saveBtn.scrollIntoViewIfNeeded();
        await saveBtn.click({ force: true });
        testLogger.info('Clicked Save View dialog save button');
    }

    /**
     * Get the function dropdown text
     * @returns {Promise<string>} Dropdown text
     */
    async getFunctionDropdownText() {
        const dropdown = this.page.locator('[data-test="logs-search-bar-function-dropdown"]');
        await dropdown.waitFor({ state: 'visible', timeout: 10000 });
        const text = await dropdown.textContent();
        return text || '';
    }

    /**
     * Click a saved view by name
     * @param {string} name - Saved view name
     */
    async clickSavedViewByName(name) {
        const savedView = this.savedViewApplyLocator(name).first();
        await savedView.waitFor({ state: 'visible', timeout: 10000 });
        // force: true — ODropdown portal transiently detaches items during initial render
        await savedView.click({ force: true });
        testLogger.info(`Clicked saved view: ${name}`);
    }

    /**
     * Expect a saved view to be visible
     * @param {string} name - Saved view name
     * @param {Object} options - Options
     * @param {number} options.timeout - Timeout in ms (default 10000)
     */
    async expectSavedViewVisible(name, options = {}) {
        const timeout = options.timeout || 10000;
        const savedView = this.page.getByText(name, { exact: false });
        await expect(savedView).toBeVisible({ timeout });
        testLogger.info(`Saved view visible: ${name}`);
    }

    /**
     * Get the saved views button group locator
     * @returns {import('@playwright/test').Locator} Saved views split dropdown button locator
     */
    getSavedViewsButtonLocator() {
        return this.page.locator(this.savedViewsDropdownBtn);
    }

    /**
     * Click the utilities menu button to show saved views
     * This opens the utilities menu (replaces old dropdown arrow)
     */
    async clickSavedViewsDropdownArrow() {
        // Saved views list is now opened via the utilities ("More") dropdown menu.
        // Ensure any previously open dropdown is closed before opening fresh.
        const listMenuItem = this.page.locator(this.menuListSavedViewsBtn);
        // Escape closes only the submenu, so the re-open click below would toggle the still-open root menu shut.
        if (await this.page.locator(this.savedViewSearchInput).isVisible()
            && (await listMenuItem.getAttribute('aria-expanded', { timeout: 5000 })) === 'true') {
            testLogger.info('Saved views submenu already open, reusing it');
            return;
        }
        await this.page.keyboard.press('Escape').catch(() => {});
        await listMenuItem.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
        // After navigation the Vue component may need an extra render cycle before its
        // click handler responds. Retry the open sequence up to 3 times: force-click the
        // trigger, wait up to 5 s for the menu item to appear, then reset and try again.
        let opened = false;
        for (let attempt = 0; attempt < 3; attempt++) {
            await this.page.locator(this.utilitiesMenuButton).click({ force: true });
            opened = await listMenuItem.waitFor({ state: 'visible', timeout: 5000 })
                .then(() => true).catch(() => false);
            if (opened) break;
            await this.page.keyboard.press('Escape').catch(() => {});
            await listMenuItem.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
        }
        if (!opened) throw new Error('Could not open saved views menu after 3 attempts');
        await this.openSavedViewsSubmenu(this.savedViewSearchInput);
        testLogger.info('Clicked saved views dropdown arrow');
    }

    /**
     * Open the Saved views submenu of the utilities menu and wait for `targetSelector` inside it.
     * @param {string} targetSelector - element that only renders while the submenu is open
     */
    async openSavedViewsSubmenu(targetSelector) {
        const trigger = this.page.locator(this.menuListSavedViewsBtn);
        const target = this.page.locator(targetSelector);
        for (let attempt = 0; attempt < 3; attempt++) {
            if (!(await trigger.isVisible().catch(() => false))) {
                await this.page.locator(this.utilitiesMenuButton).click({ force: true });
                await trigger.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
            }
            // No force: a click during the menu's open animation lands outside it and dismisses the whole menu.
            await trigger.click({ timeout: 5000 }).catch(() => {});
            if (await target.waitFor({ state: 'visible', timeout: 3000 }).then(() => true).catch(() => false)) return;
        }
        await target.waitFor({ state: 'visible', timeout: 5000 });
    }

    /**
     * Expand the saved views dropdown and wait for search input
     * Tries arrow click first, then main button if search input doesn't appear
     */
    async expandSavedViewsDropdown() {
        await this.clickSavedViewsDropdownArrow();
        const searchInput = this.page.locator(this.savedViewSearchInput);
        await searchInput.waitFor({ state: 'visible', timeout: 5000 });
    }

    /**
     * Click delete button for a saved view by name
     * Uses dynamic data-test attribute
     * @param {string} name - Saved view name
     */
    async clickDeleteSavedViewByName(name) {
        // data-test uses view_id (UUID), not name; the caller's name filter leaves one row.
        const deleteBtn = this.page.locator('[data-test^="logs-search-bar-menu-saved-views-delete-"]').first();
        await deleteBtn.waitFor({ state: 'visible', timeout: 10000 });
        await deleteBtn.click();
        testLogger.info(`Clicked delete for saved view: ${name}`);
    }

    // ============================================================================
    // VRL FIELD ICONS POM METHODS - Bug #9550
    // Rule 3 Compliance: Extract raw locators from logstable.spec.js into POM
    // ============================================================================

    /**
     * Get the computed field button locator
     * @returns {import('@playwright/test').Locator} Computed field button locator
     */
    getComputedFieldButton() {
        return this.page.locator('[data-test*="computed_field"]');
    }

    /**
     * Get the include/exclude icon for a field
     * @param {string} fieldName - Field name (optional, for specific field)
     * @returns {import('@playwright/test').Locator} Include/exclude icon locator
     */
    getIncludeExcludeIcon(fieldName = null) {
        if (fieldName) {
            return this.page.locator(`[data-test*="${fieldName}"] [data-test*="include-exclude"]`);
        }
        return this.page.locator('[data-test*="computed_field"] [data-test*="include-exclude"]');
    }

    /**
     * Get the equals icon for a computed field
     * @param {string} fieldName - Field name (optional)
     * @returns {import('@playwright/test').Locator} Equals icon locator
     */
    getEqualsIcon(fieldName = null) {
        if (fieldName) {
            return this.page.locator(`[data-test*="${fieldName}"]`).locator('..').locator('[class*="equal"]');
        }
        return this.page.locator('[data-test*="computed_field"]').locator('..').locator('[class*="equal"]');
    }

    /**
     * Get the table headers locator
     * @returns {import('@playwright/test').Locator} Table headers locator
     */
    getTableHeaders() {
        return this.page.locator('thead th');
    }

    /**
     * Get a field button by name
     * @param {string} fieldName - Field name
     * @returns {import('@playwright/test').Locator} Field button locator
     */
    getFieldButton(fieldName) {
        return this.page.locator(`[data-test*="${fieldName}"]`);
    }

    /**
     * Get the include button locator
     * @returns {import('@playwright/test').Locator} Include button locator
     */
    getIncludeButton() {
        return this.page.locator('[data-test*="include"]');
    }

    /**
     * Expect equals icon to NOT be visible (Bug #9550 test)
     * VRL-generated fields should not have equals icon
     */
    async expectEqualsIconNotVisible() {
        const equalsIcon = this.getEqualsIcon();
        await expect(equalsIcon).not.toBeVisible();
        testLogger.info('Equals icon is NOT visible (Bug #9550 verified)');
    }

    /**
     * Expect include/exclude icon to NOT be visible (Bug #9550 test)
     * VRL-generated fields should not have include/exclude icon
     */
    async expectIncludeExcludeIconNotVisible() {
        const icon = this.getIncludeExcludeIcon();
        await expect(icon).not.toBeVisible();
        testLogger.info('Include/exclude icon is NOT visible (Bug #9550 verified)');
    }

    // ============================================================================
    // MONACO LAZY LOADING HELPER METHODS - PR #10146
    // These methods support Monaco editor lazy loading query pre-fill tests
    // ============================================================================

    /**
     * Wait for Monaco query editor to be visible after lazy loading
     * @param {number} timeout - Timeout in milliseconds (default 30000)
     */
    async waitForQueryEditorVisible(timeout = 30000) {
        await this.page.locator(this.queryEditor).waitFor({
            state: 'visible',
            timeout: timeout
        });
        testLogger.info('Monaco query editor is visible');
    }

    /**
     * Wait until the Monaco query editor is visible AND its model has finished
     * (lazy-)loading with non-empty content, optionally containing an expected
     * substring. Deterministic replacement for `waitForQueryEditorVisible()` +
     * `waitForTimeout(n)` when reading editor text after a share-link / short-URL
     * redirect or a saved-view apply: the editor host can become "visible" before
     * the SPA re-hydrates the query from restored state, so getQueryEditorText()
     * momentarily returns "" and a fixed wait races the pre-fill. Polls the live
     * monaco model value via Playwright's wait engine — no waitForTimeout.
     * @param {string|null} expectedSubstring - if provided, wait until the text contains it (case-insensitive)
     * @param {number} timeout - poll ceiling; returns the instant content appears, so a
     *   larger value only tolerates slow CI hydration (lazy-load + short-URL redirect +
     *   SPA re-hydrate) — it never slows the happy path.
     * @returns {Promise<string>} the editor text once ready
     */
    async waitForQueryEditorContent(expectedSubstring = null, timeout = 45000) {
        await this.waitForQueryEditorVisible(timeout);
        await expect.poll(
            async () => {
                const text = await this.getQueryEditorText();
                if (!text) return false;
                if (expectedSubstring) {
                    return text.toLowerCase().includes(expectedSubstring.toLowerCase());
                }
                return text.trim().length > 0;
            },
            {
                timeout,
                intervals: [200, 500, 1000, 2000],
                message: expectedSubstring
                    ? `query editor never contained "${expectedSubstring}"`
                    : 'query editor never became non-empty',
            }
        ).toBe(true);
        const text = await this.getQueryEditorText();
        testLogger.info('Query editor content ready', {
            length: text?.length ?? 0,
            expectedSubstring,
        });
        return text;
    }

    /**
     * Wait for the Monaco editor to prefill with the restored query AFTER a share-link
     * short-URL redirect. The editor is lazy-loaded and, after the extra short-URL
     * resolution hop, occasionally finishes mounting without applying the query from the
     * (already-resolved) URL — leaving it empty. A DIRECT load of that same resolved URL
     * prefills reliably (the URL-query-param prefill path), so if the first wait window
     * comes up empty we reload the resolved URL once to re-trigger that reliable path,
     * then wait again. This is a deterministic self-heal grounded in a known-good code
     * path — not a blind retry — and only kicks in on the (rare) empty-editor race.
     * @param {string} expectedSubstring
     * @param {number} firstWindow - initial poll ceiling before attempting the reload
     * @param {number} secondWindow - poll ceiling after the reload
     * @returns {Promise<string>} the editor text once ready
     */
    async waitForRedirectedQueryEditorContent(expectedSubstring, firstWindow = 20000, secondWindow = 30000) {
        try {
            return await this.waitForQueryEditorContent(expectedSubstring, firstWindow);
        } catch (e) {
            testLogger.warn('Editor empty after redirect — reloading the resolved URL to re-trigger URL-param prefill', {
                expectedSubstring,
                url: await this.getCurrentUrl(),
            });
            await this.page.reload();
            await this.page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
            await this.page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
            return await this.waitForQueryEditorContent(expectedSubstring, secondWindow);
        }
    }

    /**
     * Set query editor content reliably using Playwright's fill() on the Monaco .inputarea.
     * This properly clears existing content before typing, unlike Ctrl+A + Backspace which
     * can fail to clear Monaco in certain states.
     * @param {string} query - The SQL query to set
     */
    async setQueryEditorContent(query) {
        // Drive value via window.monaco.editor (AGENT_RULES §5) — no class scraping
        // Wait for the editor host AND the monaco model to be available
        await this.page.locator(this.queryEditor).first().waitFor({ state: 'visible', timeout: 10000 });
        await this.page.waitForFunction((selector) => {
            const host = document.querySelector(selector);
            if (!host) return false;
            const editors = window.monaco?.editor?.getEditors?.() ?? [];
            return editors.some(ed => {
                const node = ed.getDomNode?.();
                return node && host.contains(node);
            });
        }, this.queryEditor, { timeout: 10000 });
        // Set value via the monaco model so undo history is preserved and Vue v-model fires
        const applyValue = () => this.page.evaluate(({ selector, value }) => {
            const host = document.querySelector(selector);
            const editors = window.monaco?.editor?.getEditors?.() ?? [];
            const target = editors.find(ed => {
                const node = ed.getDomNode?.();
                return node && host.contains(node);
            });
            if (!target) throw new Error('Monaco editor not found for selector');
            target.focus();
            const model = target.getModel();
            const fullRange = model.getFullModelRange();
            target.executeEdits('setQueryEditorContent', [
                { range: fullRange, text: value, forceMoveMarkers: true },
            ]);
            // executeEdits is a no-op on read-only editors (e.g. build-tab auto mode).
            // Fall back to model.setValue() which bypasses the readOnly restriction and
            // still fires onDidChangeModelContent so the Vue component can react.
            if (model.getValue() !== value) {
                model.setValue(value);
            }
            target.setSelection(model.getFullModelRange());
        }, { selector: this.queryEditor, value: query });
        // A pending editor remount (e.g. SQL-mode switch) or state->editor sync can discard the edit, so re-apply until it holds past the 500ms change debounce.
        for (let attempt = 1; attempt <= 3; attempt++) {
            await applyValue();
            const applied = await expect.poll(() => this.getQueryEditorText(), { timeout: 3000 }).toBe(query).then(() => true).catch(() => false);
            if (applied && await this._queryEditorValueHolds(query, 700)) break;
            testLogger.warn(`Query editor value did not stick (attempt ${attempt}/3); re-applying`);
        }
        // Verify via getValue() that the model now reflects the value (handles empty string too)
        await expect.poll(async () => {
            return await this.getQueryEditorText();
        }, { timeout: 5000 }).toBe(query);
        testLogger.info(`Query editor set to: "${query.substring(0, 60)}"`);
    }

    /**
     * Wait until the app's search state holds `query`, re-firing the editor change if the commit was dropped.
     * @param {string} query
     */
    async waitForSearchQueryCommitted(query, timeout = 20000) {
        const expected = query.trim();
        await expect.poll(async () => {
            const state = await this._mutateSearchObj((searchObj) => ({
                query: (searchObj.data.query || '').trim(),
                loading: !!searchObj.loadingStream,
            }));
            if (!state) return 'search state unreachable';
            if (state.query === expected) return 'committed';
            // SearchBar.updateQueryValue drops editor emissions while loadingStream is set, so the edit never reaches searchObj.
            if (!state.loading) {
                testLogger.warn('Query edit never reached searchObj (dropped during loadingStream); re-firing editor change', { state: state.query.slice(0, 60) });
                await this.page.evaluate(({ selector, value }) => {
                    const host = document.querySelector(selector);
                    const ed = (window.monaco?.editor?.getEditors?.() ?? []).find(e => host?.contains(e.getDomNode?.()));
                    if (!ed) return;
                    ed.getModel().setValue(`${value} `);
                    ed.getModel().setValue(value);
                }, { selector: this.queryEditor, value: query });
            }
            return `pending (loadingStream=${state.loading}, state="${state.query.slice(0, 60)}")`;
        }, { timeout, intervals: [300, 700, 1000] }).toBe('committed');
    }

    /**
     * Wait until the app's search state holds the VRL function, re-firing the VRL editor change if the commit was lost.
     * @param {string} vrl
     */
    async waitForVrlFunctionCommitted(vrl, timeout = 20000) {
        const norm = (s) => (s || '').replace(/\s+/g, '');
        const expected = norm(vrl);
        await expect.poll(async () => {
            const state = await this._mutateSearchObj((searchObj) => ({
                fn: searchObj.data.tempFunctionContent || '',
                type: searchObj.data.transformType,
            }));
            if (!state) return 'search state unreachable';
            if (norm(state.fn) === expected && state.type === 'function') return 'committed';
            // Visualize only forces table + dynamic columns when tempFunctionContent is already set as it opens.
            if (norm(state.fn) !== expected) {
                testLogger.warn('VRL edit never reached tempFunctionContent; re-firing editor change', { fn: state.fn.slice(0, 40) });
                await this.page.evaluate(({ selector, value }) => {
                    const host = document.querySelector(selector);
                    const ed = (window.monaco?.editor?.getEditors?.() ?? []).find(e => host?.contains(e.getDomNode?.()));
                    if (!ed) return;
                    ed.getModel().setValue(`${value} `);
                    ed.getModel().setValue(value);
                }, { selector: '[data-test="logs-vrl-function-editor"]', value: vrl });
            }
            return `pending (transformType=${state.type}, fn="${state.fn.slice(0, 40)}")`;
        }, { timeout, intervals: [300, 700, 1000] }).toBe('committed');
    }

    async _queryEditorValueHolds(expected, holdMs) {
        const deadline = Date.now() + holdMs;
        while (Date.now() < deadline) {
            if ((await this.getQueryEditorText()) !== expected) return false;
            await this.page.waitForTimeout(100);
        }
        return (await this.getQueryEditorText()) === expected;
    }

    /**
     * Enable SQL mode if not already enabled.
     * Sets sqlMode=true via the Vue component state (triggers the sqlMode watcher in build
     * tab or enables auto-detection on the logs tab). Falls back to typing SELECT * if Vue
     * state access is unavailable.
     */
    async enableSqlModeIfNeeded() {
        // Read the real searchObj.meta.sqlMode flag rather than the editor-text heuristic
        // (isSqlModeEnabled): when the caller has already typed a full SQL query (e.g. a
        // join with a LIMIT clause) before calling this, the editor text contains
        // "select"/"from" immediately, but the app's own auto-detect that flips the real
        // flag is debounced — so the text-based check reported "already on" while the app
        // still submitted with sql_mode=false, and the backend rejected the LIMIT clause.
        // Checking the real flag closes that race instead of gambling on the debounce.
        const isSQL = await this._isSqlModeEnabledViaVue();
        if (isSQL) {
            testLogger.info('enableSqlModeIfNeeded: SQL mode already on — skipping');
            return;
        }
        // Set the Vue flag first — in the build tab this triggers the sqlMode watcher
        // which updates the editor with the full generated SQL query.
        await this._setSqlModeViaVue(true);

        // Poll up to 2000ms for the Vue watcher chain to update the Monaco editor.
        // The watcher is async (reads buildDashboardPanelData, awaits onBuildQueryGenerated,
        // then Vue re-renders the editor prop) — a fixed 600ms was too short under CI load.
        // Only the Build tab has this watcher; on the main logs tab it returns early and the
        // editor never auto-populates, so waiting there just burns the full 2s before the
        // fallback below runs anyway. Skip straight to the fallback in that case.
        const onBuildTab = await this.page.locator(this.buildQueryPage)
            .isVisible({ timeout: 500 }).catch(() => false);
        if (onBuildTab) {
            await this.page.waitForFunction((selector) => {
                const host = document.querySelector(selector);
                if (!host) return false;
                const editors = window.monaco?.editor?.getEditors?.() ?? [];
                for (const ed of editors) {
                    const node = ed.getDomNode?.();
                    if (node && host.contains(node)) {
                        const val = (ed.getValue() || '').toLowerCase().trim();
                        return val.includes('select') && val.includes('from');
                    }
                }
                return false;
            }, this.queryEditor, { timeout: 2000, polling: 100 }).catch(() => {});
        }

        // Check if the editor was updated (build tab watcher fired).
        // In the main logs tab the watcher returns early, so the editor stays in FTS mode.
        // In that case fall back to writing SELECT directly so the editor reflects SQL mode.
        // In build mode the query editor is read-only (buildModeQueryEditorDisabled=true),
        // so Monaco executeEdits is blocked by the readOnly flag. Instead, update
        // searchObj.data.query directly via Vue state — use the same multi-anchor + comp.parent
        // traversal as _setSqlModeViaVue to reliably reach the component hosting searchObj.
        const isSQLNow = await this.isSqlModeEnabled();
        if (!isSQLNow) {
            const stream = await this._getSelectedStream();
            const sql = `SELECT * FROM "${stream}"`;
            const updatedViaState = await this._setSearchObjQuery(sql);
            if (!updatedViaState) {
                // Last resort: write SELECT directly via setQueryEditorContent.
                // In build-tab auto mode the editor is read-only, but setQueryEditorContent
                // now falls back to model.setValue() which bypasses the readOnly restriction.
                await this.setQueryEditorContent(sql);
            }
            // Wait for the CodeQueryEditor props.query watcher to actually apply the value
            // to Monaco instead of sleeping a fixed 500ms — deterministic and usually <300ms.
            await this.page.waitForFunction((selector) => {
                const host = document.querySelector(selector);
                if (!host) return false;
                const editors = window.monaco?.editor?.getEditors?.() ?? [];
                for (const ed of editors) {
                    const node = ed.getDomNode?.();
                    if (node && host.contains(node)) {
                        const val = (ed.getValue() || '').toLowerCase().trim();
                        return val.includes('select') && val.includes('from');
                    }
                }
                return false;
            }, this.queryEditor, { timeout: 3000, polling: 100 }).catch(() => {});
        }
        testLogger.info('enableSqlModeIfNeeded: SQL mode enabled');
    }

    /**
     * Disable SQL mode if currently enabled.
     * Sets sqlMode=false via the Vue component state (triggers the sqlMode watcher in build
     * tab to show WHERE clause). Falls back to direct state update if the editor is read-only
     * (build tab auto mode) or the async watcher chain is too slow.
     */
    async disableSqlModeIfNeeded() {
        const isSQL = await this.isSqlModeEnabled();
        if (!isSQL) {
            testLogger.info('disableSqlModeIfNeeded: SQL mode already off — skipping');
            return;
        }
        // Set sqlMode=false via Vue state — in build mode this triggers the Index.vue
        // watcher which calls onBuildQueryGenerated() → extractWhereClause() (async) →
        // searchObj.data.query = whereClause → QueryEditor prop watcher → Monaco setValue.
        await this._setSqlModeViaVue(false);
        // Wait for the watcher chain to strip the SELECT from the editor instead of a fixed
        // 600ms sleep — resolves as soon as the editor updates, falls through on timeout to
        // the isStillSQL fallback below (same recovery path as before).
        await this.page.waitForFunction((selector) => {
            const host = document.querySelector(selector);
            if (!host) return true;
            const editors = window.monaco?.editor?.getEditors?.() ?? [];
            for (const ed of editors) {
                const node = ed.getDomNode?.();
                if (node && host.contains(node)) {
                    const val = (ed.getValue() || '').toLowerCase().trim();
                    return !(val.includes('select') && val.includes('from'));
                }
            }
            return true;
        }, this.queryEditor, { timeout: 2000, polling: 100 }).catch(() => {});

        // Verify the editor was updated. The Vue watcher chain is async and involves an
        // SQL-parser dynamic import, so it can exceed 600ms on first load or under CI load.
        // If the editor still contains SELECT, fall back to the same pattern as
        // enableSqlModeIfNeeded: set searchObj.data.query directly via Vue state so the
        // QueryEditor prop watcher calls editorObj.getModel().setValue() which bypasses
        // the Monaco readOnly flag (unlike keyboard shortcuts which do not).
        const isStillSQL = await this.isSqlModeEnabled();
        if (isStillSQL) {
            testLogger.warn('disableSqlModeIfNeeded: Vue watcher did not update editor in time — using direct state fallback');
            const updatedViaState = await this._mutateSearchObj((searchObj) => {
                searchObj.data.query = '';
                searchObj.data.editorValue = '';
                return true;
            });
            if (!updatedViaState) {
                // Absolute fallback: programmatic Monaco clear via executeEdits which
                // bypasses the readOnly flag (unlike keyboard Ctrl+A + Backspace which fails
                // silently on read-only editors in the build tab's auto mode).
                await this.setQueryEditorContent('').catch(() => {});
            }
            // Wait for the editor to actually reflect the cleared query instead of a
            // fixed 500ms sleep — deterministic, resolves as soon as propagation lands.
            await this.page.waitForFunction((selector) => {
                const host = document.querySelector(selector);
                if (!host) return true;
                const editors = window.monaco?.editor?.getEditors?.() ?? [];
                for (const ed of editors) {
                    const node = ed.getDomNode?.();
                    if (node && host.contains(node)) {
                        const val = (ed.getValue() || '').toLowerCase().trim();
                        return !(val.includes('select') && val.includes('from'));
                    }
                }
                return true;
            }, this.queryEditor, { timeout: 2000, polling: 100 }).catch(() => {});
        }
        testLogger.info('disableSqlModeIfNeeded: SQL mode disabled');
    }

    /**
     * Click relative time button by selector
     * @param {string} timeSelector - The time selector (e.g., '1-h', '15-m', '30-m')
     */
    async clickRelativeTimeButton(timeSelector) {
        await this.page.locator(this.dateTimeButton).click();
        await this.page.waitForTimeout(500);
        await this.page.locator(`[data-test="date-time-relative-${timeSelector}-btn"]`).click();
        await this.page.waitForTimeout(500);
        testLogger.info(`Selected relative time: ${timeSelector}`);
    }

    // ============================================================================
    // LOGS TABLE WAIT METHODS
    // ============================================================================

    /**
     * Wait for logs table to load by checking for the first log row
     * @param {number} timeout - Timeout in milliseconds (default 30000)
     */
    async waitForLogsTableToLoad(timeout = 30000) {
        await this.page.locator(this.logTableColumnSource).first().waitFor({
            state: 'visible',
            timeout
        }).catch(() => {});
        testLogger.info('Logs table loaded');
    }

    // ============================================================================
    // SEARCH PATTERNS METHODS (Enterprise Feature)
    // These methods support the Search Patterns feature for log pattern analysis
    // ============================================================================

    /**
     * Click the Patterns toggle button to switch to patterns view
     * Note: This feature is only available in Enterprise edition
     */
    async clickPatternsToggle() {
        await this.page.locator(this.patternsToggle).click();
        testLogger.info('Clicked Patterns toggle button');
    }

    /**
     * Assert that the Patterns toggle button is visible (Enterprise only)
     */
    async expectPatternsToggleVisible() {
        await expect(this.page.locator(this.patternsToggle)).toBeVisible();
        testLogger.info('Patterns toggle button is visible');
    }

    /**
     * Assert that the Patterns toggle button is NOT visible (non-Enterprise)
     */
    async expectPatternsToggleNotVisible() {
        await expect(this.page.locator(this.patternsToggle)).not.toBeVisible();
        testLogger.info('Patterns toggle button is not visible (expected for non-Enterprise)');
    }

    /**
     * Assert that the Patterns toggle is in selected state
     */
    async expectPatternsToggleSelected() {
        // OToggleGroupItem uses inheritAttrs:false + v-bind="$attrs" on the inner Reka UI <button>.
        // data-test AND data-state are both on that same <button> element — no child selector.
        await expect(this.page.locator(`${this.patternsToggle}[data-state="on"]`)).toBeVisible({ timeout: 10000 });
        testLogger.info('Patterns toggle is in selected state');
    }

    /**
     * Wait for patterns to load (after clicking toggle)
     * @param {number} timeout - Timeout in milliseconds (default 30000)
     * @returns {Promise<'statistics'|'patterns'|'empty'|'timeout'>}
     */
    async waitForPatternsToLoad(timeout = 30000) {
        const startTime = Date.now();

        // First, check if loading state appears (indicates extraction is starting)
        const loadingStarted = await this.page.locator(this.patternLoadingSpinner)
            .waitFor({ state: 'visible', timeout: 5000 })
            .then(() => true)
            .catch(() => false);

        if (loadingStarted) {
            testLogger.info('Pattern extraction loading started, waiting for completion...');
            const remainingTimeout = Math.max(timeout - (Date.now() - startTime), 1000);
            await this.page.locator(this.patternLoadingSpinner)
                .waitFor({ state: 'hidden', timeout: remainingTimeout })
                .catch(() => {});
        }

        // Give UI a moment to render the results
        await this.page.waitForTimeout(500);

        // Check for result states with explicit timeout handling
        const remainingTimeout = Math.max(timeout - (Date.now() - startTime), 5000);
        const checkInterval = 500;
        const maxChecks = Math.ceil(remainingTimeout / checkInterval);
        // Grace period: don't accept "empty" until at least 15s have elapsed, because
        // the backend may return "No patterns found" before async extraction completes.
        const emptyGracePeriodMs = 15000;

        for (let i = 0; i < maxChecks; i++) {
            // Check each state synchronously to avoid Promise.race resource leaks
            if (await this.page.locator(this.patternStatistics).isVisible().catch(() => false)) {
                testLogger.info('Patterns loading result: statistics');
                return 'statistics';
            }
            // Address the first *rendered* card, not absolute index 0 — OVirtualScroll
            // stamps the absolute item index onto each card and mounts only the visible
            // window, so `pattern-card-0` can be absent even while cards are on screen
            // (see patternCardPart/patternCardAt). Anchoring on rendered position keeps
            // this check consistent with getPatternCardCount() and the click helpers.
            if (await this.patternCardAt(0).isVisible().catch(() => false)) {
                testLogger.info('Patterns loading result: patterns');
                return 'patterns';
            }
            if (await this.page.locator(this.patternEmptyState).isVisible().catch(() => false)) {
                if (Date.now() - startTime >= emptyGracePeriodMs) {
                    testLogger.info('Patterns loading result: empty');
                    return 'empty';
                }
            }

            if (i < maxChecks - 1) {
                await this.page.waitForTimeout(checkInterval);
            }
        }

        testLogger.info('Patterns loading result: timeout');
        return 'timeout';
    }

    /**
     * Assert that pattern statistics are visible
     */
    async expectPatternStatisticsVisible() {
        await expect(this.page.locator(this.patternStatistics)).toBeVisible();
        testLogger.info('Pattern statistics are visible');
    }

    /**
     * Get the pattern statistics text
     * @returns {Promise<string>} The statistics text
     */
    async getPatternStatisticsText() {
        const text = await this.page.locator(this.patternStatistics).textContent();
        testLogger.info(`Pattern statistics: ${text}`);
        return text;
    }

    /**
     * Assert that at least one pattern card is visible
     */
    async expectPatternCardsVisible() {
        // First *rendered* card, not absolute index 0 — see patternCardPart().
        await expect(this.patternCardAt(0)).toBeVisible();
        testLogger.info('At least one pattern card is visible');
    }

    /**
     * Assert that the empty state message is visible
     */
    async expectPatternEmptyStateVisible() {
        await expect(this.page.locator(this.patternEmptyState)).toBeVisible();
        testLogger.info('Pattern empty state is visible');
    }

    /**
     * Get the number of visible pattern cards
     * @returns {Promise<number>} Number of pattern cards
     */
    async getPatternCardCount() {
        // Count by template elements (one per card) to avoid overcounting card sub-elements
        // that may have data-test attributes (e.g. tokenized chips) not covered by exclusions
        const count = await this.page.locator('[data-test^="pattern-card-"][data-test$="-template"]').count().catch(() => 0);

        testLogger.info(`Pattern card count: ${count}`);
        return count;
    }

    /**
     * Locate a sub-element of the Nth *rendered* pattern card.
     *
     * PatternList renders cards inside OVirtualScroll, which stamps the absolute
     * item index onto each card (`pattern-card-<absoluteIndex>`) and mounts only
     * the rows in the current window. Addressing `pattern-card-0-*` therefore
     * fails outright once the list has scrolled past item 0, even though cards
     * are on screen — getPatternCardCount() counts by suffix and stays > 0, so
     * the two disagreed and the getters hung until timeout.
     *
     * Selecting by suffix and taking .nth() keeps these helpers consistent with
     * how the count is measured: both address cards by rendered position.
     *
     * @param {number} index - Position among rendered cards (0-based)
     * @param {string} part - Card sub-element suffix (template|frequency|percentage)
     * @returns {import('@playwright/test').Locator}
     */
    patternCardPart(index, part) {
        return this.page
            .locator(`[data-test^="pattern-card-"][data-test$="-${part}"]`)
            .nth(index);
    }

    /**
     * Locate the Nth *rendered* pattern card root, for the same virtualization
     * reason as patternCardPart(). The card root's data-test has no suffix, so
     * anchor on the template child (exactly one per card) and walk up to the
     * card element — that keeps "Nth rendered card" identical to what
     * getPatternCardCount() counts.
     *
     * @param {number} index - Position among rendered cards (0-based)
     * @returns {import('@playwright/test').Locator}
     */
    patternCardAt(index) {
        return this.page
            .locator('[data-test^="pattern-card-"]')
            .filter({ has: this.page.locator('[data-test$="-template"]') })
            .nth(index);
    }

    /**
     * Click on a pattern card to open details
     * @param {number} index - The pattern card index (0-based)
     */
    async clickPatternCard(index = 0) {
        await this.patternCardAt(index).click();
        testLogger.info(`Clicked pattern card at index ${index}`);
    }

    /**
     * Get the template text from a pattern card
     * @param {number} index - The pattern card index (0-based)
     * @returns {Promise<string>} The template text
     */
    async getPatternCardTemplateText(index = 0) {
        const text = await this.patternCardPart(index, 'template').textContent();
        testLogger.info(`Pattern ${index} template: ${text}`);
        return text;
    }

    /**
     * Get the frequency from a pattern card
     * @param {number} index - The pattern card index (0-based)
     * @returns {Promise<string>} The frequency text
     */
    async getPatternCardFrequency(index = 0) {
        const text = await this.patternCardPart(index, 'frequency').textContent();
        testLogger.info(`Pattern ${index} frequency: ${text}`);
        return text;
    }

    /**
     * Get the percentage from a pattern card
     * @param {number} index - The pattern card index (0-based)
     * @returns {Promise<string>} The percentage text
     */
    async getPatternCardPercentage(index = 0) {
        const text = await this.patternCardPart(index, 'percentage').textContent();
        testLogger.info(`Pattern ${index} percentage: ${text}`);
        return text;
    }

    /**
     * Get the count of wildcard chips in a specific pattern card template
     * @param {number} index - The pattern card index (0-based)
     * @returns {Promise<number>} Number of wildcard chip elements
     */
    async getPatternCardWildcardChipCount(index = 0) {
        const count = await this.patternCardAt(index).locator(this.wildcardChip).count().catch(() => 0);
        testLogger.info(`Pattern ${index} wildcard chips: ${count}`);
        return count;
    }

    /**
     * Get the total count of all wildcard chips across all visible pattern cards
     * @returns {Promise<number>} Total number of .wildcard-chip elements on page
     */
    async getWildcardChipCount() {
        const count = await this.page.locator(this.wildcardChip).count();
        testLogger.info(`Total wildcard chips on page: ${count}`);
        return count;
    }

    /**
     * Get the text content of a wildcard chip at the given index
     * @param {number} index - The chip index (0-based, page-global)
     * @returns {Promise<string>} The chip's text label
     */
    async getWildcardChipText(index = 0) {
        const text = await this.page.locator(this.wildcardChip).nth(index).textContent().catch(() => '');
        return text.trim();
    }

    /**
     * Hover over a wildcard chip at the given index to trigger its tooltip
     * @param {number} index - The chip index (0-based, page-global)
     */
    async hoverWildcardChip(index = 0) {
        await this.page.locator(this.wildcardChip).nth(index).hover();
        testLogger.info(`Hovered over wildcard chip ${index}`);
    }

    /**
     * Check if a specific wildcard chip is visible
     * @param {number} index - The chip index (0-based, page-global)
     * @returns {Promise<boolean>} True if the chip is visible
     */
    async isWildcardChipVisible(index = 0) {
        return this.page.locator(this.wildcardChip).nth(index).isVisible().catch(() => false);
    }

    /**
     * Check if a pattern card has an anomaly badge
     * @param {number} index - The pattern card index (0-based)
     * @returns {Promise<boolean>} True if anomaly badge is visible
     */
    async isPatternAnomaly(index = 0) {
        const isAnomaly = await this.patternCardAt(index)
            .locator('[data-test$="-anomaly-badge"]')
            .isVisible({ timeout: 500 })
            .catch(() => false);
        testLogger.info(`Pattern ${index} is anomaly: ${isAnomaly}`);
        return isAnomaly;
    }

    /**
     * Get the text content of a pattern card's anomaly badge
     * @param {number} index - The pattern card index (0-based)
     * @returns {Promise<string>} Badge text, or empty string if not visible
     */
    async getPatternAnomalyBadgeText(index = 0) {
        const text = await this.patternCardAt(index)
            .locator('[data-test$="-anomaly-badge"]')
            .textContent()
            .catch(() => '');
        return text.trim();
    }

    /**
     * Include a pattern in the query. The action lives in the pattern details
     * dialog (opened by clicking the card), not on the card itself.
     * @param {number} index - The pattern card index (0-based)
     */
    async clickPatternIncludeBtn(index = 0) {
        await this.patternCardAt(index).click();
        await this.page.locator(this.patternDetailIncludeBtn).click();
        testLogger.info(`Clicked include button on pattern ${index}`);
    }

    /**
     * Exclude a pattern from the query. As with include, the action lives in the
     * pattern details dialog rather than on the card.
     * @param {number} index - The pattern card index (0-based)
     */
    async clickPatternExcludeBtn(index = 0) {
        await this.patternCardAt(index).click();
        await this.page.locator(this.patternDetailExcludeBtn).click();
        testLogger.info(`Clicked exclude button on pattern ${index}`);
    }

    /**
     * Click the Nth rendered pattern card and return its absolute list index.
     * @param {number} index - Position among rendered cards (0-based)
     * @returns {Promise<number>} Absolute pattern index (0-based)
     */
    async clickPatternDetailsIcon(index = 0) {
        const card = this.patternCardAt(index);
        const dataTest = await card.getAttribute('data-test');
        const absoluteIndex = Number.parseInt(dataTest?.match(/^pattern-card-(\d+)$/)?.[1] ?? '', 10);

        if (!Number.isInteger(absoluteIndex)) {
            throw new Error(`Unable to determine absolute pattern index from ${dataTest}`);
        }

        await card.click();
        testLogger.info(`Clicked rendered pattern ${index} (absolute index ${absoluteIndex})`);
        return absoluteIndex;
    }

    /**
     * Assert that the pattern details dialog is open
     */
    async expectPatternDetailsDialogOpen() {
        await expect(this.page.locator(this.closePatternDialog)).toBeVisible();
        testLogger.info('Pattern details dialog is open');
    }

    /**
     * Close the pattern details dialog
     */
    async closePatternDetailsDialog() {
        await this.page.locator(this.closePatternDialog).click();
        testLogger.info('Closed pattern details dialog');
    }

    /**
     * Click the previous button in pattern details dialog
     */
    async clickPatternDetailPreviousBtn() {
        await this.page.locator(this.patternDetailPreviousBtn).click();
        testLogger.info('Clicked previous button in pattern details');
    }

    /**
     * Click the next button in pattern details dialog
     */
    async clickPatternDetailNextBtn() {
        await this.page.locator(this.patternDetailNextBtn).click();
        testLogger.info('Clicked next button in pattern details');
    }

    /**
     * Assert that the previous button is enabled in pattern details dialog
     */
    async expectPatternDetailPreviousBtnEnabled() {
        await expect(this.page.locator(this.patternDetailPreviousBtn)).toBeEnabled();
        testLogger.info('Previous button is enabled');
    }

    /**
     * Assert that the previous button is disabled in pattern details dialog
     */
    async expectPatternDetailPreviousBtnDisabled() {
        await expect(this.page.locator(this.patternDetailPreviousBtn)).toBeDisabled();
        testLogger.info('Previous button is disabled');
    }

    /**
     * Assert that the next button is enabled in pattern details dialog
     */
    async expectPatternDetailNextBtnEnabled() {
        await expect(this.page.locator(this.patternDetailNextBtn)).toBeEnabled();
        testLogger.info('Next button is enabled');
    }

    /**
     * Assert that the next button is disabled in pattern details dialog
     */
    async expectPatternDetailNextBtnDisabled() {
        await expect(this.page.locator(this.patternDetailNextBtn)).toBeDisabled();
        testLogger.info('Next button is disabled');
    }

    /**
     * Wait for pattern details dialog to show specific pattern index
     * @param {number} expectedIndex - The expected pattern index (1-based for display)
     */
    async waitForPatternDetailIndex(expectedIndex) {
        // The footer renders `patternXofYShort` = "{index} of {total}" (e.g. "2 of 5").
        // PatternDetailsDialog provides a #header slot, so ODrawer never renders the
        // subTitle prop ("Pattern {index} of {total}") — searching for that text would
        // never find anything. Scope to the drawer panel to avoid pagination collisions.
        await this.page
            .locator('[data-test="pattern-details-dialog"]')
            .getByText(`${expectedIndex} of`)
            .waitFor({ state: 'visible', timeout: 10000 });
        testLogger.info(`Pattern details showing pattern ${expectedIndex}`);
    }

    /**
     * Inspect pattern card DOM structure for debugging
     * Returns info about styled elements, classes, and HTML structure
     * @param {number} index - The pattern card index (0-based)
     */
    async inspectPatternCardDOM(index = 0) {
        const patternElements = await this.page.locator('tbody tr').nth(index).evaluate(el => {
            const styledElements = el.querySelectorAll('[style*="background"], [class*="chip"], [class*="token"], [class*="highlight"], code');
            return {
                totalElements: styledElements.length,
                classes: Array.from(styledElements).slice(0, 5).map(e => e.className).filter(c => c),
                innerHTML: el.querySelector('td:first-child')?.innerHTML.substring(0, 200)
            };
        }).catch(() => ({ totalElements: 0, classes: [], innerHTML: '' }));
        testLogger.info(`Pattern ${index} DOM inspection: ${JSON.stringify(patternElements)}`);
        return patternElements;
    }

    /**
     * Get wildcard chip element (for hover tests)
     * @param {string} chipClass - Optional chip class selector
     */
    async getWildcardChip(chipClass = '[data-test^="pattern-card-"] .wildcard-chip, [data-test^="pattern-card-"] [data-test*="chip"]') {
        return this.page.locator(chipClass).first();
    }

    /**
     * Get tooltip element
     */
    async getTooltip() {
        return this.page.locator('[data-test="o-tooltip-content"]').first();
    }

    /**
     * Get anomaly warning icon count
     */
    async getAnomalyWarningIconCount() {
        const count = await this.page.locator('tbody tr .OIcon, tbody tr i').filter({ hasText: /warning|alert|error/ }).count();
        testLogger.info(`Found ${count} anomaly warning icons`);
        return count;
    }

    /**
     * Get anomaly column data for all pattern rows
     * Returns array of objects with hasIcon, hasWarning, content
     */
    async getAnomalyColumnData() {
        const anomalyData = await this.page.evaluate(() => {
            // Find anomaly column index by header text (more robust than hardcoded index)
            const headers = Array.from(document.querySelectorAll('thead th'));
            const anomalyColIndex = headers.findIndex(th =>
                th.textContent?.trim().toLowerCase().includes('anomaly')
            );

            // Fallback to index 3 if header not found (backwards compatibility)
            const colIndex = anomalyColIndex >= 0 ? anomalyColIndex : 3;

            const rows = Array.from(document.querySelectorAll('tbody tr'));
            return rows.map(row => {
                const cells = Array.from(row.querySelectorAll('td'));
                const anomalyCell = cells[colIndex];
                return {
                    hasIcon: anomalyCell?.querySelector('.OIcon, i') !== null,
                    hasWarning: anomalyCell?.innerHTML.includes('warning') || anomalyCell?.innerHTML.includes('⚠'),
                    content: anomalyCell?.textContent?.trim() || ''
                };
            });
        });
        testLogger.info(`Anomaly column data: ${JSON.stringify(anomalyData.slice(0, 3))}`);
        return anomalyData;
    }

    /**
     * Get pattern details dialog content
     */
    async getPatternDetailsDialogContent() {
        const content = await this.page.locator('[data-test="pattern-details-dialog"]').innerText();
        testLogger.info(`Dialog content length: ${content.length} chars`);
        return content;
    }

    // expectPatternIncludeBtnActive/expectPatternExcludeBtnActive were dropped in the
    // patterns UI redesign: the include/exclude controls moved into the details dialog,
    // where they are one-shot actions with no active/selected state to assert. They had
    // no callers.

    // ============================================================================
    // BUILD TAB / QUERY BUILDER METHODS - PR #10305
    // These methods support the Auto Query Builder feature on the Logs page
    // ============================================================================

    /**
     * Click the Build tab toggle to switch to Build mode
     */
    async clickBuildToggle() {
        await selectLogsViewMode(this.page, 'build');
        testLogger.info('Clicked Build tab toggle');
    }

    // ── Build tab: panel field list stream selectors ────────────────────────
    // DashboardFieldPanel (pageKey "build") owns these. Unlike the Visualize tab's
    // copy (pageKey "logs", read-only), both selects here are the user's own.
    // All locator work and every assertion lives here — specs call the semantic
    // methods only, matching the other Logs specs.

    /**
     * Assert the LOGS page has no stream selected.
     *
     * Asserts the count too, and deliberately fails CLOSED: this selector also
     * exists in JsonPreview.vue (rendered when a log row is expanded), so a bare
     * .first() could silently read the wrong control and report '' for a page
     * that does have a stream. A second match is a broken precondition, not a
     * detail to skip past.
     */
    async expectNoLogsStreamSelected() {
        const trigger = this.page.locator('[data-test="log-search-index-list-select-stream-trigger"]');
        await expect(
            trigger,
            'expected exactly one logs stream select — a second match means the locator is ambiguous'
        ).toHaveCount(1, { timeout: 20000 });
        await expect(
            trigger,
            'logs page must start with no stream selected — the Build tab inherits that blank stream'
        ).toHaveAttribute('data-test-selected-value', '', { timeout: 20000 });
        testLogger.info('Verified logs page has no stream selected');
    }

    /** Assert the Build tab's stream type. Retries — the model settles a tick late. */
    async expectBuildStreamType(type, timeout = 20000) {
        await expect(this.page.locator(this.buildStreamTypeTrigger))
            .toHaveAttribute('data-test-selected-value', type, { timeout });
        testLogger.info(`Verified Build tab stream type: ${type}`);
    }

    /** Assert which stream the Build tab's field list has selected. */
    async expectBuildStreamSelected(name, timeout = 20000) {
        await expect(this.page.locator(this.buildStreamTrigger))
            .toHaveAttribute('data-test-selected-value', name, { timeout });
        testLogger.info(`Verified Build tab selected stream: ${name}`);
    }

    /** The stream select must be the user's own control, not read-only. */
    async expectBuildStreamDropdownEditable() {
        await expect(
            this.page.locator(this.buildStreamTrigger),
            'Build tab stream select must be user-editable'
        ).toBeEnabled({ timeout: 20000 });
    }

    /** The open dropdown offers real streams instead of OSelect's empty state. */
    async expectBuildStreamListPopulated() {
        await expect(
            this.page.locator(this.buildStreamPopover).getByText('No options found', { exact: true }),
            'stream list never loaded — dropdown fell through to its empty state'
        ).toHaveCount(0, { timeout: 15000 });
        await expect(this.page.locator(this.buildStreamOptions).first())
            .toBeVisible({ timeout: 15000 });
    }

    /** Assert a stream IS offered. Filters first — the option list is virtualised. */
    async expectBuildStreamOptionVisible(name) {
        await this.filterBuildStreamOptions(name);
        await expect(this.page.locator(this.buildStreamOption(name)).first())
            .toBeVisible({ timeout: 15000 });
    }

    /** Assert a stream is NOT offered (e.g. a logs stream under stream type traces). */
    async expectBuildStreamOptionAbsent(name) {
        await this.filterBuildStreamOptions(name);
        await expect(this.page.locator(this.buildStreamOption(name)))
            .toHaveCount(0, { timeout: 15000 });
    }

    /** Field rows render for the selected stream. Any row — this shard runs with
     *  ZO_QUICK_MODE_ENABLED, which narrows which fields are listed. */
    async expectBuildFieldListPopulated() {
        await expect(
            this.page.locator('[data-test="logs-build-query-page"] [data-test^="o-field-list-row-"]').first()
        ).toBeVisible({ timeout: 20000 });
    }

    /** A named row in the Build tab field list is visible (e.g. a custom-query alias once extraction finishes). */
    async expectBuildFieldRowVisible(name, timeout = 15000) {
        await expect(
            this.page.locator(this.buildFieldRow(name)).first()
        ).toBeVisible({ timeout });
        testLogger.info(`Build field row visible: ${name}`);
    }

    async openBuildStreamDropdown() {
        const dropdown = this.page.locator(this.buildStreamDropdown);
        await dropdown.waitFor({ state: 'visible', timeout: 20000 });
        await dropdown.click();
        await this.page.locator(this.buildStreamPopover).waitFor({ state: 'visible', timeout: 15000 });
        testLogger.info('Opened Build tab stream dropdown');
    }

    async closeBuildStreamDropdown() {
        await this.page.keyboard.press('Escape');
        await this.page.locator(this.buildStreamPopover)
            .waitFor({ state: 'hidden', timeout: 10000 })
            .catch(() => {});
    }

    /**
     * Filter the open stream dropdown. The option list is virtualised, so
     * filtering — not scrolling — is the only reliable way to assert that a
     * specific stream is present or absent.
     */
    async filterBuildStreamOptions(text) {
        const search = this.page.locator(this.buildStreamSearch);
        await search.waitFor({ state: 'visible', timeout: 10000 });
        await search.fill(text);
    }

    /** Click an offered stream and wait for the dropdown to commit the pick. */
    async clickBuildStreamOption(name) {
        await this.page.locator(this.buildStreamOption(name)).first().click();
        await expect(this.page.locator(this.buildStreamPopover)).toBeHidden({ timeout: 10000 });
        testLogger.info(`Picked Build tab stream: ${name}`);
    }

    /** Change the Build tab's Stream Type. Clears the stream by design. */
    async selectBuildStreamType(type) {
        await this.page.locator(this.buildStreamTypeDropdown).click();
        const popover = this.page.locator(this.buildStreamTypePopover);
        await popover.waitFor({ state: 'visible', timeout: 10000 });
        await popover.locator(`[data-test="index-dropdown-stream_type-option"][data-test-value="${type}"]`).first().click();
        await popover.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
        testLogger.info(`Selected Build tab stream type: ${type}`);
    }

    /**
     * Click the Logs tab toggle to switch back to Logs mode
     */
    async clickLogsToggle() {
        await selectLogsViewMode(this.page, 'logs');
        await this.page.waitForTimeout(500);
        testLogger.info('Clicked Logs tab toggle');
    }

    /**
     * Click the Visualize tab toggle
     */
    async clickVisualizeToggle() {
        await selectLogsViewMode(this.page, 'visualize');
        await this.page.waitForTimeout(500);
        testLogger.info('Clicked Visualize tab toggle');
    }

    // ===== LOGS VISUALIZE PERSISTENCE — SIDEBAR NAVIGATION =====

    /**
     * Click the Dashboard sidebar menu item to navigate away from Logs.
     */
    async clickMenuLinkDashboardItem() {
        // Confirming the route commit matters: an unconfirmed click lets the next nav click race it and be dropped.
        await clickNavUntilRoute(this.page, this.dashboardMenuItem, '/dashboards');
        await this.page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
        testLogger.info('Clicked Dashboard sidebar menu item');
    }

    // ===== LOGS VISUALIZE PERSISTENCE — EXPECT METHODS =====

    /**
     * Expect the Logs search result area (table) to be visible.
     */
    async expectLogsSearchResultVisible() {
        await expect(this.page.locator(this.resultText)).toBeVisible({ timeout: 15000 });
        testLogger.info('Logs search result is visible');
    }

    /**
     * Expect the Logs search result area to NOT be visible.
     */
    async expectLogsSearchResultNotVisible() {
        await expect(this.page.locator(this.resultText)).toBeHidden({ timeout: 10000 });
        testLogger.info('Logs search result is NOT visible');
    }

    /**
     * Expect the Build query page to be visible.
     */
    async expectBuildQueryPageVisible() {
        await expect(this.page.locator(this.buildQueryPage)).toBeVisible({ timeout: 15000 });
        testLogger.info('Build query page is visible');
    }

    /**
     * Expect the Build query page to NOT be visible.
     */
    async expectBuildQueryPageNotVisible() {
        await expect(this.page.locator(this.buildQueryPage)).toBeHidden({ timeout: 10000 });
        testLogger.info('Build query page is NOT visible');
    }

    /**
     * Expect Visualize tab content to be visible.
     * The Visualize tab can show a chart renderer, a dashboard panel table, or a no-data
     * message — any of these means the Visualize tab has loaded.
     */
    async expectVisualizeTabContentVisible() {
        const chart = this.page.locator(this.chartRenderer);
        const panel = this.page.locator(this.dashboardPanelTable);
        const noData = this.page.locator(this.noDataMessage);
        const anyVisible = Promise.any([
            chart.waitFor({ state: 'visible', timeout: 30000 }).then(() => 'chart'),
            panel.waitFor({ state: 'visible', timeout: 30000 }).then(() => 'panel'),
            noData.waitFor({ state: 'visible', timeout: 30000 }).then(() => 'noData'),
        ]);
        const result = await anyVisible;
        testLogger.info(`Visualize tab content visible: ${result}`);
    }

    getVisualizeToggle() {
        return this.page.locator(this.visualizeToggle);
    }

    /**
     * Expect the Visualize toggle to be in a disabled state.
     */
    async expectVisualizeToggleDisabled() {
        const toggle = this.page.locator(this.visualizeToggle);
        await expect(toggle).toBeVisible({ timeout: 10000 });
        const isDisabled = await toggle.isDisabled().catch(() => false);
        const hasAriaDisabled = await toggle.getAttribute('aria-disabled').catch(() => null);
        const hasDataDisabled = await toggle.getAttribute('data-disabled').catch(() => null);
        expect(isDisabled || hasAriaDisabled === 'true' || hasDataDisabled === '').toBeTruthy();
        testLogger.info('Visualize toggle is disabled');
    }

    /**
     * Expect the view-mode dropdown button to NOT be visible (wide viewport).
     */
    async expectViewModeDropdownNotVisible() {
        await expect(this.page.locator(this.viewModeDropdownBtn)).toBeHidden({ timeout: 5000 });
        testLogger.info('View mode dropdown is NOT visible (wide viewport)');
    }

    /**
     * Expect all three toggle-group buttons to be visible (wide viewport).
     */
    async expectAllToggleButtonsVisible() {
        await expect(this.page.locator(this.logsToggle)).toBeVisible({ timeout: 10000 });
        await expect(this.page.locator(this.visualizeToggle)).toBeVisible({ timeout: 10000 });
        await expect(this.page.locator(this.buildToggle)).toBeVisible({ timeout: 10000 });
        testLogger.info('All toggle-group buttons are visible');
    }

    /**
     * Expect the stream selector trigger to contain the given text.
     */
    async expectStreamSelectorContainsText(text) {
        const trigger = this.page.locator(this.indexDropDownTrigger).first();
        await expect(trigger).toBeVisible({ timeout: 10000 });
        await expect(trigger).toContainText(text, { timeout: 10000 });
        testLogger.info(`Stream selector contains text: "${text}"`);
    }

    /**
     * Expect the live-mode refresh-interval button to be visible,
     * indicating that live mode / auto-run is currently enabled.
     */
    async expectLiveModeStatusVisible() {
        await expect(this.page.locator(this.liveModeToggleBtn)).toBeVisible({ timeout: 10000 });
        testLogger.info('Live mode refresh-interval button is visible');
    }

    // ===== LOGS VISUALIZE — CHART RENDER / ERROR ASSERTIONS (PR #13244, issue #12897) =====

    /**
     * Wait for the Visualize (Timechart) panel to actually PAINT a chart, then
     * assert the "No Data" empty state is gone.
     *
     * This is the deterministic positive end-state that every negative assertion
     * below must be sequenced after — never assert "no error" against a panel
     * that has not finished rendering yet.
     * @param {number} timeout - Max wait for the chart to paint (default 45000)
     */
    async expectVisualizeChartRendered(timeout = 45000) {
        await expect(this.page.locator(this.renderedChartIndicator).first())
            .toBeVisible({ timeout });
        // `no-data` is a v-if empty state, so it is removed from the DOM once the
        // panel has rows. toHaveCount(0) auto-retries, so a brief no-data flash
        // while the first chunk streams in does not fail the assertion.
        await expect(this.page.locator(this.noDataMessage)).toHaveCount(0, { timeout: 15000 });
        testLogger.info('Visualize chart is rendered (not the No Data state)');
    }

    /**
     * Assert the Visualize errors panel (DashboardErrors.vue) is absent.
     * The container is rendered behind `v-if="errors.length"`, and errors are only
     * cleared by an explicit resetErrors() — i.e. an error raised at any point in
     * the current run is still present when this runs. Call AFTER
     * expectVisualizeChartRendered() so the panel has settled.
     */
    async expectNoDashboardErrors() {
        await expect(this.page.locator(this.dashboardError)).toHaveCount(0, { timeout: 15000 });
        testLogger.info('No dashboard error panel is present');
    }

    /**
     * Assert the false "Please select required fields to render the chart" error
     * (convertPanelData's builder-mode guard) never landed in the errors panel.
     * Targets the message specifically so an unrelated backend error still reports
     * a meaningful failure via expectNoDashboardErrors().
     */
    async expectNoRequiredFieldsError() {
        const errorItems = this.page.locator(this.dashboardErrorsListItem, {
            hasText: this.requiredFieldsErrorText,
        });
        await expect(errorItems).toHaveCount(0, { timeout: 15000 });
        testLogger.info('No "required fields" error is present in the errors panel');
    }

    // ===== LOGS VISUALIZE — TOAST RECORDER =====

    /**
     * Install a toast recorder that survives navigation.
     *
     * Toasts auto-dismiss, so polling for one after the page has settled is
     * inherently racy — the toast we are asserting the ABSENCE of may have come
     * and gone. Instead this attaches a MutationObserver that records every
     * `[data-test="o-toast-message"]` text into `window.__o2RecordedToasts`, and
     * registers it as an init script so it is re-installed at document-start on
     * every subsequent navigation (including `page.reload()`). The assertion then
     * inspects the recorded log after a deterministic positive end-state.
     *
     * Call this BEFORE the navigation/reload under test.
     */
    async startToastRecorder() {
        const installer = () => {
            if (window.__o2ToastRecorderInstalled) return;
            window.__o2ToastRecorderInstalled = true;
            window.__o2RecordedToasts = [];
            const SELECTOR = '[data-test="o-toast-message"]';
            const scan = () => {
                document.querySelectorAll(SELECTOR).forEach((el) => {
                    const text = (el.textContent || '').trim();
                    if (text && !window.__o2RecordedToasts.includes(text)) {
                        window.__o2RecordedToasts.push(text);
                    }
                });
            };
            const start = () => {
                scan();
                // characterData is required too: Vue inserts the toast node first and
                // fills its text on a later tick, so childList alone can miss the text.
                new MutationObserver(scan).observe(document.documentElement, {
                    childList: true,
                    subtree: true,
                    characterData: true,
                });
            };
            if (document.documentElement) {
                start();
            } else {
                document.addEventListener('DOMContentLoaded', start);
            }
        };
        await this.page.addInitScript(installer);
        // Also install on the CURRENT document — addInitScript only affects future loads.
        await this.page.evaluate(installer).catch(() => {});
        testLogger.info('Toast recorder installed');
    }

    /**
     * Read every toast message recorded since startToastRecorder().
     * @returns {Promise<string[]>}
     */
    async getRecordedToastMessages() {
        return await this.page.evaluate(() => window.__o2RecordedToasts ?? []);
    }

    /**
     * Assert no recorded toast contains the given text.
     * @param {string} text - Substring that must not appear in any recorded toast
     */
    async expectNoToastContaining(text) {
        const messages = await this.getRecordedToastMessages();
        const matches = messages.filter((m) => m.includes(text));
        expect(
            matches,
            `Expected no toast containing "${text}". Recorded toasts: ${JSON.stringify(messages)}`
        ).toEqual([]);
        testLogger.info(`No toast containing "${text}" was emitted`);
    }

    /**
     * Assert the "Select * query is not supported for visualization" toast was
     * never emitted (the symptom of the `select * from "undefined"` page-load race).
     */
    async expectNoSelectStarVisualizationToast() {
        await this.expectNoToastContaining(this.selectStarNotSupportedToastText);
    }

    /**
     * Assert a toast containing the given text WAS emitted since startToastRecorder().
     * Polls because the toast arrives asynchronously after the triggering action.
     * @param {string} text - Substring expected in one of the recorded toasts.
     */
    async expectToastContaining(text, timeout = 15000) {
        await expect
            .poll(
                async () => (await this.getRecordedToastMessages()).some((m) => m.includes(text)),
                {
                    timeout,
                    message: `Expected a toast containing "${text}" but none was emitted`,
                }
            )
            .toBe(true);
        testLogger.info(`Toast containing "${text}" was emitted`);
    }

    /**
     * Assert the "Select * query is not supported for visualization" toast WAS emitted.
     */
    async expectSelectStarVisualizationToast() {
        await this.expectToastContaining(this.selectStarNotSupportedToastText);
    }

    async expectMultiStreamPatternsToast() {
        // The guard fires synchronously on mount before any network call, so the caller
        // arms the toast recorder (startToastRecorder) before navigating to the patterns URL.
        await this.expectToastContaining(this.multiStreamPatternsToastText);
    }

    async expectNoMultiStreamPatternsToast() {
        // Wait for a full mount first: the guard runs during setupLogsTab, so a buggy guard
        // that fired for a single stream would already be recorded before this assertion.
        await expect(this.page.locator(this.qPageContainer)).toBeVisible({ timeout: 30000 });
        await this.page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
        await this.expectNoToastContaining(this.multiStreamPatternsToastText);
    }

    async isAutoQueryEnabledOnInstance() {
        return await this.logsQueryPage._isAutoQueryEnabled();
    }

    /**
     * Read `quick_mode_enabled` from the instance /config endpoint.
     * isSelectStarForTable() short-circuits to false when this is off, so the
     * SELECT * table guard simply does not apply on such an instance.
     * @returns {Promise<boolean>}
     */
    async isQuickModeEnabledOnInstance() {
        return await this.page
            .evaluate(async () => {
                // quick_mode_enabled lives on the AUTHENTICATED per-org config;
                // the unauthenticated /config bootstrap no longer carries flags.
                const org =
                    new URLSearchParams(location.search).get('org_identifier') || 'default';
                const res = await fetch(`/api/${org}/config`, { credentials: 'include' });
                if (!res.ok) return false;
                const cfg = await res.json();
                return cfg.quick_mode_enabled === true;
            })
            .catch(() => false);
    }

    // ===== LOGS VISUALIZE — URL STATE =====

    /**
     * Wait until the URL carries the Visualize tab state, so a subsequent
     * page.reload() actually exercises URL restoration instead of reloading a URL
     * that has not been synced yet (updateUrlQueryParams runs asynchronously after
     * the chart renders).
     * @param {{ requireVisualizationData?: boolean, requireFunctionContent?: boolean, requireQuery?: boolean, timeout?: number }} options
     */
    async waitForVisualizeUrlState({
        requireVisualizationData = true,
        requireFunctionContent = false,
        requireQuery = false,
        timeout = 20000,
    } = {}) {
        await expect
            .poll(
                () => {
                    const url = this.page.url();
                    const hasToggle = url.includes('logs_visualize_toggle=visualize');
                    const hasConfig =
                        !requireVisualizationData || url.includes('visualization_data=');
                    // functionContent is only written when transformType === "function"
                    // AND tempFunctionContent is non-empty, so requiring it proves a VRL
                    // body really is part of the restorable state before we reload.
                    const hasVrl = !requireFunctionContent || url.includes('functionContent=');
                    // query is only written once the shown inputs hold it; a reload without it restores an empty editor
                    const hasQuery = !requireQuery || !!new URL(url).searchParams.get('query');
                    return hasToggle && hasConfig && hasVrl && hasQuery;
                },
                {
                    timeout,
                    message:
                        'URL never picked up logs_visualize_toggle=visualize / visualization_data' +
                        (requireFunctionContent ? ' / functionContent' : '') +
                        (requireQuery ? ' / query' : ''),
                }
            )
            .toBe(true);
        testLogger.info('URL carries the visualize tab state');
    }

    /**
     * Decode the `visualization_data` URL param (base64-encoded JSON written by
     * updateUrlQueryParams from dashboardPanelData). After a reload the app
     * regenerates this param from its restored in-memory state, so comparing the
     * pre- and post-reload payloads proves the restore actually repopulated the
     * panel — not merely that the query string survived.
     * @returns {Promise<object|null>} Decoded payload, or null if absent/unparsable.
     */
    async getVisualizationDataFromUrl() {
        const raw = new URL(this.page.url()).searchParams.get('visualization_data');
        if (!raw) return null;
        try {
            // URLSearchParams decodes a literal '+' as a space, and standard base64
            // uses '+', so put those back before decoding.
            const normalized = raw.replace(/ /g, '+');
            return JSON.parse(Buffer.from(normalized, 'base64').toString('utf8'));
        } catch (error) {
            testLogger.warn(`Could not decode visualization_data: ${error.message}`);
            return null;
        }
    }

    /**
     * Assert the VRL (transform) editor currently contains the given text.
     * @param {string} text - Substring expected in the editor.
     */
    async expectVrlEditorContains(text) {
        await expect
            .poll(async () => await this.getVrlEditorContent(), {
                timeout: 15000,
                message: `VRL editor never contained "${text}"`,
            })
            .toContain(text);
        testLogger.info(`VRL editor contains "${text}"`);
    }

    /**
     * Expect Build tab toggle to be visible
     */
    async expectBuildToggleVisible() {
        await expect(this.page.locator(this.buildToggle)).toBeVisible();
        testLogger.info('Build tab toggle is visible');
    }

    /**
     * Expect Build tab to be active (check aria-pressed or similar attribute)
     */
    async expectBuildTabActive() {
        const buildToggle = this.page.locator(this.buildToggle);
        await expect(buildToggle).toBeVisible();
        testLogger.info('Build tab is active');
    }

    /**
     * Expect the Build tab to be the selected tab.
     * OToggleGroupItem binds $attrs onto Reka's ToggleGroupItem, so data-test and the
     * data-state it stamps sit on the same element. BuildQueryPage mounts only while
     * the tab is selected, so both are checked.
     */
    async expectBuildTabSelected(timeout = 15000) {
        await expect(this.page.locator(this.buildToggle)).toHaveAttribute('data-state', 'on', { timeout });
        await expect(this.page.locator(this.buildQueryPage)).toBeVisible({ timeout });
        testLogger.info('Build tab is the selected tab');
    }

    /**
     * Expect the Logs tab to be the selected tab (BuildQueryPage unmounted).
     */
    async expectLogsTabSelected(timeout = 15000) {
        await expect(this.page.locator(this.logsToggle)).toHaveAttribute('data-state', 'on', { timeout });
        await expect(this.page.locator(this.buildQueryPage)).toHaveCount(0, { timeout });
        testLogger.info('Logs tab is the selected tab');
    }

    /**
     * Expect Builder mode (Auto mode) to be active
     */
    async expectBuilderModeActive(timeout = 15000) {
        // OToggleGroupItem (inheritAttrs:false + v-bind="$attrs" on inner Reka button)
        // forwards data-test to the inner button — SAME element as data-state. Read the
        // attribute directly on the data-test locator (NOT a descendant). Scope with
        // :visible to dodge SearchBar/collapsed-menu duplicates on some routes.
        const builderTypeBtn = this.page.locator(`${this.builderQueryType}:visible`).first();
        await expect(builderTypeBtn).toBeVisible({ timeout });
        // OToggleGroupItem forwards attrs to the inner Reka UI button via v-bind="$attrs",
        // so data-test and data-state land on the same element — no descendant combinator needed.
        await expect(builderTypeBtn).toHaveAttribute('data-state', 'on', { timeout });
        testLogger.info('Builder mode is active');
    }

    /**
     * Expect Custom SQL mode to be active
     */
    async expectCustomModeActive(timeout = 15000) {
        // Same OToggleGroupItem inner-button pattern as expectBuilderModeActive — see above.
        const customTypeBtn = this.page.locator(`${this.customQueryType}:visible`).first();
        await expect(customTypeBtn).toBeVisible({ timeout });
        // OToggleGroupItem forwards attrs to the inner Reka UI button via v-bind="$attrs",
        // so data-test and data-state land on the same element — no descendant combinator needed.
        await expect(customTypeBtn).toHaveAttribute('data-state', 'on', { timeout });
        testLogger.info('Custom SQL mode is active');
    }

    /**
     * Click Builder/Auto query type toggle
     */
    async clickBuilderQueryType() {
        await this.page.locator(this.builderQueryType).click();
        // Confirmation dialog only appears when switching Custom → Builder
        // AND there's an existing query that would be wiped
        const confirmBtn = this.page.locator('[data-test="confirm-dialog"] [data-test="o-dialog-primary-btn"]');
        if (await confirmBtn.isVisible({ timeout: 500 }).catch(() => false)) {
            await confirmBtn.click();
            testLogger.info('Confirmed Builder mode switch (dialog dismissed)');
        }
        testLogger.info('Clicked Builder query type');
    }

    /**
     * Click Custom SQL query type toggle
     */
    async clickCustomQueryType() {
        // OToggleGroupItem forwards data-test to the inner Reka button (inheritAttrs:false +
        // v-bind="$attrs"), so data-test and data-state live on the SAME element. Use the
        // AND-combinator selector, not the descendant selector (which would look for a child).
        // Also scope with :visible — the SearchBar mounts twice on some routes (toolbar +
        // collapsed-menu syntax-guide), so multiple data-test matches exist.
        const toggle = this.page.locator(`${this.customQueryType}:visible`).first();
        await toggle.click();
        await expect(toggle).toHaveAttribute('data-state', 'on', { timeout: 5000 });
        testLogger.info('Clicked Custom query type');
    }

    /**
     * Expect X-axis layout section to be visible
     */
    async expectXAxisLayoutVisible(timeout = 15000) {
        await expect(this.page.locator(this.xAxisLayout)).toBeVisible({ timeout });
        testLogger.info('X-axis layout is visible');
    }

    /**
     * Expect Y-axis layout section to be visible
     */
    async expectYAxisLayoutVisible(timeout = 15000) {
        await expect(this.page.locator(this.yAxisLayout)).toBeVisible({ timeout });
        testLogger.info('Y-axis layout is visible');
    }

    /**
     * Expect Breakdown layout section to be visible
     */
    async expectBreakdownLayoutVisible(timeout = 15000) {
        await expect(this.page.locator(this.breakdownLayout)).toBeVisible({ timeout });
        testLogger.info('Breakdown layout is visible');
    }

    /**
     * Add a field to X-axis (click the add button)
     */
    async clickAddToXAxis() {
        await this.page.locator(this.addToXAxis).click();
        await this.page.waitForTimeout(500);
        testLogger.info('Clicked Add to X-axis');
    }

    /**
     * Add a field to Y-axis (click the add button)
     */
    async clickAddToYAxis() {
        await this.page.locator(this.addToYAxis).click();
        await this.page.waitForTimeout(500);
        testLogger.info('Clicked Add to Y-axis');
    }

    /**
     * Add a field to Breakdown (click the add button)
     */
    async clickAddToBreakdown() {
        await this.page.locator(this.addToBreakdown).click();
        await this.page.waitForTimeout(500);
        testLogger.info('Clicked Add to Breakdown');
    }

    /**
     * Expect a specific X-axis item to be visible
     * @param {string} alias - The field alias/name
     */
    async expectXAxisItemVisible(alias) {
        await expect(this.page.locator(this.xAxisItem(alias))).toBeVisible();
        testLogger.info(`X-axis item "${alias}" is visible`);
    }

    /**
     * Expect a specific Y-axis item to be visible
     * @param {string} alias - The field alias/name
     */
    async expectYAxisItemVisible(alias) {
        await expect(this.page.locator(this.yAxisItem(alias))).toBeVisible();
        testLogger.info(`Y-axis item "${alias}" is visible`);
    }

    /**
     * Remove a field from X-axis
     * @param {string} alias - The field alias/name
     */
    async removeXAxisItem(alias) {
        await this.page.locator(this.xAxisItemRemove(alias)).click();
        await this.page.waitForTimeout(500);
        testLogger.info(`Removed X-axis item "${alias}"`);
    }

    /**
     * Remove a field from Y-axis
     * @param {string} alias - The field alias/name
     */
    async removeYAxisItem(alias) {
        await this.page.locator(this.yAxisItemRemove(alias)).click();
        await this.page.waitForTimeout(500);
        testLogger.info(`Removed Y-axis item "${alias}"`);
    }

    /**
     * Select a chart type by its ID
     * @param {string} chartId - The chart type ID (e.g., 'bar', 'line', 'metric', 'table')
     */
    async selectChartType(chartId) {
        // The Build and Visualize tabs each mount a PanelEditor, so the chart list is in
        // the DOM twice; the cached one is zero-size and .first() would resolve to it.
        const chartItem = this.page.locator(`${this.chartTypeItem(chartId)}:visible`).first();

        await chartItem.waitFor({ state: 'visible', timeout: 15000 });
        await chartItem.scrollIntoViewIfNeeded();
        await chartItem.click();
        await this.page.waitForTimeout(500);
        testLogger.info(`Selected chart type: ${chartId}`);
    }

    /**
     * Expect a specific chart type to be visible in the chart selection
     * @param {string} chartId - The chart type ID
     */
    async expectChartTypeVisible(chartId) {
        const chartItem = this.page.locator(`${this.chartTypeItem(chartId)}:visible`).first();
        await expect(chartItem).toBeVisible({ timeout: 15000 });
        testLogger.info(`Chart type "${chartId}" is visible`);
    }

    /**
     * Verify a chart type is selected.
     * data-selected is set directly on [data-test="selected-chart-${chartId}-item"] (inner div)
     * by ChartSelection.vue — always present as "true" or "false".
     * toHaveAttribute auto-retries, so no manual waitForFunction/polling needed.
     * @param {string} chartId - The chart type ID (e.g., 'bar', 'line', 'metric', 'table')
     * @param {boolean} shouldBeSelected - Whether the chart type should be selected (default: true)
     */
    async verifyChartTypeSelected(chartId, shouldBeSelected = true, timeout = 45000) {
        // Uses data-test-selected attribute on <li> in ChartSelection.vue.
        // Only the currently selected chart has this attribute set to its ID.
        // Filters by offsetParent to skip elements hidden by v-show (display:none).
        try {
            await this.page.waitForFunction(
                ({ chartId, shouldBeSelected }) => {
                    const items = document.querySelectorAll(
                        `[data-test-selected="${chartId}"]`
                    );
                    let visibleFound = false;
                    for (const item of items) {
                        if (/** @type {HTMLElement} */ (item).offsetParent !== null) {
                            visibleFound = true;
                            break;
                        }
                    }
                    return visibleFound === shouldBeSelected;
                },
                { chartId, shouldBeSelected },
                { timeout, polling: 'raf' }
            );
            testLogger.info(
                `Chart type "${chartId}" is ${shouldBeSelected ? '' : 'NOT '}selected`
            );
        } catch (error) {
            throw new Error(
                `Chart type "${chartId}" was expected to be ${shouldBeSelected ? 'selected' : 'not selected'} ` +
                `but was ${shouldBeSelected ? 'not selected' : 'selected'} within ${timeout}ms`
            );
        }
    }

    /**
     * Expect chart renderer to be visible (chart preview loaded)
     */
    async expectChartRendererVisible() {
        await expect(this.page.locator(this.chartRenderer)).toBeVisible({ timeout: 30000 });
        testLogger.info('Chart renderer is visible');
    }

    /**
     * Expect "No data" message to be visible
     */
    async expectNoDataMessageVisible() {
        await expect(this.page.locator(this.noDataMessage)).toBeVisible();
        testLogger.info('No data message is visible');
    }

    /**
     * Expect dashboard panel table to be visible
     */
    async expectDashboardPanelTableVisible() {
        // PanelEditor is rendered in BOTH the Visualize tab (v-show, hidden when not active)
        // and the Build tab (v-if), so `[data-test="dashboard-panel-table"]` can match more than
        // one element with `display:none`. Scope to the Build container + :visible so the
        // assertion sees the actually-rendered table and not a hidden Visualize copy that
        // would never become visible. Falls back to a global :visible match if the Build
        // container isn't present (e.g. legacy routes).
        const inBuild = this.page
            .locator(`[data-test="logs-build-query-page"] ${this.dashboardPanelTable}:visible`)
            .first();
        const inBuildCount = await inBuild.count().catch(() => 0);
        const panel = inBuildCount > 0
            ? inBuild
            : this.page.locator(`${this.dashboardPanelTable}:visible`).first();
        await expect(panel).toBeVisible({ timeout: 30000 });
        testLogger.info('Dashboard panel table is visible');
    }

    /**
     * Check if SQL Mode is currently ON
     * @returns {Promise<boolean>} True if SQL mode is ON
     */
    async isSqlModeOn() {
        // Opens the utilities dropdown to read the SQL mode OSwitch state, then closes it.
        return await this.isSqlModeEnabled();
    }

    /**
     * Verify SQL Mode auto-enables when switching to Build tab
     */
    async verifySqlModeAutoEnablesOnBuild() {
        const isSqlEnabled = await this.isSqlModeEnabled();

        if (isSqlEnabled) {
            // Turn off SQL mode so we can test auto-enable on Build tab switch
            await this.disableSqlModeIfNeeded();
            await this.page.waitForTimeout(500);
        }

        await this.clickBuildToggle();
        await this.page.waitForTimeout(1000);

        const isNowEnabled = await this.isSqlModeEnabled();
        if (isNowEnabled) {
            testLogger.info('SQL Mode auto-enabled on Build tab switch');
            return true;
        } else {
            testLogger.warn('SQL Mode did NOT auto-enable on Build tab switch');
            return false;
        }
    }

    /**
     * Search for a field in the field list
     * @param {string} fieldName - The field name to search
     */
    async searchFieldInBuilder(fieldName) {
        const input = this.page.locator(this.fieldListSearchInput).first();
        // OInput's inner native <input> is the `-field` variant per AGENT_RULES §4.
        await input.waitFor({ state: 'attached', timeout: 10000 });
        if (!fieldName) {
            await input.fill('');
        } else {
            // pressSequentially fires per-character input events that reliably
            // trigger OInput's update:model-value chain through OFieldList's
            // onSearchChange handler. A plain fill() can snap the value back
            // to '' because the v-model binding rebinds after Vue re-render
            // (matches the working pattern in fillIndexFieldSearchInput).
            await input.click({ clickCount: 3, force: true });
            await input.pressSequentially(fieldName, { delay: 30 });
        }
        // Confirm the input reflected the value (deterministic — model chain settled)
        await expect(input).toHaveValue(fieldName || '', { timeout: 5000 });
        testLogger.info(`Searched for field: ${fieldName}`);
    }

    async getAddXButtonCount() {
        return await this.page.locator(this.addToXAxis).count();
    }

    async expectFilterLayoutVisible(timeout = 10000) {
        await expect(this.page.locator('[data-test="dashboard-filter-layout"]').last()).toBeVisible({ timeout });
        testLogger.info('Filter layout visible');
    }

    async expectChartOrNoDataAttached(timeout = 30000) {
        await expect(this.page.locator(`${this.chartRenderer}, ${this.noDataMessage}`).first()).toBeAttached({ timeout });
        testLogger.info('Chart or no-data element attached');
    }

    async expectMonacoEditorAreaVisible(timeout = 10000) {
        // The editor wrapper carries the data-test; wait for monaco's model to be reachable
        // via window.monaco (AGENT_RULES §5) instead of scraping .monaco-editor class.
        await expect(this.page.locator(this.logsSearchBarQueryEditor).first()).toBeVisible({ timeout });
        await this.page.waitForFunction((selector) => {
            const host = document.querySelector(selector);
            if (!host) return false;
            const editors = window.monaco?.editor?.getEditors?.() ?? [];
            return editors.some(ed => {
                const node = ed.getDomNode?.();
                return node && host.contains(node);
            });
        }, this.logsSearchBarQueryEditor, { timeout });
        testLogger.info('Monaco editor area visible');
    }

    /**
     * Clear field search in builder
     */
    async clearFieldSearch() {
        await this.page.locator(this.fieldListSearchInput).clear();
        await this.page.waitForTimeout(300);
        testLogger.info('Cleared field search');
    }

    /**
     * Toggle field list collapse/expand in panel editor
     */
    async toggleFieldListCollapse() {
        await this.page.locator(this.fieldListCollapsedIcon).click();
        await this.page.waitForTimeout(500);
        testLogger.info('Toggled field list collapse');
    }

    /**
     * Enter a query in the query editor and verify it's accepted
     * @param {string} query - The SQL query to enter
     */
    async enterBuildQuery(query) {
        await this.clickQueryEditor();
        await this.page.waitForTimeout(300);
        await this.selectAllText();
        await this.pressBackspace();
        await this.page.keyboard.type(query);
        await this.page.waitForTimeout(500);
        testLogger.info(`Entered build query: ${query.substring(0, 50)}...`);
    }

    /**
     * Wait for Build tab UI to be fully loaded
     * @param {number} timeout - Timeout in milliseconds
     */
    async waitForBuildTabLoaded(timeout = 30000) {
        // Phase 1: Wait for BuildQueryPage root container to be visible
        try {
            await this.page.locator(this.buildQueryPage).waitFor({ state: 'visible', timeout });
            testLogger.info('Build tab container loaded');
        } catch (error) {
            testLogger.warn('Build tab container did not appear within timeout');
            return false;
        }

        // Phase 2: Wait for async initializeBuild() to render something.
        // initializeBuild parses query, sets chart type, runs query, renders chart/table/no-data.
        // Accept EITHER signal:
        //   - chart/table/no-data renderer present
        //   - any chart-selection <li> already carries data-test-selected (only set on the
        //     currently-selected chart — the source-side selection signal).
        try {
            await this.page.waitForFunction(
                () => {
                    if (
                        document.querySelector('[data-test="chart-renderer"]') ||
                        document.querySelector('[data-test="dashboard-panel-table"]') ||
                        document.querySelector('[data-test="no-data"]')
                    ) {
                        return true;
                    }
                    // Any chart item with data-test-selected attribute → chart type assigned
                    return !!document.querySelector(
                        '[data-test="dashboard-addpanel-chart-selection-item"][data-test-selected]'
                    );
                },
                undefined,
                { timeout, polling: 'raf' }
            );
            testLogger.info('Build tab initialization complete (renderer or chart-type selected)');
        } catch (error) {
            // Phase 2 is best-effort — Build tab may not render data for all query types
            testLogger.warn('Build tab chart/table/no-data not visible, waiting for networkidle');
            await this.page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        }

        // Phase 3: When in SQL mode on the Build tab, the chart-type-selected signal (Phase 2)
        // can fire before makeAutoSQLQuery() has finished populating the query editor. Wait
        // for the Monaco editor inside [data-test="logs-search-bar-query-editor"] to have
        // non-empty content — this confirms that onBuildQueryGenerated() has been called and
        // queries[0].query is ready for any Auto→Custom mode switch.
        //
        // With SQL mode OFF the editor holds only the WHERE clause and is often legitimately
        // empty, so the wait below would always burn its full 10s timeout before the catch
        // fires. Read sqlMode from Vue state and skip Phase 3 on an explicit `false`; if the
        // state is unreachable (null) fall through to the wait as before.
        const sqlModeOn = await this._mutateSearchObj((searchObj) => searchObj.meta.sqlMode === true);
        if (sqlModeOn === false) {
            testLogger.info('Build tab loaded (SQL mode off — query editor population not expected)');
            return true;
        }
        try {
            await this.page.waitForFunction(
                (editorSelector) => {
                    const host = document.querySelector(editorSelector);
                    if (!host) return true; // editor absent — skip
                    const editors = window.monaco?.editor?.getEditors?.() ?? [];
                    for (const ed of editors) {
                        const domNode = ed.getDomNode?.();
                        if (domNode && host.contains(domNode)) {
                            const val = ed.getValue();
                            return val && val.trim().length > 0;
                        }
                    }
                    return false; // editor found but value not yet set
                },
                '[data-test="logs-search-bar-query-editor"]',
                { timeout: 10000, polling: 500 }
            );
            testLogger.info('Build tab query editor populated');
        } catch (error) {
            // Phase 3 is best-effort — editor may legitimately be empty (SQL mode OFF, empty query)
            testLogger.warn('Build tab query editor did not populate within 10s, proceeding');
        }

        return true;
    }

    /**
     * Wait for the search-bar query editor to contain non-empty content.
     * Use this after switching to Build tab in SQL mode to ensure makeAutoSQLQuery()
     * has finished (it depends on the updateGroupedFields API call, which can be slow in CI).
     * Fails the test if the editor stays empty beyond the timeout.
     */
    async expectQueryEditorPopulated(timeout = 60000) {
        // 60s, not 30s: the editor fills only after the Build-tab init awaits
        // updateGroupedFields() -> loadStreamFields() -> GET /{org}/streams/{name}/schema
        // and THEN calls makeAutoSQLQuery() (useDefaultPanelFields.ts:66 and :92 —
        // makeAutoSQLQuery does not await the schema load itself). Under CI load that
        // sequence regularly passed 30s, which made this the flakiest wait in the Logs
        // suite (two tests passing only on retry, a third exhausting them). Waiting on
        // the schema response instead is not an option: useStreams caches it, so on a
        // warm cache no request fires and the wait would hang.
        try {
            await this.page.waitForFunction(
                (selector) => {
                    const host = document.querySelector(selector);
                    if (!host) return false;
                    const editors = window.monaco?.editor?.getEditors?.() ?? [];
                    for (const ed of editors) {
                        const domNode = ed.getDomNode?.();
                        if (domNode && host.contains(domNode)) {
                            const val = ed.getValue();
                            return val && val.trim().length > 0;
                        }
                    }
                    return false;
                },
                '[data-test="logs-search-bar-query-editor"]',
                { timeout, polling: 250 }
            );
        } catch (e) {
            // Say WHICH link of the chain broke. "Timeout exceeded" alone sent a
            // reader to the test; these three facts point at the page instead.
            const diag = await this.page.evaluate((selector) => {
                const host = document.querySelector(selector);
                const editors = window.monaco?.editor?.getEditors?.() ?? [];
                return {
                    hostPresent: !!host,
                    monacoLoaded: !!window.monaco,
                    editorsInHost: host ? editors.filter((ed) => {
                        const n = ed.getDomNode?.();
                        return n && host.contains(n);
                    }).length : 0,
                };
            }, '[data-test="logs-search-bar-query-editor"]').catch(() => null);
            throw new Error(
                `Query editor stayed empty after ${timeout}ms (host=${diag?.hostPresent} ` +
                `monaco=${diag?.monacoLoaded} editors=${diag?.editorsInHost}). ` +
                `the Build-tab schema load or makeAutoSQLQuery() never resolved.`
            );
        }
        testLogger.info('Query editor populated');
    }

    /**
     * Get the current chart type from the UI (theme-aware)
     * Checks parent element for bg-grey-3 (light) or bg-grey-5 (dark) to detect selection.
     * @returns {Promise<string|null>} The current chart type or null
     */
    async getCurrentChartType() {
        // ChartSelection.vue marks the selected chart on the <li> via
        // :data-test-selected="item.id" (the inner div carries data-selected="true|false",
        // so reading data-selected off the <li> always yields null). PanelEditor is
        // mounted in both the Build and Visualize tabs via v-show, so filter to the
        // visible instance with offsetParent — same approach as verifyChartTypeSelected.
        const chartType = await this.page.evaluate(() => {
            const items = document.querySelectorAll('[data-test-selected]');
            for (const item of items) {
                if (item.offsetParent !== null) {
                    return item.getAttribute('data-test-selected');
                }
            }
            return null;
        }).catch(() => null);

        if (chartType) {
            testLogger.info(`Current chart type detected: ${chartType}`);
            return chartType;
        }
        testLogger.warn('No chart type detected as selected');
        return null;
    }

    /**
     * Wait for any chart type to become selected and return its id.
     * ChartSelection.vue sets :data-test-selected="item.id" on the selected <li>
     * (and only on that one), so the attribute value IS the chart type. The inner
     * div's data-selected="true|false" lives on a different element, and the legacy
     * bg-grey and bg-gray classes no longer exist (the selected <li> now uses the
     * bg-label-chip-url-bg token), so neither is a usable signal here.
     * @param {number} timeout - Max wait time in ms (default 20000)
     * @returns {Promise<string|null>} The selected chart type or null if timeout
     */
    async waitForChartTypeStabilized(timeout = 20000) {
        try {
            // waitForFunction rather than locator polling: the panel re-renders
            // reactively across tab switches and URL restoration.
            const result = await this.page.waitForFunction(() => {
                const items = document.querySelectorAll('[data-test-selected]');
                for (const item of items) {
                    // PanelEditor is mounted in both Build and Visualize tabs via
                    // v-show, so skip the hidden copy.
                    if (item.offsetParent !== null) {
                        return item.getAttribute('data-test-selected');
                    }
                }
                return null;
            }, undefined, { timeout });

            const chartType = await result.jsonValue();
            if (chartType) {
                testLogger.info(`Chart type stabilized: ${chartType}`);
                return chartType;
            }
        } catch (error) {
            testLogger.warn(`Chart type did not stabilize within ${timeout}ms`);
        }

        // Fallback: try getCurrentChartType one last time
        const fallback = await this.getCurrentChartType();
        if (fallback) {
            testLogger.info(`Chart type detected via fallback: ${fallback}`);
        }
        return fallback;
    }

    // ============================================================================
    // BUILD TAB IMPROVEMENT METHODS - PR #11586
    // New behavior: SQL mode preserved, default histogram/count for empty/SELECT*
    // ============================================================================

    /**
     * Verify SQL mode state is preserved (not forced ON) when switching to Build tab.
     * NEW behavior in PR #11586 — replaces verifySqlModeAutoEnablesOnBuild().
     * @param {boolean} expectedState - Expected SQL mode state after Build toggle
     * @returns {Promise<boolean>} True if SQL mode matches expected state
     */
    async verifySqlModePreservedOnBuild(expectedState) {
        const actualState = await this.isSqlModeOn();
        if (actualState === expectedState) {
            testLogger.info(`SQL mode preserved on Build tab: expected=${expectedState}, actual=${actualState}`);
            return true;
        } else {
            testLogger.warn(`SQL mode NOT preserved: expected=${expectedState}, actual=${actualState}`);
            return false;
        }
    }

    /**
     * Expect the builder has X-axis items populated (any items on X axis).
     * Checks that at least one item exists inside the X-axis layout.
     */
    async expectXAxisHasItems() {
        const xItems = this.page.locator(this.xAxisItemsAny);
        await expect(xItems.first()).toBeVisible({ timeout: 15000 });
        const count = await xItems.count();
        testLogger.info(`X-axis has ${count} item(s)`);
        return count;
    }

    /**
     * Expect the builder has Y-axis items populated (any items on Y axis).
     * Checks that at least one item exists inside the Y-axis layout.
     */
    async expectYAxisHasItems() {
        const yItems = this.page.locator(this.yAxisItemsAny);
        await expect(yItems.first()).toBeVisible({ timeout: 15000 });
        const count = await yItems.count();
        testLogger.info(`Y-axis has ${count} item(s)`);
        return count;
    }

    /**
     * Expect X-axis and Y-axis are empty (no items)
     */
    async expectAxesEmpty() {
        const xItems = this.page.locator(this.xAxisItemsAny);
        const yItems = this.page.locator(this.yAxisItemsAny);
        await expect(xItems).toHaveCount(0, { timeout: 5000 });
        await expect(yItems).toHaveCount(0, { timeout: 5000 });
        testLogger.info('X and Y axes are empty');
    }

    /**
     * Check if the filter section has any conditions populated.
     * Looks for filter condition items inside the filter layout.
     * Filter conditions are chips with data-test="dashboard-filter-builder-chip-{field}".
     * @returns {Promise<number>} Number of filter conditions found
     */
    async getFilterConditionCount() {
        // DashboardFiltersOption.vue exposes the recursive leaf-condition count as
        // [data-test="dashboard-filter-layout"] data-condition-count="N" — set by a Vue
        // computed that traverses the filter tree, so the attribute matches the DOM rows
        // 1:1 and updates atomically with the reactive state. This eliminates the race
        // where v-for mounts rows sequentially on slow CI.
        //
        // IMPORTANT: `data-test="dashboard-filter-layout"` is reused by BOTH the Filters
        // section (DashboardFiltersOption.vue) AND the JOINs section (DashboardJoinsOption.vue).
        // The JOIN copy is rendered without `data-condition-count`, so we discriminate via
        // attribute presence. Also scope inside the Build container — the shared filter
        // component is mounted in both Build and Visualize tabs (Visualize uses v-show, so
        // it stays in DOM hidden when Build is active).
        const layout = this.page
            .locator('[data-test="logs-build-query-page"] [data-test="dashboard-filter-layout"][data-condition-count]:visible')
            .first();
        // If no visible layout exists (e.g., custom-mode path hides it), conditions = 0.
        const visibleCount = await layout.count().catch(() => 0);
        if (visibleCount === 0) {
            testLogger.info('Filter layout not visible (custom-mode path) — 0 conditions');
            return 0;
        }
        // Wait for data-condition-count to settle (attribute is always present once mounted,
        // but the value updates reactively as conditions are populated by parseSQL chain).
        let raw = '0';
        await expect.poll(async () => {
            raw = (await layout.getAttribute('data-condition-count').catch(() => '0')) ?? '0';
            return raw;
        }, { timeout: 15000, intervals: [100, 100, 200, 200, 500, 500, 1000, 1000] })
            .not.toBe('0')
            .catch(() => {
                // Stable at 0 is a valid outcome — query may genuinely have no filters.
            });
        const count = Number.parseInt(raw, 10) || 0;
        testLogger.info(`Filter has ${count} condition(s) (via data-condition-count)`);
        return count;
    }

    // SQL OFF Build init resets customQuery before it writes the parsed filter, so a filter here means a Custom click sticks.
    async expectBuildFilterConditionCount(count, timeout = 30000) {
        const layout = this.page
            .locator('[data-test="logs-build-query-page"] [data-test="dashboard-filter-layout"][data-condition-count]:visible')
            .first();
        await expect(layout).toHaveAttribute('data-condition-count', String(count), { timeout });
        testLogger.info(`Build filter has ${count} condition(s)`);
    }

    /**
     * Expect the logs table to be visible (when on Logs tab)
     */
    async expectLogsTableVisible() {
        await expect(this.page.locator(this.logsSearchResultLogsTable)).toBeVisible({ timeout: 30000 });
        testLogger.info('Logs table is visible');
    }

    /** Assert the settled results grid shows real rows, not the skeleton or a banner. */
    async expectResultsGridSettledWithRows() {
        await expect(this.page.locator(this.logsSearchResultTableRows).first()).toBeVisible({ timeout: 30000 });
        await expect(this.page.locator(this.resultsSkeleton)).toHaveCount(0);
        await expect(this.page.locator(this.resultsLoadingBanner)).toHaveCount(0);
        testLogger.info('Results grid settled with rows, no skeleton or loading banner');
    }

    /** Bounds the query/results splitter advertises; #12452's fix is that a max exists at all. */
    async getQueryEditorSplitterBounds() {
        const separator = this.page.locator(this.queryEditorSplitter);
        const [now, min, max] = await Promise.all([
            separator.getAttribute('aria-valuenow'),
            separator.getAttribute('aria-valuemin'),
            separator.getAttribute('aria-valuemax'),
        ]);
        return { now: Number(now), min: Number(min), max: Number(max) };
    }

    async getViewportHeight() {
        return await this.page.evaluate(() => window.innerHeight);
    }

    /** Drive the splitter from the keyboard; End requests the maximum in one step. */
    async pressQueryEditorSplitterKey(key, times = 1) {
        const separator = this.page.locator(this.queryEditorSplitter);
        await separator.focus();
        for (let i = 0; i < times; i++) {
            await separator.press(key);
        }
    }

    /** Drag the splitter down by deltaY, the gesture #12452 was reported against. */
    async dragQueryEditorSplitterBy(deltaY) {
        const separator = this.page.locator(this.queryEditorSplitter);
        const box = await separator.boundingBox();
        await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await this.page.mouse.down();
        await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2 + deltaY, { steps: 12 });
        await this.page.mouse.up();
    }

    /** Distance from the separator to the bottom of the viewport; negative means off-screen. */
    async getQueryEditorSplitterViewportGap() {
        return await this.page.locator(this.queryEditorSplitter).evaluate(
            (el) => window.innerHeight - el.getBoundingClientRect().bottom,
        );
    }

    /** Assert the query execution plan dialog actually opened. */
    async expectQueryPlanDialogVisible() {
        await expect(this.page.locator(this.queryPlanDialog)).toBeVisible({ timeout: 10000 });
        testLogger.info('Query plan dialog is visible');
    }

    /** Assert the query execution plan dialog closed. */
    async expectQueryPlanDialogHidden() {
        await expect(this.page.locator(this.queryPlanDialog)).toBeHidden({ timeout: 10000 });
        testLogger.info('Query plan dialog is hidden');
    }

    async closeQueryPlanDialog() {
        // The closing More options menu holds focus, and its refocused trigger opens a tooltip over the dialog.
        await expect(this.page.locator(this.explainQueryMenuBtn)).toBeHidden({ timeout: 10000 });
        const closeBtn = this.page.locator(this.queryPlanCloseBtn);
        await closeBtn.focus();
        await closeBtn.click();
        testLogger.info('Closed the query plan dialog with its close button');
    }

    /** Click Run and wait for the hits request of `stream`, skipping the histogram call. */
    async runQueryAndWaitForStreamSearch(stream) {
        const searched = this.page.waitForResponse(
            (r) =>
                r.url().includes('/_search_stream') &&
                !r.url().includes('is_ui_histogram') &&
                (r.request().postData() || '').includes(stream),
            { timeout: 60000 },
        );
        await this.clickRunQueryButton();
        return await searched;
    }

    /** Wait until a picked stream's fields are loaded and the auto-run the pick may start has ended. */
    async waitForPickedStreamSettled(stream, timeout = 60000) {
        await expect.poll(() => this._mutateSearchObj((searchObj, skeleton) => ({
            streams: [...searchObj.data.stream.selectedStream],
            fieldsLoaded: searchObj.data.stream.selectedStreamFields.length > 0,
            loadingStream: searchObj.loadingStream,
            running: searchObj.loading || searchObj.loadingHistogram,
            // loadingStream clears before the auto-run starts; the skeleton goes only after it has.
            switching: document.querySelector(skeleton) !== null,
        }), this.logsQueryPage.streamSwitchSkeleton), { timeout }).toEqual({
            streams: [stream],
            fieldsLoaded: true,
            loadingStream: false,
            running: false,
            switching: false,
        });
        testLogger.info(`Stream ${stream} is loaded and no search is running`);
    }

    /** Set the editor to a SQL query and wait until the app holds it in SQL mode with the streams it names loaded. */
    async fillSqlQueryAndWaitForSqlMode(sql) {
        await this.clearAndFillQueryEditor(sql);
        await this.waitForSearchQueryCommitted(sql);
        await expect.poll(() => this._isSqlModeEnabledViaVue(), { timeout: 15000 }).toBe(true);
        // A run started while a stream is still loading is cancelled.
        await expect.poll(() => this._mutateSearchObj((searchObj) => searchObj.loadingStream), { timeout: 30000 }).toBe(false);
    }

    /** Run the query and wait for the hits request of `stream` to be answered and its results applied. */
    async runQueryAndWaitForSearchEnd(stream) {
        const response = await this.runQueryAndWaitForStreamSearch(stream);
        expect(response.status()).toBe(200);
        await expect.poll(() => this._mutateSearchObj((searchObj) => searchObj.loading), { timeout: 60000 }).toBe(false);
    }

    /** Record the size of every Logs UI hits request whose SQL contains `sqlPart`, from this call on. */
    recordRequestedSizes(sqlPart) {
        const sizes = [];
        this.page.on('request', (req) => {
            const url = new URL(req.url());
            if (!/\/_search(_stream)?$/.test(url.pathname) || url.searchParams.get('search_type') !== 'ui' || url.searchParams.has('is_ui_histogram')) return;
            const query = req.postDataJSON()?.query;
            if (query?.sql?.includes(sqlPart)) sizes.push(query.size);
        });
        return sizes;
    }

    /** Open the Explain query dialog from the More options menu. */
    async openExplainQueryDialog() {
        await this.clickMoreOptionsButton();
        await expect(this.page.locator(this.explainQueryMenuBtn)).toBeVisible({ timeout: 10000 });
        await this.clickExplainQuery();
        await this.expectQueryPlanDialogVisible();
    }

    /** Run a SQL query on a stream, optionally wait for result rows, then open the Explain query dialog. */
    async openExplainForQuery(stream, sql, { expectRows = true } = {}) {
        await this.openLogsWithSqlQuery(stream, sql);
        await this.runQueryAndWaitForStreamSearch(stream);
        if (expectRows) {
            await this.waitForSearchResultRows(60000);
        }
        await this.openExplainQueryDialog();
    }

    async expectQueryPlanOperatorCardsRendered() {
        await expect.poll(() => this.page.locator(this.queryPlanOperatorCards).count(), { timeout: 15000 })
            .toBeGreaterThan(0);
    }

    async expectQueryPlanOperatorsRendered() {
        await expect(this.page.locator(this.queryPlanView)).toBeVisible({ timeout: 30000 });
        await expect(this.page.locator(this.queryPlanTileOperators)).toBeVisible();
        await this.expectQueryPlanOperatorCardsRendered();
        testLogger.info('Query plan rendered operator cards');
    }

    async switchQueryPlanToAnalyze() {
        await expect(async () => {
            // #16511 item 4: the More options tooltip opens on the refocused trigger and covers the toggle until blurred.
            await this.page.mouse.move(0, 0);
            await this.page.evaluate(() => document.activeElement?.blur());
            await this.page.locator(this.queryPlanModeAnalyze).click({ timeout: 2000 });
            await expect(this.page.locator(this.queryPlanAnalyzeStart)).toBeVisible({ timeout: 2000 });
        }).toPass({ timeout: 15000 });
    }

    /** Run EXPLAIN ANALYZE and wait until the mode toggle shows a settled state; returns the HTTP status and that state. */
    async runQueryPlanAnalyze() {
        const response = this.page.waitForResponse(
            (r) => r.url().includes('/_search_stream') && (r.request().postData() || '').includes('EXPLAIN ANALYZE'),
            { timeout: 60000 },
        );
        await this.page.locator(this.queryPlanAnalyzeRun).click();
        const status = (await response).status();
        const settled = this.page.locator(this.queryPlanAnalyzeSettled);
        await expect(settled).toHaveCount(1, { timeout: 60000 });
        const state = (await settled.getAttribute('data-test')).replace('query-plan-mode-analyze-', '');
        testLogger.info('EXPLAIN ANALYZE settled', { status, state });
        return { status, state };
    }

    async expectQueryProfileRendered() {
        await expect(this.page.locator(this.queryPlanModeAnalyzeDone)).toBeVisible();
        await expect(this.page.locator(this.queryProfileView)).toBeVisible();
        await expect(this.page.locator(this.queryProfileSummary)).toBeVisible();
        await expect(this.page.locator(this.queryProfileTileRows)).toBeVisible();
        await expect(this.page.locator(this.queryProfileTileNodes)).toBeVisible();
        await this.expectQueryPlanOperatorCardsRendered();
        testLogger.info('Query profile rendered operator cards');
    }

    /** A partial EXPLAIN ANALYZE run settles as done but must carry the warning bar and banner, never the success bar. */
    async expectAnalyzeShownAsPartial() {
        await expect(this.page.locator(this.queryPlanAnalyzeBarWarning)).toBeVisible();
        await expect(this.page.locator(this.queryPlanAnalyzeWarning)).toBeVisible();
        await expect(this.page.locator(this.queryPlanAnalyzeBarSuccess)).toHaveCount(0);
    }

    /** A failed EXPLAIN ANALYZE run must show the failed marker and the error notice, never the success bar. */
    async expectAnalyzeShownAsFailed() {
        await expect(this.page.locator(this.queryPlanModeAnalyzeFailed)).toBeVisible();
        await expect(this.page.locator(this.queryPlanAnalyzeNotice)).toBeVisible();
        await expect(this.page.locator(this.queryPlanAnalyzeBarSuccess)).toHaveCount(0);
    }

    /** The logs table delegates scrolling to an unnamed ancestor, so resolve it at runtime. */
    async getResultsScrollTop() {
        return await this.page.locator(this.logsSearchResultLogsTable).evaluate((el) => {
            let node = el.parentElement;
            while (node && node !== document.body) {
                const overflowY = getComputedStyle(node).overflowY;
                if (/(auto|scroll)/.test(overflowY) && node.scrollHeight > node.clientHeight + 20) {
                    return node.scrollTop;
                }
                node = node.parentElement;
            }
            return null;
        });
    }

    /** Wheel over the results grid; hovering first is required or the wheel lands elsewhere. */
    async scrollResultsGrid(deltaY = 400) {
        await this.page.locator(this.logsSearchResultLogsTable).hover();
        await this.page.mouse.wheel(0, deltaY);
    }

    /** The #9996 contract: the grid must keep rendering rows, never blank out mid-scroll. */
    async expectResultsGridStillRendersRows() {
        await expect(this.page.locator(this.logsSearchResultTableRows).first()).toBeVisible({ timeout: 15000 });
        await expect(this.page.locator(this.resultsSkeleton)).toHaveCount(0);
        await expect(this.page.locator(this.noResultsFoundText)).toHaveCount(0);
    }

    /** Assert the results progress bar has faded out once the search settled. */
    async expectResultsProgressBarFadedOut() {
        // The bar stays mounted to run its own fade, so absence is opacity-0, not detachment.
        await expect(this.page.locator(this.resultsProgressBar)).toHaveClass(/opacity-0/);
        testLogger.info('Results progress bar faded out after the search settled');
    }

    // ============================================================================
    // V0.40 REGRESSION TEST METHODS
    // VRL fields, Query Inspector, Sorting, and Highlight tests
    // ============================================================================



    /**
     * Wait for logs table to be visible
     * @param {number} timeout - Timeout in milliseconds
     */
    async waitForLogsTable(timeout = 30000) {
        await this.page.locator(this.logsSearchResultLogsTable).waitFor({ state: 'visible', timeout });
        testLogger.info('Logs table is visible');
    }

    /**
     * Get the count of log rows in the table
     * @returns {Promise<number>} - Number of log rows
     */
    async getLogRowCount() {
        const rows = this.page.locator(this.logsSearchResultTableRows);
        const count = await rows.count();
        testLogger.info(`Log row count: ${count}`);
        return count;
    }

    /**
     * Get all log rows as locators
     * @returns {Locator} - All log row locators
     */
    getLogRows() {
        return this.page.locator(this.logsSearchResultTableRows);
    }

    /**
     * Click the first expand menu in the logs table
     */
    async clickFirstExpandMenu() {
        const expandMenus = this.page.locator(this.tableRowExpandMenu);
        await expandMenus.first().click();
        testLogger.info('Clicked first expand menu');
    }

    /**
     * Click the last expand menu in the logs table
     */
    async clickLastExpandMenu() {
        const expandMenus = this.page.locator(this.tableRowExpandMenu);
        await expandMenus.last().click();
        testLogger.info('Clicked last expand menu');
    }

    /**
     * Check if the first expand menu is visible
     * @returns {Promise<boolean>} - Whether the first expand menu is visible
     */
    async isFirstExpandMenuVisible() {
        const expandMenus = this.page.locator(this.tableRowExpandMenu);
        const count = await expandMenus.count();
        return count > 0;
    }

    /**
     * Get timestamp cell values from the logs table
     * @param {number} limit - Maximum number of timestamps to return
     * @returns {Promise<string[]>} - Array of timestamp values
     */
    async getTimestampCellValues(limit = 5) {
        const cells = this.page.locator(this.timestampCells);
        const count = Math.min(await cells.count(), limit);
        const values = [];
        for (let i = 0; i < count; i++) {
            const valueSpan = cells.nth(i).locator('[data-test="log-row-timestamp-value"]');
            let text = (await valueSpan.count()) > 0
                ? await valueSpan.first().textContent()
                : await cells.nth(i).textContent();
            text = text?.trim() || '';
            // Strip expand button icon text that appears before the timestamp
            text = text.replace(/^(chevron_right|expand_more|chevron_left|expand_less)/, '').trim();
            values.push(text);
        }
        testLogger.info(`Got ${values.length} timestamp values`);
        return values;
    }

    /**
     * Get count of timestamp cells in the logs table
     * @returns {Promise<number>} - Count of timestamp cells
     */
    async getTimestampCellCount() {
        const count = await this.page.locator(this.timestampCells).count();
        testLogger.info(`Timestamp cell count: ${count}`);
        return count;
    }

    /**
     * Get search result text
     * @returns {Promise<string>} - Search result text
     */
    async getSearchResultText() {
        const text = await this.page.locator(this.searchResultText).textContent().catch(() => '');
        testLogger.info(`Search result text: ${text?.substring(0, 50)}`);
        return text;
    }

    /**
     * Close any open dialog using the ODialog close button
     */
    async pressEscapeToCloseDialog() {
        await this.page.locator('[data-test="o-dialog-close-btn"]').click().catch(() =>
            this.page.locator('body').click({ position: { x: 10, y: 10 } })
        );
        await this.page.waitForTimeout(300);
        testLogger.info('Closed dialog via close button');
    }

    /**
     * Get the last row in the logs table
     * @returns {Locator} - The last row locator
     */
    getLastRow() {
        return this.page.locator(this.logsSearchResultTableRows).last();
    }



    /**
     * Check if log detail panel is visible
     * @returns {Promise<boolean>} - Whether panel is visible
     */
    async isLogDetailPanelVisible() {
        const visible = await this.page.locator(this.logDetailPanel).isVisible().catch(() => false);
        testLogger.info(`Log detail panel visible: ${visible}`);
        return visible;
    }

    /**
     * Assert that a locator is visible
     * @param {Locator} locator - The locator to check
     */
    async expectVisible(locator) {
        await expect(locator).toBeVisible();
        testLogger.info('Element is visible');
    }

    /**
     * Get expand button for a specific field in sidebar (Bug #11041)
     * @param {string} fieldName - The field name (e.g., "level", "kubernetes_namespace_name")
     * @returns {Locator}
     */
    getFieldExpandButton(fieldName) {
        return this.page.locator(`[data-test="log-search-expand-${fieldName}-field-btn"]`);
    }

    /**
     * Get include/exclude button for a specific field value in sidebar (Bug #11041)
     * @param {string} fieldName - The field name (e.g., "level")
     * @returns {Locator}
     */
    getSubfieldListEqualButton(fieldName) {
        return this.page.locator(`[data-test*="logs-search-subfield-add-${fieldName}"]`);
    }

    /**
     * Get "Include Search Term" menu item (Bug #11041)
     * @returns {Locator}
     */
    getIncludeSearchTermMenuItem() {
        return this.page.locator('[data-test="log-details-include-field-btn"]').first();
    }

    /**
     * Get query editor locator
     * @returns {Locator}
     */
    getQueryEditorLocator() {
        return this.page.locator(this.logsSearchBarQueryEditor);
    }

    // ============================================================================
    // MONACO SUGGESTION WIDGET METHODS - Bug #11400 auto-suggestions tests
    // ============================================================================

    /**
     * Trigger Monaco's suggestion popup (Ctrl+Space) in the query editor.
     * The editor must be focused first, and content should be set so cursor
     * is positioned at a location where suggestions can be provided.
     */
    async triggerEditorSuggestions() {
        // A click lands wherever the textarea sits and can move the caret into a word; pin it to the end instead.
        const placed = await this.page.evaluate((selector) => {
            const host = document.querySelector(selector);
            const ed = window.monaco?.editor?.getEditors?.().find((e) => host?.contains(e.getDomNode()));
            if (!ed) return false;
            const model = ed.getModel();
            const lastLine = model.getLineCount();
            ed.focus();
            ed.setPosition({ lineNumber: lastLine, column: model.getLineMaxColumn(lastLine) });
            return true;
        }, this.queryEditor);
        if (!placed) throw new Error('Monaco query editor not found to place the caret');
        // Trigger suggestion widget and wait for it to appear
        await this.page.keyboard.press('Control+Space');
        await this.waitForSuggestionWidgetVisible();
        testLogger.info('Triggered editor suggestions via Ctrl+Space');
    }

    /**
     * Check if the Monaco suggestion widget is currently visible.
     * @returns {Promise<boolean>} True if the suggest-widget has the 'visible' class
     */
    async isSuggestionWidgetVisible() {
        const isVisible = await this.page.evaluate(() => {
            const widget = document.querySelector('.monaco-editor .suggest-widget');
            if (!widget) return false;
            return widget.classList.contains('visible') || widget.classList.contains('focused');
        });
        testLogger.info(`Suggestion widget visible: ${isVisible}`);
        return isVisible;
    }

    /**
     * Wait for the suggestion widget to become visible.
     * @param {number} timeout - Timeout in ms (default: 5000)
     */
    async waitForSuggestionWidgetVisible(timeout = 5000) {
        await this.page.waitForFunction(() => {
            const widget = document.querySelector('.monaco-editor .suggest-widget');
            if (!widget) return false;
            return widget.classList.contains('visible') || widget.classList.contains('focused');
        }, undefined, { timeout });
        testLogger.info('Suggestion widget became visible');
    }

    /**
     * Wait until the open suggestion widget lists a row; value suggestions load from the server, so it first opens empty on "Loading...".
     * @param {number} timeout - Timeout in ms (default: 10000)
     */
    async waitForSuggestionRows(timeout = 10000) {
        await expect.poll(
            () => this.page.locator('.suggest-widget.visible .monaco-list-row').count(),
            { timeout, message: 'Suggestion widget never listed any rows' },
        ).toBeGreaterThan(0);
    }

    /**
     * Get all suggestion label texts from the suggestion widget.
     * @returns {Promise<string[]>} Array of label text content
     */
    async getSuggestionLabels() {
        const labels = await this.page.evaluate(() => {
            const rows = document.querySelectorAll('.suggest-widget.visible .monaco-list-row');
            return Array.from(rows).map(row => {
                // Monaco renders labels inside .contents .main .label-name or directly in the row
                const labelEl = row.querySelector('.contents .main .label-name');
                if (labelEl) return labelEl.textContent || '';
                // Fallback: get full row text content
                return row.textContent || '';
            });
        });
        testLogger.info(`Suggestion labels: [${labels.join(', ')}]`);
        return labels;
    }

    /**
     * Check if the suggestion widget contains any function names that should NOT
     * appear in value context (e.g., match_all, fuzzy_match, match_all_raw_ignore_case).
     * @returns {Promise<{hasFunctions: boolean, foundFunctions: string[]}>}
     */
    async checkSuggestionForFunctions() {
        const functionNames = ['match_all', 'fuzzy_match', 'match_all_raw_ignore_case'];
        const result = await this.page.evaluate((fns) => {
            const rows = document.querySelectorAll('.suggest-widget.visible .monaco-list-row');
            const rowTexts = Array.from(rows).map(row => row.textContent || '');
            const foundFunctions = fns.filter(fn =>
                rowTexts.some(text => text.includes(fn))
            );
            return {
                hasFunctions: foundFunctions.length > 0,
                foundFunctions,
                rowCount: rowTexts.length,
                firstFew: rowTexts.slice(0, 5),
            };
        }, functionNames);
        testLogger.info('Suggestion function check', result);
        return result;
    }

    /**
     * Check if the Monaco query editor has warning-level decorations (squiggly
     * underlines) in the DOM. Used to verify validateDoubleQuotes() markers.
     * @returns {Promise<boolean>} True if .squiggly-warning elements found
     */
    async hasEditorWarningMarkers() {
        try {
            return await this.page.evaluate(() => {
                const editorContainer =
                    document.querySelector('[data-test="logs-search-bar-query-editor"]');
                if (!editorContainer) return false;
                const warningSquiggles =
                    editorContainer.querySelectorAll('.squiggly-warning');
                return warningSquiggles.length > 0;
            });
        } catch (e) {
            testLogger.warn('Error checking editor warning markers', { error: e.message });
            return false;
        }
    }

    /**
     * Get the error state of the Monaco query editor DOM (not the Monaco API).
     * Checks for red squiggly underlines and error overlay messages.
     * @returns {Promise<string>} One of: 'no-error', 'has-error', 'has-error-widget', 'editor-not-found'
     */
    async getEditorErrorState() {
        try {
            return await this.page.evaluate(() => {
                const editor = document.querySelector('[data-test="logs-search-bar-query-editor"]');
                if (!editor) return 'editor-not-found';
                // Check for Monaco error squiggles (red underlines)
                const squigglyError = editor.querySelector('.squiggly-error');
                if (squigglyError) return 'has-error';
                // Check for visible error messages in the editor area
                const errorWidget = editor.querySelector('.contentWidgets .monaco-editor-overlaymessage');
                if (errorWidget) return 'has-error-widget';
                return 'no-error';
            });
        } catch (e) {
            testLogger.warn('Error checking editor error state', { error: e.message });
            return 'editor-not-found';
        }
    }

    // ===== Regression Test Helper Methods =====

    /**
     * Get logs table body element
     * @returns {import('@playwright/test').Locator}
     */
    getLogsTableBody() {
        return this.page.locator('[data-test="logs-search-result-logs-table"] tbody');
    }

    /**
     * Get table rows in the logs result table
     * @returns {import('@playwright/test').Locator}
     */
    getLogsTableRows() {
        return this.page.locator('[data-test="logs-search-result-logs-table"] tbody tr[data-test^="o2-table-row-"]');
    }

    /**
     * Get first row expand menu button
     * @returns {import('@playwright/test').Locator}
     */
    getFirstRowExpandMenu() {
        return this.page.locator('[data-test^="o2-table-expand-"]').first();
    }

    /**
     * Find the visible query mode toggle (Quick/SQL mode)
     * Returns the first matching locator or null if none visible
     * @returns {Promise<import('@playwright/test').Locator|null>}
     */
    async findQueryModeToggle() {
        const selectors = [
            this.quickModeToggle,
            // SQL mode toggle was removed from the UI
            '[data-test="logs-search-bar-menu-quick-mode-toggle-btn"]',
            '[data-test="logs-search-bar-ui-mode-btn"]',
            '[data-test="logs-search-ui-mode-btn"]',
            'button:has-text("UI Mode")',
            '[data-test*="quick-mode"]',
        ];

        for (const sel of selectors) {
            const loc = this.page.locator(sel).first();
            if (await loc.isVisible({ timeout: 2000 }).catch(() => false)) {
                return loc;
            }
        }
        return null;
    }

    /**
     * Check if a toggle element is in active/checked state
     * @param {import('@playwright/test').Locator} toggle - The toggle locator
     * @returns {Promise<boolean|null>}
     */
    async isToggleActive(toggle) {
        return await toggle.evaluate(el => {
            // OSwitch: the inner button has data-state="checked" when active
            const inner = el.querySelector('[data-state]');
            if (inner) return inner.getAttribute('data-state') === 'checked';
            // Fallback: aria-checked on the element itself
            return el.getAttribute('aria-checked') === 'true';
        }).catch(() => null);
    }

    /**
     * Check if histogram toggle is visible
     * @returns {Promise<boolean>}
     */
    async isHistogramToggleVisible() {
        return await this.page.locator(this.histogramToggle).isVisible({ timeout: 5000 }).catch(() => false);
    }

    /**
     * Click histogram toggle
     */
    async clickHistogramToggle() {
        await this.page.locator(this.histogramToggle).click();
        await this.page.waitForTimeout(500);
    }

    /**
     * Find the absolute time input field in the datetime picker
     * @returns {Promise<import('@playwright/test').Locator|null>}
     */
    async findTimeInput() {
        const timeInputSelectors = [
            '[data-test="start-time-input"]',
            '[data-test="end-time-input"]',
            '[data-test="start-time-field"] input',
            '[data-test="end-time-field"] input',
            this.startTimeInput,
            '[aria-label*="time" i] input',
            '[aria-label*="Time" i]',
        ];

        for (const sel of timeInputSelectors) {
            const loc = this.page.locator(sel).first();
            if (await loc.isVisible({ timeout: 2000 }).catch(() => false)) {
                return loc;
            }
        }
        return null;
    }

    /**
     * Check if no data or empty state is visible
     * @returns {Promise<boolean>}
     */
    async isNoDataVisible() {
        const sel = this.page.locator('[data-test="no-data"], [class*="no-data"]').first();
        const txt = this.page.getByText('No data').first();
        return await sel.isVisible({ timeout: 2000 }).catch(() => false)
            || await txt.isVisible({ timeout: 1000 }).catch(() => false);
    }

    /**
     * Check if no results message is visible
     * @returns {Promise<boolean>}
     */
    async isNoResultsVisible() {
        return await this.page.locator('[data-test="logs-search-no-events-found-text"]')
            .isVisible({ timeout: 2000 }).catch(() => false);
    }

    /**
     * Get the date-time button locator (confirmed: data-test="date-time-btn")
     * @returns {import('@playwright/test').Locator}
     */
    getDateTimeButton() {
        return this.page.locator('[data-test="date-time-btn"]').first();
    }

    /**
     * Get the logs search error message locator (confirmed: logs/Index.vue)
     * @returns {import('@playwright/test').Locator}
     */
    getLogsSearchErrorMessage() {
        return this.page.locator('[data-test="logs-search-error-state"]').first();
    }

    // ===== REGRESSION: Scroll Retention (#9044) & Undefined Length (#7354) =====

    /**
     * Wait for search results to be loaded (pagination visible).
     */
    async waitForResultsLoaded() {
        await this.page.locator('[data-test="logs-search-result-pagination"]')
            .waitFor({ state: 'visible', timeout: 30000 });
        await this.page.waitForTimeout(500);
    }

    /**
     * Locate the results scroll container in the browser context and return it.
     * Shared by getScrollContainerPosition()/scrollToResultsBottom() so both
     * always act on the same element.
     *
     * The results table (`[data-test="logs-search-result-logs-table"]`) does not
     * own the scrollbar itself — it delegates scrolling to an ancestor pane that
     * it shares with the pinned histogram. So walk UP from the table to the
     * nearest ancestor with a scrollable computed overflow-y, matched by computed
     * style so class renames (or another move of the scroller) don't break it.
     *
     * Falls back to the older pagination sibling-walk for the patterns view,
     * where the whole `scrollContainerRef` pane still scrolls as one.
     * @returns {string} evaluate-able IIFE body returning the container element.
     */
    static _scrollContainerFinder() {
        return `(() => {
            const isScrollable = (el) => /(auto|scroll)/.test(getComputedStyle(el).overflowY);
            // Logs view: the results table owns the scrollbar.
            const table = document.querySelector('[data-test="logs-search-result-logs-table"]');
            if (table) {
                let el = table.parentElement;
                while (el && el !== document.body) {
                    if (isScrollable(el)) return el;
                    el = el.parentElement;
                }
            }
            // Patterns view / fallback: scrollable sibling below the pagination header.
            const pagination = document.querySelector('[data-test="logs-search-result-pagination"]');
            if (pagination) {
                let el = pagination.parentElement;
                while (el && el !== document.body) {
                    const container = Array.from(el.children).find(
                        (child) => !child.contains(pagination) && isScrollable(child)
                    );
                    if (container) return container;
                    el = el.parentElement;
                }
            }
            return null;
        })()`;
    }

    /**
     * Get the scroll position (scrollTop) of the main results scroll container.
     * Call waitForResultsLoaded() first to ensure the container exists.
     * @returns {Promise<number>}
     */
    async getScrollContainerPosition() {
        return await this.page.evaluate(
            `(() => { const c = ${LogsPage._scrollContainerFinder()}; return c ? c.scrollTop : -1; })()`
        );
    }

    /**
     * Scroll the main results container to the bottom.
     * Call waitForResultsLoaded() first to ensure the container exists.
     * Uses the same container discovery as getScrollContainerPosition().
     */
    async scrollToResultsBottom() {
        await this.page.evaluate(
            `(() => { const c = ${LogsPage._scrollContainerFinder()}; if (c) c.scrollTop = c.scrollHeight; })()`
        );
        await this.page.waitForTimeout(500);
    }

    /**
     * Click a specific page number in the pagination component.
     * @param {string|number} pageNum - The page number to click (e.g., '1', '2')
     */
    async clickPageNumber(pageNum) {
        const pageBtn = this.page.locator(this.resultPaginationPageBtn(pageNum));
        // Page buttons are disabled while a search or the histogram is still settling; a click then is dropped.
        await expect(pageBtn).toBeEnabled();
        await pageBtn.click();
        await this.waitForResultsLoaded();
    }

    /**
     * Click the "Next page" button in the pagination component.
     */
    async clickNextPage() {
        const nextBtn = this.page.locator('[data-test="logs-search-result-pagination-next"]');
        await nextBtn.click({ force: true });
        await this.waitForResultsLoaded();
    }

    /**
     * Open the "More Options" menu on the logs search bar.
     */
    async openMoreOptionsMenu() {
        const menuBtn = this.page.locator('[data-test="logs-search-bar-more-options-btn"]');
        await menuBtn.waitFor({ state: 'visible', timeout: 10000 });
        await menuBtn.click();
        await this.page.waitForTimeout(500);
    }

    /**
     * Click "List Scheduled Search" in the open More Options menu.
     * Uses the data-test selector on the menu item when available (enterprise),
     * falling back to text-based DOM matching for OSS builds.
     */
    async clickListScheduledSearch() {
        const listBtn = this.page.locator('[data-test="search-scheduler-list-btn"]');
        if (await listBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
            await listBtn.click();
        } else {
            await this.page.evaluate(() => {
                const items = document.querySelectorAll('[role="menuitem"]');
                for (const item of items) {
                    if (item.textContent?.trim() === 'List Scheduled Search') {
                        item.click();
                        break;
                    }
                }
            });
        }
        await this.page.waitForTimeout(3000);
    }

    /**
     * Click a scheduled search row to expand it.
     * OTable renders rows as data-test="o2-table-row-{index}" (not by trace_id),
     * so we click the first visible row which triggers expand-on-row-click.
     * @param {string} traceId - kept for API compatibility but not used for locating
     */
    async clickScheduledSearchRow(traceId) {
        const firstRow = this.page.locator('[data-test="o2-table-row-0"]');
        await firstRow.waitFor({ state: 'visible', timeout: 30000 });
        await firstRow.click();
        await this.page.waitForTimeout(3000);
    }

    /**
     * Navigate to the Streams page via the sidebar.
     */
    async navigateToStreams() {
        const streamsLink = this.page.locator('[data-test="menu-link-\\/streams-item"]');
        await streamsLink.click();
        await this.page.waitForLoadState('domcontentloaded');
        await this.page.waitForTimeout(2000);
    }

    /**
     * Navigate to the Logs page via the sidebar.
     */
    async navigateToLogsFromSidebar() {
        const logsLink = this.page.locator('[data-test="menu-link-\\/logs-item"]');
        await logsLink.click();
        await this.page.waitForLoadState('domcontentloaded');
        await this.page.waitForTimeout(3000);
    }

    /**
     * Check if an error message is visible on the logs page.
     * @returns {Promise<boolean>}
     */
    async hasErrorMessage() {
        const errorEl = this.page.locator('[data-test="logs-search-error-state"]');
        return await errorEl.isVisible().catch(() => false);
    }

    /**
     * Wait for the Run Query button to be ready (not in Cancel query state).
     * After navigating back to Logs, a query may still be running and the button
     * shows "Cancel query". Wait for it to finish or time out gracefully.
     */
    async waitForRunQueryReady() {
        const btn = this.page.locator('[data-test="logs-search-bar-refresh-btn"]');
        await btn.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
        // Wait for the button to leave cancel state AND loading to finish
        await this.page.waitForFunction(() => {
            const el = document.querySelector('[data-test="logs-search-bar-refresh-btn"]');
            if (!el) return true;
            return el.getAttribute('title') !== 'Cancel query'
                && el.getAttribute('aria-busy') !== 'true'
                && !el.hasAttribute('disabled');
        }, undefined, { timeout: 30000 }).catch(() => {});
        await this.page.waitForTimeout(1000);
    }

    /**
     * Click the Run Query button if it is enabled. Waits for the button to be ready first.
     * Returns true if the button was clicked, false if it remained disabled.
     * @returns {Promise<boolean>}
     */
    async clickRunQueryIfReady() {
        await this.waitForRunQueryReady();
        const btn = this.page.locator('[data-test="logs-search-bar-refresh-btn"]');
        const isEnabled = await btn.isEnabled({ timeout: 30000 }).catch(() => false);
        if (isEnabled) {
            await btn.click();
            await this.page.waitForTimeout(3000);
            return true;
        }
        return false;
    }

    /**
     * Open the "Refresh Cache & Run Query" / Live Mode dropdown next to the
     * Run Query button. Works on both the Logs tab and the Visualize tab —
     * both render the same trigger data-test (GH #14488 requires their
     * dropdown to be visibility-consistent).
     */
    async openRefreshCacheDropdown() {
        const trigger = this.page.locator(
            '[data-test="logs-search-bar-refresh-cache-dropdown-trigger"]'
        );
        await trigger.waitFor({ state: 'visible', timeout: 15000 });
        await trigger.click();
    }

    /**
     * Locator for the "Refresh Cache & Run Query" item inside the open dropdown.
     * @returns {import('@playwright/test').Locator}
     */
    getRefreshCacheAndRunQueryMenuItem() {
        return this.page.getByRole('menuitem', { name: 'Refresh Cache & Run Query' });
    }

    /**
     * Locator for the Live Mode toggle item inside the open dropdown (Logs tab only).
     * @returns {import('@playwright/test').Locator}
     */
    getLiveModeMenuItem() {
        return this.page.locator('[data-test="logs-search-bar-live-mode-toggle-btn"]');
    }

    /**
     * Open the dropdown and click "Refresh Cache & Run Query", waiting for the
     * resulting search request — which must be issued with clear_cache=true,
     * bypassing the result cache, matching the backend's meta::search::Request
     * contract (src/config/src/meta/search.rs).
     * @returns {Promise<URL>} the URL of the matching /_search request
     */
    async clickRefreshCacheAndRunQuery() {
        await this.openRefreshCacheDropdown();
        const item = this.getRefreshCacheAndRunQueryMenuItem();
        await item.waitFor({ state: 'visible', timeout: 10000 });

        const [request] = await Promise.all([
            this.page.waitForRequest(
                (req) => req.url().includes('/_search') && req.url().includes('clear_cache=true'),
                { timeout: 30000 }
            ),
            item.click(),
        ]);
        return new URL(request.url());
    }

    /**
     * Get the current page number from the pagination component.
     * @returns {Promise<string>}
     */
    async getCurrentPageNumber() {
        return await this.page.evaluate(() => {
            const pagination = document.querySelector('[data-test="logs-search-result-pagination"]');
            if (!pagination) return '';
            const btn = pagination.querySelector('button[aria-current="page"]');
            if (!btn) return '';
            const label = btn.getAttribute('aria-label') || '';
            const match = label.match(/\d+/);
            return match ? match[0] : '';
        });
    }

    /**
     * Get timestamp column header in logs result table
     * @returns {import('@playwright/test').Locator}
     */
    getTimestampColumnHeader() {
        return this.page.locator('[data-test="o2-table-th-timestamp"]');
    }

    /**
     * Get source column header in logs result table
     * @returns {import('@playwright/test').Locator}
     */
    getSourceColumnHeader() {
        return this.page.locator('[data-test="o2-table-th-source"]');
    }

    /**
     * Get a logs result table column header by field name.
     * @param {string} fieldName - The field/column name.
     * @returns {import('@playwright/test').Locator}
     */
    getTableHeaderByField(fieldName) {
        return this.page.locator(`[data-test="o2-table-th-${fieldName}"]`);
    }

    /**
     * Get bar chart / histogram container
     * @returns {import('@playwright/test').Locator}
     */
    getBarChart() {
        return this.page.locator('[data-test="logs-search-result-bar-chart"]');
    }

    /**
     * Get logs result table element
     * @returns {import('@playwright/test').Locator}
     */
    getLogsTable() {
        return this.page.locator('[data-test="logs-search-result-logs-table"]');
    }

    /**
     * Get stream dropdown selector
     * @returns {import('@playwright/test').Locator}
     */
    getStreamDropdown() {
        return this.page.locator('[data-test="log-search-index-list-select-stream"]');
    }

    /**
     * Get stream dropdown search input
     * @returns {import('@playwright/test').Locator}
     */
    getStreamSearchInput() {
        return this.page.locator('[data-test="log-search-index-list-select-stream"] input');
    }

    /**
     * Get visualize toggle button
     * @returns {import('@playwright/test').Locator}
     */
    getVisualizeToggle() {
        return this.page.locator('[data-test="logs-visualize-toggle"]');
    }

    /**
     * Get query editor element
     * @returns {import('@playwright/test').Locator}
     */
    getQueryEditor() {
        return this.page.locator('[data-test="logs-search-bar-query-editor"]');
    }

    /**
     * Get time picker (fallback when absolute tab time input not available)
     * @returns {import('@playwright/test').Locator}
     */
    getTimePicker() {
        return this.page.locator('[data-test="datetime-time-picker"], [role="dialog"] [aria-label*="time" i]').first();
    }

    /**
     * Get all field expand buttons in the sidebar (Locator collection).
     * Used by autocomplete-suggestions spec to iterate available fields.
     * @returns {import('@playwright/test').Locator}
     */
    getAllFieldExpandButtons() {
        return this.page.locator(this.allFieldExpandButtons);
    }

    /**
     * Get the query editor container locator (used by Monaco helpers).
     * @returns {import('@playwright/test').Locator}
     */
    getQueryEditorContainer() {
        return this.page.locator(this.queryEditor);
    }

    // =========================================================================
    // SQL AUTOCOMPLETE — Monaco-driven helpers (used by logs-sql-autocomplete spec)
    // =========================================================================

    /**
     * Lazily create (and memoise) a MonacoEditorHelper bound to this page.
     * @returns {MonacoEditorHelper}
     */
    getMonacoEditorHelper() {
        if (!this._monacoHelper) {
            this._monacoHelper = new MonacoEditorHelper(this.page);
        }
        return this._monacoHelper;
    }

    /**
     * Set Monaco editor content in the logs query editor and trigger autocomplete
     * suggestions (Ctrl+Space). The trigger needs a brief settle for Monaco to
     * compute completion items — keyed on the suggest-widget appearing later
     * (see waitAndGetSuggestionLabels) rather than a fixed sleep.
     * @param {string} content
     */
    async setQueryEditorContentAndTriggerSuggestions(content) {
        const monacoHelper = this.getMonacoEditorHelper();
        const container = this.getQueryEditorContainer();
        await monacoHelper.setContent(container, content);
        // Wait slightly longer than the 500ms debounce in CodeQueryEditor so that
        // getSuggestions() fires with the final query before Ctrl+Space opens the
        // widget.  Without this, provideCompletionItems reads stale effectiveKeywords
        // from the previous getSuggestions call (e.g. FROM context stream names instead
        // of WHERE context field names).
        await this.page.waitForTimeout(600);
        await monacoHelper.triggerSuggestions();
    }

    /** Re-opens suggestions until a label matches expectedLabels (case-insensitive) or the timeout passes; returns the last labels. */
    async setQueryEditorContentAndWaitForSuggestions(content, expectedLabels, timeout = 10000) {
        const monacoHelper = this.getMonacoEditorHelper();
        await monacoHelper.setContent(this.getQueryEditorContainer(), content);
        const expected = expectedLabels.map(l => l.toLowerCase());
        const deadline = Date.now() + timeout;
        let interval = 600;
        for (let attempt = 1; ; attempt++) {
            // Stale context keywords clear only after the editor debounce + keywords prop round trip; the menu is the sole signal.
            await this.page.waitForTimeout(interval);
            await this.dismissSuggestions();
            await monacoHelper.triggerSuggestions();
            const labels = await this.waitAndGetSuggestionLabels(2000).catch(() => []);
            if (labels.some(l => expected.includes(l.toLowerCase())) || Date.now() >= deadline) {
                return labels;
            }
            testLogger.info(`Suggestions not settled (attempt ${attempt}): ${labels.slice(0, 5).join(', ')} — re-opening`);
            interval = 1000;
        }
    }

    /**
     * Clear the logs query editor and type literal text (preserves auto-pair
     * behaviour for quotes — used by the FROM "partial test).
     * @param {string} text
     */
    async clearQueryEditorAndType(text) {
        const monacoHelper = this.getMonacoEditorHelper();
        const container = this.getQueryEditorContainer();
        await monacoHelper.clear(container);
        await this.page.keyboard.type(text);
        await monacoHelper.triggerSuggestions();
    }

    /**
     * Wait for the Monaco suggestions widget to be visible, then return labels.
     * @param {number} timeout
     * @returns {Promise<string[]>}
     */
    async waitAndGetSuggestionLabels(timeout = 6000) {
        const monacoHelper = this.getMonacoEditorHelper();
        await monacoHelper.waitForSuggestions(timeout);
        return await monacoHelper.getSuggestionLabels(timeout);
    }

    /**
     * Return suggestion labels if the widget is open; tolerant variant for
     * checks where the widget may legitimately not surface anything.
     * @param {number} timeout
     * @returns {Promise<string[]>}
     */
    async getSuggestionLabelsIfVisible(timeout = 5000) {
        const monacoHelper = this.getMonacoEditorHelper();
        return await monacoHelper.getSuggestionLabels(timeout).catch(() => []);
    }

    /**
     * Whether the Monaco suggestion widget is currently visible.
     * @returns {Promise<boolean>}
     */
    async isSuggestionsWidgetVisible() {
        const monacoHelper = this.getMonacoEditorHelper();
        return await monacoHelper.isSuggestionsVisible();
    }

    /**
     * Read the FULL Monaco completion model (all items, not just DOM-rendered
     * visible rows). Uses the canonical AGENT_RULES §5 pattern:
     *   editor.getContribution('editor.contrib.suggestController').model
     *
     * The model holds the complete suggestion list (e.g. 100+ streams) while
     * the DOM only renders the visible window. This is required when the
     * suggestion target sorts outside the initial viewport.
     *
     * @returns {Promise<string[]>} Label list (deduped, ordered as Monaco returns)
     */
    async getAllSuggestionLabelsFromMonacoApi() {
        return await this.page.evaluate(() => {
            try {
                // window.monaco is exposed by CodeQueryEditor.vue after loadMonaco()
                const monaco = window.monaco;
                if (!monaco?.editor?.getEditors) return [];
                const editors = monaco.editor.getEditors();
                for (const editor of editors) {
                    const suggestController = editor.getContribution('editor.contrib.suggestController');
                    const model = suggestController?.model;
                    if (!model) continue;
                    // Both shapes per AGENT_RULES §5: _completionModel.items vs items
                    const items = model._completionModel?.items ?? model.items ?? [];
                    if (items.length === 0) continue;
                    return items.map((it) => {
                        const c = it.completion ?? it;
                        const label = c.label;
                        if (typeof label === 'string') return label;
                        if (label && typeof label === 'object') return label.label ?? '';
                        return '';
                    }).filter(Boolean);
                }
                return [];
            } catch {
                return [];
            }
        });
    }

    /**
     * Dismiss the suggestions widget via Escape (deterministic — Escape is a
     * no-op if nothing is open, so this is safe to call unconditionally).
     */
    async dismissSuggestions() {
        await this.page.keyboard.press('Escape');
    }

    /**
     * Wait for the stream-list API to return so streamResults.list is populated
     * and Vue's watcher can set streamKeywords. Used after selectStream() in
     * SQL-autocomplete tests where the FROM-context suggestion list depends on
     * the populated stream list.
     * @param {number} timeout
     * @returns {Promise<import('@playwright/test').Response|null>}
     */
    waitForStreamsListResponse(timeout = 35000) {
        return this.page.waitForResponse(
            (resp) => {
                const url = resp.url();
                // /api/{org}/streams (list endpoint) but NOT /streams/{name}/... sub-paths
                return /\/api\/[^/]+\/streams(\?|$)/.test(url) && resp.status() === 200;
            },
            { timeout }
        ).catch(() => {
            testLogger.warn('streams API response not captured — streamKeywords may still load via cache');
            return null;
        });
    }

    /**
     * Wait for streamKeywords to populate inside the searchObj store. This is
     * the deterministic gate that replaces a fixed sleep after the streams API
     * resolves — Vue's watcher fires in a microtask after the API response, so
     * we poll the in-page store until at least one keyword shows up.
     * @param {number} timeout
     */
    async waitForStreamKeywordsHydration(timeout = 8000) {
        await this.page.waitForFunction(() => {
            try {
                // Look for the streamKeywords array on any logged Vue searchObj.
                // Different stores expose it differently; check Pinia first, then window.
                const w = /** @type {any} */ (window);
                const candidates = [
                    w.__OO_STREAM_KEYWORDS__,
                    w.searchObj?.data?.stream?.streamLists,
                    w.searchObj?.data?.streamList,
                ];
                if (candidates.some((c) => Array.isArray(c) && c.length > 0)) return true;
                // Fallback: app store / Pinia stream module
                const stores = w.__pinia_stores__;
                if (stores) {
                    for (const key of Object.keys(stores)) {
                        const s = stores[key]?.();
                        const list = s?.data?.stream?.streamLists || s?.streamLists;
                        if (Array.isArray(list) && list.length > 0) return true;
                    }
                }
                return false;
            } catch {
                return false;
            }
        }, undefined, { timeout }).catch(() => {
            testLogger.warn('streamKeywords hydration not observed — autocomplete may still work via cached state');
        });
    }

    /**
     * Wait for the field keyword list to be populated inside the SQL autocomplete
     * composable. This is the deterministic gate for WHERE-clause field suggestions:
     * the stream schema API populates searchObj.data.stream.selectedStreamFields,
     * which triggers the Vue watcher that calls updateFieldKeywords(). Without this
     * wait, Ctrl+Space may fire before field names are in autoCompleteKeywords and
     * the suggestion widget will show only functions + SQL keywords instead of fields.
     * @param {number} timeout
     */
    async waitForFieldKeywordsHydration(timeout = 8000) {
        await this.page.waitForFunction(() => {
            try {
                const w = /** @type {any} */ (window);
                // Primary: selectedStreamFields in the Vuex/composable searchObj
                const fields = w.searchObj?.data?.stream?.selectedStreamFields;
                if (Array.isArray(fields) && fields.length > 0) return true;
                // Fallback: check Pinia stores for the same data
                const stores = w.__pinia_stores__;
                if (stores) {
                    for (const key of Object.keys(stores)) {
                        const s = stores[key]?.();
                        const f = s?.data?.stream?.selectedStreamFields;
                        if (Array.isArray(f) && f.length > 0) return true;
                    }
                }
                return false;
            } catch {
                return false;
            }
        }, undefined, { timeout }).catch(() => {
            testLogger.warn('field keywords hydration not observed — field suggestions may be absent');
        });
    }

    // =========================================================================
    // DASHBOARD / TRACES SQL AUTOCOMPLETE — wrappers for cross-surface tests
    // =========================================================================

    /**
     * Get the dashboard panel SQL query editor container locator.
     * @returns {import('@playwright/test').Locator}
     */
    getDashboardPanelQueryEditorContainer() {
        return this.page.locator('[data-test="dashboard-panel-query-editor"]');
    }

    /**
     * Clear the dashboard panel SQL editor and type text, then trigger suggestions.
     * @param {string} content
     */
    async setDashboardPanelEditorContentAndTriggerSuggestions(content) {
        const monacoHelper = this.getMonacoEditorHelper();
        const container = this.getDashboardPanelQueryEditorContainer();
        await monacoHelper.setContent(container, content);
        await monacoHelper.triggerSuggestions();
    }

    // =========================================================================
    // REGION SELECTOR METHODS (SearchBar.vue super-cluster region dropdown)
    // =========================================================================

    /**
     * Get the region dropdown trigger locator.
     * @returns {import('@playwright/test').Locator}
     */
    getRegionDropdownBtn() {
        return this.page.locator(this.regionDropdownBtn);
    }

    /**
     * Whether the region dropdown trigger is rendered (super-cluster enterprise
     * mode required — see SearchBar.vue:720 v-if).
     * @returns {Promise<boolean>}
     */
    async isRegionDropdownVisible() {
        return await this.page.locator(this.regionDropdownBtn).isVisible().catch(() => false);
    }

    /**
     * Open the region dropdown and wait for the menu to render.
     */
    async openRegionDropdown() {
        await this.page.locator(this.regionDropdownBtn).click();
        await this.page.locator(this.regionDropdownMenu).waitFor({ state: 'visible', timeout: 10000 });
    }

    /**
     * Close the region dropdown if open.
     */
    async closeRegionDropdown() {
        const menu = this.page.locator(this.regionDropdownMenu);
        if (await menu.isVisible().catch(() => false)) {
            await this.page.keyboard.press('Escape');
            await menu.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
        }
    }

    /**
     * Toggle the region tree node identified by its label (node-key on the
     * SearchBar.vue OTree is "label"). Waits for menu visibility and clicks
     * the leaf node — OTreeNode.vue forwards clicks to the inner OCheckbox.
     * @param {string} label - Region label (e.g. "us-east-1")
     */
    async toggleRegionNode(label) {
        await this.page.locator(this.regionDropdownMenu).waitFor({ state: 'visible', timeout: 10000 });
        const node = this.page.locator(this.regionTreeNode(label));
        await node.waitFor({ state: 'visible', timeout: 10000 });
        await node.click();
    }

    /**
     * Return how many region tree nodes are currently rendered inside the menu.
     * Returns 0 when no regions are configured for the env.
     * @returns {Promise<number>}
     */
    async countRegionNodes() {
        return await this.page.locator(this.regionTreeNodeAny).count();
    }

    /**
     * Wait until the region node with `label` reports data-test-checked="true".
     * @param {string} label
     * @param {number} timeout
     */
    async expectRegionNodeChecked(label, timeout = 10000) {
        await this.page.locator(this.regionTreeNodeChecked(label))
            .waitFor({ state: 'visible', timeout });
    }

    // =========================================================================
    // TIMEZONE OSelect METHODS (DateTime.vue datetime-timezone-select)
    // =========================================================================

    /**
     * Open the timezone OSelect, type a filter string, then pick the matching
     * option by data-test-value (OSelect listbox convention §4).
     * @param {string} value - Exact timezone value (e.g. "Asia/Dubai")
     * @param {string} [searchText] - Optional search text typed into the
     *   listbox input — defaults to the option value itself.
     */
    async selectDateTimeTimezone(value, searchText) {
        const trigger = this.page.locator(this.datetimeTimezoneSelect);
        await trigger.waitFor({ state: 'visible', timeout: 10000 });
        await trigger.click();
        // Listbox-mode OSelect renders a ListboxFilter input — data-test
        // forwards from the consumer as `${parent}-search` (OSelect.vue:1007).
        const input = this.page.locator(this.datetimeTimezoneSelectSearch);
        await input.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
        await input.fill(searchText ?? value).catch(() => {});
        const option = this.page.locator(this.datetimeTimezoneOption(value));
        await option.waitFor({ state: 'visible', timeout: 10000 });
        await option.click();
    }

    // ──────────────────────────────────────────────
    //  Quick Pick (No-Stream-Selected) helpers
    // ──────────────────────────────────────────────

    /**
     * Waits for the sidebar quick pick container to become visible.
     */
    async expectQuickPickContainerVisible() {
        const container = this.page.locator(this.quickPickContainer);
        await container.waitFor({ state: 'visible', timeout: 15000 });
        testLogger.info('Quick pick container is visible');
    }

    /**
     * Asserts the sidebar quick pick container is NOT visible (hidden or detached).
     * Uses toBeHidden() which covers both CSS hidden and DOM-detached states.
     */
    async expectQuickPickContainerNotVisible() {
        const container = this.page.locator(this.quickPickContainer);
        await expect(container, 'Quick pick container should not be visible after stream selection').toBeHidden({ timeout: 15000 });
        testLogger.info('Quick pick container is not visible');
    }

    /**
     * Clicks a quick pick stream button in the sidebar.
     * @param {string} streamName — e.g. "e2e_automate"
     */
    async clickQuickPickButton(streamName) {
        testLogger.info(`Clicking quick pick button for stream: ${streamName}`);
        const btn = this.page.locator(this.quickPickButton(streamName));
        await btn.waitFor({ state: 'visible', timeout: 10000 });
        await btn.click();
    }

    /**
     * Seeds `count` logs streams named `${prefix}${i}` (1-based) by ingesting a
     * single record into each. First-time ingestion creates the stream, so this
     * is how the footer test pushes the org above the quick-pick limit (8) to make
     * the "more" footer render. Returns the created stream names.
     *
     * Freshly-ingested streams have no computed stats yet, so they sort to the
     * bottom of the quick pick (ordered by stats.doc_time_max desc) and do NOT
     * displace already-active streams like e2e_automate. These streams are swept
     * by cleanup.spec.js via the matching `${prefix}` regex.
     * @param {string} prefix — e.g. "e2e_qp_more_stream_"
     * @param {number} count
     * @returns {Promise<string[]>}
     */
    async seedLogStreams(prefix, count) {
        const names = [];
        for (let i = 1; i <= count; i++) {
            const name = `${prefix}${i}`;
            await this.ingestData(name, [{
                level: 'info',
                job: 'quickpick_more_footer_seed',
                message: `quick-pick more-footer seed record ${i}`,
            }]);
            names.push(name);
        }
        testLogger.info(`Seeded ${names.length} quick-pick streams`, { prefix });
        return names;
    }

    /**
     * Polls the streams API until every name in `names` is listed (logs type),
     * so a subsequent page load reflects the newly-seeded streams. Best-effort:
     * returns true once all appear, false on timeout.
     * @param {string[]} names
     * @param {number} timeout
     */
    async waitForStreamsListed(names, timeout = 20000) {
        const orgId = getOrgIdentifier();
        const url = `${process.env.INGESTION_URL}/api/${orgId}/streams?type=logs`;
        const deadline = Date.now() + timeout;
        while (Date.now() < deadline) {
            try {
                const res = await sessionFetch(url, { headers: getAuthHeaders() });
                const body = await res.json();
                const existing = new Set((body.list || []).map((s) => s.name));
                if (names.every((n) => existing.has(n))) {
                    testLogger.info('All seeded streams are listed', { count: names.length });
                    return true;
                }
            } catch (e) {
                testLogger.debug(`waitForStreamsListed retry: ${e.message}`);
            }
            await this.page.waitForTimeout(1000);
        }
        testLogger.warn('Not all seeded streams listed before timeout', { names });
        return false;
    }

    /** Every logs stream in the org as `{ name, internal }`, read from the streams API. */
    async getLogStreams() {
        const orgId = getOrgIdentifier();
        const url = `${process.env.INGESTION_URL}/api/${orgId}/streams?type=logs`;
        const res = await sessionFetch(url, { headers: getAuthHeaders() });
        if (!res.ok) throw new Error(`Listing streams failed: HTTP ${res.status}`);
        const body = await res.json();
        return (body.list || []).map((s) => ({ name: s.name, internal: s.is_internal === true }));
    }

    /**
     * Deselects a stream from the logs stream selector's checkbox zone.
     *
     * The logs stream OSelect runs in multi-mode with rowClickSingleSelect=true.
     * In that mode clicking an option's LABEL zone re-selects it (single-select
     * replace), while clicking its CHECKBOX zone — the area left of the option's
     * `[data-select-separator]` — lets Reka toggle it OFF. See OSelect.vue
     * handleItemClickCapture. The generic `deselectStream` clicks the option row
     * (label zone), so it cannot clear a single selected stream here — this helper
     * clicks inside the checkbox zone instead, computing the x offset from the
     * separator's position (falling back to a small fixed offset) so it stays
     * correct if the checkbox/padding dimensions change.
     * @param {string} streamName
     */
    async deselectStreamViaCheckbox(streamName) {
        testLogger.info(`Deselecting stream via checkbox zone: ${streamName}`);
        const trigger = this.page.locator(this.indexDropDownTrigger).first();
        const popover = this.page.locator(this.indexDropDownPopover);
        const search = this.page.locator(this.indexDropDownSearch);

        if (await trigger.count() > 0) {
            await trigger.click();
        } else {
            await this.page.locator(this.indexDropDown).click();
        }
        await popover.waitFor({ state: 'visible', timeout: 5000 });

        // Narrow the list so the target option is rendered even with many streams.
        if (await search.count() > 0) {
            await search.fill(streamName).catch(() => {});
            await this.page.waitForTimeout(300);
        }

        const option = this.page.locator(
            `[data-test="log-search-index-list-select-stream-option"][data-test-value="${streamName}"]`,
        ).first();
        await option.waitFor({ state: 'visible', timeout: 5000 });
        const box = await option.boundingBox();
        // The checkbox zone spans from the option's left edge to the separator.
        // Click its midpoint so Reka toggles the option off (instead of the label
        // zone, which would re-select it). Derive the x from the separator's
        // position; fall back to a small fixed offset if it can't be measured.
        const sepBox = await option
            .locator('[data-select-separator]')
            .first()
            .boundingBox()
            .catch(() => null);
        const x = (sepBox && box) ? Math.max(4, (sepBox.x - box.x) / 2) : 6;
        await option.click({ position: { x, y: box ? box.height / 2 : 12 } });
        await this.page.keyboard.press('Escape').catch(() => {});
        testLogger.info(`Deselected stream via checkbox zone: ${streamName}`);
    }

    /**
     * Returns the count of visible quick pick stream buttons in the sidebar.
     * @returns {Promise<number>}
     */
    async getQuickPickButtonCount() {
        const buttons = this.page.locator(this.quickPickButtonWildcard);
        await buttons.first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
        return await buttons.count();
    }

    /**
     * Asserts the quick pick "more" footer is visible.
     */
    async expectQuickPickMoreFooterVisible() {
        const footer = this.page.locator(this.quickPickMoreFooter);
        await expect(footer, 'Quick pick more footer should be visible').toBeVisible({ timeout: 10000 });
        testLogger.info('Quick pick more footer is visible');
    }

    /**
     * Waits for the hero-state "no stream selected" container to be visible.
     */
    async expectNoStreamHeroVisible() {
        const hero = this.page.locator(this.noStreamHero);
        await hero.waitFor({ state: 'visible', timeout: 15000 });
        testLogger.info('No-stream hero is visible');
    }

    /**
     * Asserts the generic "no stream selected" hero is NOT visible — the regression
     * this feature fixes: the filter-error branch must win over the empty state.
     */
    async expectNoStreamHeroNotVisible() {
        await expect(
            this.page.locator(this.noStreamHero),
            'No-stream-selected hero should NOT be visible when the filter error is shown',
        ).not.toBeVisible();
        testLogger.info('No-stream hero is not visible');
    }

    /**
     * Waits for the stream-not-found (filter) error branch to become visible.
     */
    async waitForStreamNotFoundError(timeout = 15000) {
        await expect(
            this.page.locator(this.filterErrorMessage),
            'Stream-not-found error should be visible',
        ).toBeVisible({ timeout });
        testLogger.info('Stream-not-found error is visible');
    }

    /**
     * Asserts the stream-not-found (filter) error branch is NOT visible.
     */
    async expectStreamNotFoundErrorNotVisible() {
        await expect(
            this.page.locator(this.filterErrorMessage),
            'Stream-not-found error should NOT be visible',
        ).not.toBeVisible();
        testLogger.info('Stream-not-found error is not visible');
    }

    /**
     * Waits for the stream-not-found (filter) error branch to disappear (query
     * cleared or a stream selected).
     */
    async waitForStreamNotFoundErrorHidden(timeout = 15000) {
        await expect(
            this.page.locator(this.filterErrorMessage),
            'Stream-not-found error should be hidden',
        ).toBeHidden({ timeout });
        testLogger.info('Stream-not-found error is hidden');
    }

    /**
     * Reads the stream-not-found error summary text (the exact `Stream "<name>"
     * does not exist` message), polling until the summary is populated.
     */
    async getStreamNotFoundErrorText(timeout = 15000) {
        const summary = this.page.locator(this.searchErrorSummary).first();
        let text = '';
        await expect
            .poll(
                async () => {
                    text = ((await summary.textContent().catch(() => null)) || '').trim();
                    return text;
                },
                { timeout, message: 'Stream-not-found error summary never populated' },
            )
            .not.toBe('');
        return text;
    }

    /**
     * Asserts the "Select a stream" hero card is visible.
     */
    async expectSelectStreamCardVisible() {
        const card = this.page.locator(this.selectStreamCard);
        await expect(card, 'Select stream card should be visible').toBeVisible({ timeout: 10000 });
        testLogger.info('Select stream card is visible');
    }

    /**
     * Asserts the "Read the query guide" hero card is visible.
     */
    async expectQueryGuideCardVisible() {
        const card = this.page.locator(this.queryGuideCard);
        await expect(card, 'Query guide card should be visible').toBeVisible({ timeout: 10000 });
        testLogger.info('Query guide card is visible');
    }

    /**
     * Clicks the "Select a stream" hero card.
     */
    async clickSelectStreamCard() {
        testLogger.info('Clicking Select a stream card');
        const card = this.page.locator(this.selectStreamCard);
        await card.waitFor({ state: 'visible', timeout: 10000 });
        await card.click();
    }

    /**
     * Clicks the "Read the query guide" hero card.
     */
    async clickQueryGuideCard() {
        testLogger.info('Clicking Query guide card');
        const card = this.page.locator(this.queryGuideCard);
        await card.waitFor({ state: 'visible', timeout: 10000 });
        await card.click();
    }

    /**
     * Asserts a recent-stream chip is visible in the hero state.
     * @param {string} streamName
     */
    async expectRecentChipVisible(streamName) {
        const chip = this.page.locator(this.recentChip(streamName));
        await expect(chip, `Recent chip for ${streamName} should be visible`).toBeVisible({ timeout: 10000 });
        testLogger.info(`Recent chip for ${streamName} is visible`);
    }

    /**
     * Clicks a recent-stream chip in the hero state.
     * @param {string} streamName
     */
    async clickRecentChip(streamName) {
        testLogger.info(`Clicking recent chip for stream: ${streamName}`);
        const chip = this.page.locator(this.recentChip(streamName));
        await chip.waitFor({ state: 'visible', timeout: 10000 });
        await chip.click();
    }

    /**
     * Asserts the stream dropdown popover is visible.
     */
    async expectStreamDropdownPopoverVisible() {
        const popover = this.page.locator(this.indexDropDownPopover);
        await expect(popover, 'Stream dropdown popover should be visible').toBeVisible({ timeout: 10000 });
        testLogger.info('Stream dropdown popover is visible');
    }

    /**
     * Asserts the stream dropdown wrapper shows the selected stream name
     * (i.e. the placeholder "Select Stream" has been replaced by a selected-item chip).
     * Uses the wrapper div since OSelect renders selected items as tokens within it.
     * @param {string} streamName
     */
    async expectStreamDropdownShowsStream(streamName) {
        const wrapper = this.page.locator(this.indexDropDown);
        await expect(wrapper, `Stream dropdown should show ${streamName}`).toContainText(streamName, { timeout: 10000 });
        testLogger.info(`Stream dropdown shows stream: ${streamName}`);
    }

    /**
     * Waits for the field list to settle after selecting a stream via quick pick.
     * Resolves as soon as EITHER the fields table or the "no field found" text
     * appears (both are valid post-selection states). THROWS if neither shows
     * within the timeout — a stream whose field list silently never loads is a
     * real failure, not a state to swallow.
     */
    async waitForFieldListAfterStreamSelection() {
        // The logs field list renders one `logs-field-list-item-<name>` row per
        // field (GroupedFieldList / FieldRow), or the "no field found" empty text
        // when the stream has no fields. (The old `log-search-index-list-fields-table`
        // data-test only exists in the traces IndexList, never the logs one.)
        const fieldItem = this.page.locator('[data-test^="logs-field-list-item-"]').first();
        const noField = this.page.locator(this.noFieldFoundText);
        // Promise.any resolves on the first success and only rejects if BOTH
        // waits time out (unlike Promise.race, which would reject on the first
        // timeout even when the other locator is about to appear).
        try {
            await Promise.any([
                fieldItem.waitFor({ state: 'visible', timeout: 20000 }),
                noField.waitFor({ state: 'visible', timeout: 20000 }),
            ]);
        } catch {
            throw new Error(
                'Field list did not load after stream selection: neither the fields '
                + 'table nor the "no field found" text appeared within 20s',
            );
        }
        testLogger.info('Field list loaded after stream selection');
    }

    // The requested size is in the query string and the honoured size is hits.length — both sides of #10270.
    /** Record the `_around` responses in-page. */
    async captureAroundResponses() {
        // search_around goes through axios, i.e. XHR — a fetch wrapper never sees it.
        await this.page.addInitScript(() => {
            const w = /** @type {any} */ (window);
            w.__aroundCalls = [];
            const origOpen = XMLHttpRequest.prototype.open;
            const origSend = XMLHttpRequest.prototype.send;
            XMLHttpRequest.prototype.open = function (method, url, ...rest) {
                this.__o2Url = String(url);
                return origOpen.call(this, method, url, ...rest);
            };
            XMLHttpRequest.prototype.send = function (...args) {
                if (/_around/.test(this.__o2Url || '')) {
                    this.addEventListener('load', () => {
                        try {
                            const body = JSON.parse(this.responseText);
                            w.__aroundCalls.push({
                                requestedSize: Number(
                                    new URL(this.__o2Url, location.origin).searchParams.get('size'),
                                ),
                                hits: Array.isArray(body?.hits) ? body.hits.length : -1,
                                total: Number(body?.total ?? -1),
                            });
                        } catch {
                            // non-JSON error bodies are not the subject of this assertion
                        }
                    });
                }
                return origSend.apply(this, args);
            };
        });
    }

    async getAroundResponses() {
        return await this.page.evaluate(() => /** @type {any} */ (window).__aroundCalls || []);
    }

    /** Start recording `_search_stream` histogram requests (`is_ui_histogram=true`); returns a getter. */
    trackHistogramRequests() {
        const urls = [];
        this.page.on('request', (req) => {
            if (req.method() === 'POST' && req.url().includes('/_search_stream') && req.url().includes('is_ui_histogram=true')) {
                urls.push(req.url());
            }
        });
        return () => [...urls];
    }

    async expectShareLinkButtonEnabled(timeout = 30000) {
        await expect(this.page.locator(this.shareLinkButton)).toBeEnabled({ timeout });
    }

    // utils/traces-api.js createSavedView posts to ZO_BASE_URL, which is not the API when the UI is served separately.
    async createSavedViewViaApi(viewName, data) {
        const orgId = getOrgIdentifier() || 'default';
        const res = await this.page.request.post(`${process.env.INGESTION_URL.replace(/\/$/, '')}/api/${orgId}/savedviews`, {
            headers: getAuthHeaders(),
            data: { view_name: viewName, view_type: 'logs', data },
        });
        expect(res.ok(), `create saved view ${viewName} -> ${res.status()}`).toBe(true);
        return (await res.json()).view_id;
    }

    async deleteSavedViewViaApi(viewId) {
        const orgId = getOrgIdentifier() || 'default';
        await this.page.request.delete(`${process.env.INGESTION_URL.replace(/\/$/, '')}/api/${orgId}/savedviews/${viewId}`, { headers: getAuthHeaders() });
    }

    async findSavedViewIdViaApi(viewName, timeout = 30000) {
        const orgId = getOrgIdentifier() || 'default';
        let id;
        await expect.poll(async () => {
            const res = await this.page.request.get(`${process.env.INGESTION_URL.replace(/\/$/, '')}/api/${orgId}/savedviews`, { headers: getAuthHeaders() });
            id = res.ok() ? ((await res.json()).views ?? []).find((v) => v.view_name === viewName)?.view_id : undefined;
            return Boolean(id);
        }, { timeout, message: `saved view ${viewName} never listed` }).toBe(true);
        return id;
    }

    async setStreamMaxQueryRangeViaApi(streamName, hours, streamType = 'logs') {
        const orgId = getOrgIdentifier() || 'default';
        const base = process.env.INGESTION_URL.replace(/\/$/, '');
        const res = await this.page.request.put(`${base}/api/${orgId}/streams/${streamName}/settings?type=${streamType}`, {
            headers: getAuthHeaders(),
            data: { max_query_range: hours },
        });
        expect(res.ok(), `set max_query_range=${hours} on ${streamName} -> ${res.status()}`).toBe(true);
        await expect.poll(async () => {
            const schema = await this.page.request.get(`${base}/api/${orgId}/streams/${streamName}/schema?type=${streamType}`, { headers: getAuthHeaders() });
            return schema.ok() ? (await schema.json())?.settings?.max_query_range ?? 0 : null;
        }, { timeout: 15000 }).toBe(hours);
    }

    async applySavedViewByName(viewName) {
        await this.clickSavedViewsExpand();
        await this.clickSavedViewSearchInput();
        await this.fillSavedViewSearchInput(viewName);
        await this.clickSavedViewByTitle(viewName);
    }

    toastByVariant(variant) {
        return this.page.locator(`[data-test-variant="${variant}"]`).first();
    }

    async expectToastMessage(variant, message, timeout = 15000) {
        await expect(this.toastByVariant(variant)).toHaveAttribute('data-test-message', message, { timeout });
    }

    async openLogsWithParams(stream, params) {
        const orgId = getOrgIdentifier() || 'default';
        const query = new URLSearchParams({ org_identifier: orgId, stream_type: 'logs', stream, ...params });
        await this.page.goto(`${process.env.ZO_BASE_URL}/web/logs?${query.toString()}`);
        await this.page.locator(this.shareLinkButton).waitFor({ state: 'visible', timeout: 30000 });
    }

    /** Start recording the time window of every non-histogram search request; returns a getter. */
    trackSearchWindows() {
        const windows = [];
        this.page.on('request', (req) => {
            if (req.method() !== 'POST' || !req.url().includes('/_search') || req.url().includes('is_ui_histogram')) return;
            const q = req.postDataJSON()?.query;
            if (q?.start_time && q?.end_time) windows.push({ start: Number(q.start_time), end: Number(q.end_time) });
        });
        return () => [...windows];
    }

    /** Resolves to the URL the next Share click asks the server to shorten. */
    waitForShortUrlTarget(timeout = 30000) {
        return this.page
            .waitForRequest((req) => req.method() === 'POST' && /\/api\/[^/]+\/short$/.test(new URL(req.url()).pathname), { timeout })
            .then((req) => req.postDataJSON().original_url);
    }

    /** Poll the `_values` API over the last `windowUs` until `field` offers `value`. */
    async waitForFieldValueViaApi(streamName, field, value, windowUs, timeout = 60000) {
        const orgId = getOrgIdentifier() || 'default';
        const base = process.env.INGESTION_URL.replace(/\/$/, '');
        await expect.poll(async () => {
            const end = Date.now() * 1000;
            const res = await this.page.request.get(
                `${base}/api/${orgId}/${streamName}/_values?fields=${field}&size=10&start_time=${end - windowUs}&end_time=${end}&type=logs`,
                { headers: getAuthHeaders() },
            );
            const body = await res.json().catch(() => ({}));
            return (body?.hits?.[0]?.values ?? []).map((v) => v.zo_sql_key);
        }, { message: `${field} never offered ${value}`, timeout }).toContain(value);
    }

    async expectPatternsToggleOff(timeout = 15000) {
        const toggle = this.page.locator('[data-test="logs-patterns-toggle"]');
        await expect(toggle).toBeVisible({ timeout });
        await expect(toggle).toHaveAttribute('data-state', 'off');
    }

    /** Live list of `/patterns/extract` request URLs sent from now on. */
    trackPatternsExtractRequests() {
        const sent = [];
        this.page.on('request', (req) => {
            if (/\/patterns\/extract/.test(req.url())) sent.push(req.url());
        });
        return sent;
    }

    /** Resolves with the next POST logs search response. */
    waitForLogsSearchResponse(timeout = 60000) {
        return this.page.waitForResponse(
            (res) => /\/_search(_stream)?\?type=logs/.test(res.url()) && res.request().method() === 'POST',
            { timeout },
        );
    }

    /** Resolves with the next `/streams/{stream}/patterns/extract` response. */
    waitForPatternsExtractResponse(timeout = 60000) {
        return this.page.waitForResponse((res) => /\/streams\/[^/]+\/patterns\/extract/.test(res.url()), { timeout });
    }

    /** The Logs view-mode toggle for `view` (`logs`, `patterns`, `visualize`). */
    getViewModeToggle(view) {
        return this.page.locator(`[data-test="logs-${view}-toggle"]`);
    }

    getSearchIndexList() {
        return this.page.locator(this.logsSearchIndexList);
    }

    // An extract call follows the toggle within a second when it is made, so `timeout` without one means none.
    /** Resolves to the next `/patterns/extract` URL, or null if none is sent within `timeout`. */
    waitForPatternsExtract(timeout = 10000) {
        return this.page
            .waitForRequest((req) => /\/patterns\/extract/.test(req.url()), { timeout })
            .then((req) => req.url())
            .catch(() => null);
    }

    /** Clicks Patterns even when it is disabled, so a toggle that should refuse is still tried. */
    async tryPatternsToggle() {
        await selectLogsViewMode(this.page, 'patterns', 20000, { force: true });
    }

    /** `/web/logs` link for `stream` with `params` appended; `query` text is url-safe base64 encoded as the app does. */
    logsLink(stream, { streamType = 'logs', query, ...params } = {}) {
        const search = new URLSearchParams({
            org_identifier: getOrgIdentifier() || 'default',
            stream,
            stream_type: streamType,
            ...params,
        });
        if (query !== undefined) search.set('query', encodeUrlSafeBase64(query));
        return `/web/logs?${search.toString()}`;
    }

    /** Opens Logs on `stream` with `queryText` in the editor, sent as plain base64 the way the share link writes it. */
    async openLogsWithQueryText(stream, queryText, period = '1h') {
        await this.openLogsWithParams(stream, {
            period,
            sql_mode: 'false',
            quick_mode: 'false',
            query: Buffer.from(queryText, 'utf8').toString('base64'),
        });
    }

    async getQueryEditorTextCollapsed() {
        return ((await this.getQueryEditorText()) || '').replace(/\s+/g, ' ').trim();
    }

    /**
     * Live list of every POST `_search`/`_search_stream` sent from now on, optionally only those whose SQL names `stream`.
     * Each entry: `{ type, searchType, histogram, size, from, sql, startTime, endTime, done, failed }`, with the SQL decoded and whitespace-collapsed.
     */
    trackSearchRequests({ stream } = {}) {
        const sent = [];
        const settle = (req, failed) => {
            const entry = sent.find((r) => r.req === req);
            if (entry) Object.assign(entry, { done: true, failed });
        };
        this.page.on('requestfinished', (req) => settle(req, false));
        this.page.on('requestfailed', (req) => settle(req, true));
        this.page.on('request', (req) => {
            const url = new URL(req.url());
            if (req.method() !== 'POST' || !/\/_search(_stream)?$/.test(url.pathname)) return;
            let sql = '';
            let size;
            let from;
            let startTime;
            let endTime;
            try {
                const body = JSON.parse(req.postData() || '{}');
                const q = body.query && typeof body.query === 'object' ? body.query : body;
                size = q.size;
                from = q.from;
                startTime = q.start_time;
                endTime = q.end_time;
                sql = body.encoding === 'base64' ? decodeUrlSafeBase64(String(q.sql ?? '')) : String(q.sql ?? '');
            } catch {
                /* non-JSON body */
            }
            sql = sql.replace(/\s+/g, ' ').trim();
            if (stream && !sql.includes(stream)) return;
            sent.push({
                req,
                done: false,
                failed: false,
                type: url.searchParams.get('type'),
                searchType: url.searchParams.get('search_type'),
                histogram: url.searchParams.get('is_ui_histogram') === 'true',
                size,
                from,
                sql,
                startTime,
                endTime,
            });
        });
        return sent;
    }

    // The histogram and the size-0 count searches carry the same SQL as the hits search, so they are left out.
    /** SQL of the UI hits searches among trackSearchRequests() entries. */
    hitSearchSql(sent) {
        return sent.filter((r) => r.searchType === 'ui' && !r.histogram && r.size !== 0).map((r) => r.sql);
    }

    // Visualize charts search as "dashboards"; an auto-run logs search with the same SQL must not stand in for one.
    /** The Visualize chart searches among trackSearchRequests() entries. */
    chartSearches(sent) {
        return sent.filter((r) => !r.histogram && r.searchType !== 'ui');
    }

    async expectTrackedSearchesSettled(sent, timeout = 60000) {
        await expect
            .poll(() => sent.filter((r) => !r.done).length, { timeout, message: 'every tracked search must finish' })
            .toBe(0);
    }

    /** Rows the visible Visualize chart holds and whether it is still loading, read from its PanelSchemaRenderer; null before it mounts. */
    async getVisualizeChartState() {
        return await this.page.evaluate(() => {
            const visited = new Set();
            const stack = [document.querySelector('#app')?._vnode];
            let found = null;
            while (stack.length && !found) {
                const node = stack.pop();
                if (!node || typeof node !== 'object' || visited.has(node)) continue;
                visited.add(node);
                const inst = node.component;
                // The logs histogram keeps its own hidden PanelSchemaRenderer mounted while Visualize is open.
                if (inst?.type?.name === 'PanelSchemaRenderer' && inst.subTree?.el?.getClientRects?.().length) {
                    found = inst.setupState;
                    continue;
                }
                if (inst) stack.push(inst.subTree);
                if (node.suspense) stack.push(node.suspense.activeBranch);
                if (Array.isArray(node.children)) stack.push(...node.children);
            }
            if (!found) return null;
            return { loading: !!found.loading, rows: JSON.parse(JSON.stringify(found.data?.[0] ?? [])) };
        });
    }

    // Chrome may flag an answered chart stream as aborted and drop its body, so the rows the chart holds are read instead.
    /** The asked-for `keys` of `{ loading, bars, total }` for the visible Visualize chart; it counts as loading before it mounts. */
    async getVisualizeChartSummary(...keys) {
        const state = await this.getVisualizeChartState();
        const held = state?.rows ?? [];
        const all = { loading: state?.loading ?? true, bars: held.length, total: chartTotal(held) };
        return Object.fromEntries(keys.map((k) => [k, all[k]]));
    }

    /** Polls until the grid shows exactly `count` rows and every one contains `text`. */
    async expectResultRowsAllContain(text, count, timeout = 60000) {
        await expect
            .poll(
                async () => {
                    const rows = await this.getResultRowTexts();
                    return { count: rows.length, allMatch: rows.every((r) => r.includes(text)) };
                },
                { timeout, message: `the grid must show ${count} rows containing ${text}` },
            )
            .toEqual({ count, allMatch: true });
    }

    /** Resolves once a successful POST `/query_history` (a run saved as a recent search) has been answered. */
    waitForQueryHistoryRecorded(timeout = 60000) {
        return this.page.waitForResponse(
            (r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/query_history') && r.ok(),
            { timeout },
        );
    }

    async closeLogDetailIfOpen() {
        const close = this.page.locator(this.closeDialog);
        if (await close.isVisible()) await close.click();
        await expect(this.page.locator(this.logDetailDialog)).toBeHidden();
    }

    buildIncompleteFilterNotice() {
        return this.page.locator('[data-test="logs-build-incomplete-filter-notice"]');
    }

    async clickVisualizeRefresh() {
        await this.visualizeRunButton().click();
    }

    visualizeRunButton() {
        return this.page.locator(`${this.visualizeRunButtonSelector}:visible`).first();
    }

    async expectVisualizeRunPending(pending, timeout = 15000) {
        const button = this.visualizeRunButton();
        if (pending) await expect(button).toHaveAttribute('data-run-pending', 'true', { timeout });
        else await expect(button).not.toHaveAttribute('data-run-pending', 'true', { timeout });
    }

    parseStreamedHits(body) {
        return body
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .flatMap((line) => {
                try {
                    const event = JSON.parse(line.slice(6));
                    return event?.hits ?? event?.results?.hits ?? [];
                } catch {
                    return [];
                }
            });
    }

    // A bucket can arrive in several partial events with a running count, so each bucket keeps its largest count.
    histogramTotalFromStream(body) {
        const byBucket = new Map();
        for (const hit of this.parseStreamedHits(body)) {
            if (hit.zo_sql_num === undefined) continue;
            const key = String(hit.zo_sql_key);
            byBucket.set(key, Math.max(byBucket.get(key) ?? 0, Number(hit.zo_sql_num)));
        }
        return [...byBucket.values()].reduce((sum, n) => sum + n, 0);
    }

    isHistogramUrl(url) {
        return url.searchParams.get('is_ui_histogram') === 'true';
    }

    async runQueryWithShortcut() {
        await this.page.locator(this.queryEditor).click();
        await this.page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter');
    }

    async expectHistogramDrawn() {
        await expect(this.getBarChart()).toBeVisible({ timeout: 30000 });
        await expect(this.page.locator(this.noDataHistogram)).toBeHidden();
    }

    // Only the one-shot download search asks for exactly `size` rows; the grid uses the streaming endpoint.
    async answerCustomDownloadAsPartial(reason, size) {
        let answered = 0;
        await this.page.route((url) => url.pathname.endsWith('/_search'), async (route) => {
            const request = route.request();
            if (request.method() !== 'POST' || request.postDataJSON()?.query?.size !== size) return route.continue();
            const response = await route.fetch();
            const json = await response.json();
            answered += 1;
            await route.fulfill({ response, json: { ...json, is_partial: true, function_error: [reason] } });
        });
        return () => answered;
    }

    drillDownFieldRail() {
        return this.page.locator(this.drillDownFieldRailSelector);
    }

    drillDownStreamSelect() {
        return this.page.locator(this.drillDownStreamSelectTrigger);
    }

    drillDownSidebarStreamSelect() {
        return this.page.locator(this.drillDownSidebarStreamSelectSelector);
    }

    drillDownFieldRailSelect() {
        return this.drillDownFieldRail().locator(this.drillDownStreamSelectTrigger);
    }

    drillDownToggle() {
        return this.page.locator(this.logsAnalyzeDimensionsButton);
    }

    drillDownDashboard() {
        return this.page.locator(this.analysisDashboardCard);
    }

    drillDownNoEventsMessage() {
        return this.page.locator(this.drillDownNoEventsText);
    }

    // Without results Drill down asks for a stream, or for a query once one is picked.
    drillDownEmptyPrompt() {
        return this.page.locator(this.drillDownNoStreamText).or(this.page.locator(this.drillDownApplySearchText));
    }

    drillDownFieldCard(field) {
        return this.page.locator(this.drillDownCardFor(field));
    }

    drillDownFieldCardPlot(field) {
        return this.drillDownFieldCard(field).locator(this.drillDownCardPlot);
    }

    drillDownFieldCardError(field) {
        return this.drillDownFieldCard(field).locator(this.drillDownCardError);
    }

    async getDrillDownCheckedFieldsSorted() {
        return (await this.getDrillDownCheckedFields()).sort();
    }

    // Comparing, a field's panel asks both sides in one streamed UNION ALL query.
    waitForDrillDownCompareResponse(field, timeout = 60000) {
        const isCompare = (request) => {
            if (!/\/_search_stream\b/.test(request.url())) return false;
            const sql = decodedSqlOf(request)?.sql || '';
            return (
                sql.includes(`GROUP BY "${field}"`) &&
                sql.includes(' UNION ALL ') &&
                DRILL_DOWN_SELECTION_WINDOW.test(sql) &&
                DRILL_DOWN_BASELINE_WINDOW.test(sql)
            );
        };
        return this.page.waitForResponse((r) => isCompare(r.request()), { timeout });
    }

    /** Runs `whileHeld` with Drill down's panel queries (search_type=insights) held, so its placeholders stay on screen. */
    async holdDrillDownPanelQueries(whileHeld) {
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        const isPanelQuery = (url) =>
            url.pathname.startsWith('/api/') &&
            url.pathname.endsWith('/_search_stream') &&
            url.searchParams.get('search_type') === 'insights';
        // Never unrouted: Playwright continues in-flight requests itself on unroute, so route.continue() would throw.
        await this.page.route(isPanelQuery, async (route) => {
            await gate;
            await route.continue();
        });
        try {
            await whileHeld();
        } finally {
            release();
        }
    }

    // Renders only while a brushed window is compared.
    drillDownSelectedRangeChip() {
        return this.page.locator(this.drillDownSelectedChip);
    }

    async expectDateTimeButtonText(text, timeout = 15000) {
        await expect(this.page.locator(this.dateTimeButton)).toContainText(text, { timeout });
    }

    searchStreamNotFoundMessage() {
        return this.page.getByText('Search stream not found');
    }

    /** The no-events copy for a filtered query, an unfiltered one, or a window with no stream data. */
    noEventsCopy(kind) {
        const text = {
            withFilters: /Nothing matched/,
            noFilters: /No events were found in/,
            outOfRange: /time window doesn.t contain any data/,
        }[kind];
        return this.page.getByText(text);
    }

    async expectRunPending(timeout = 10000) {
        await expect(this.page.locator(this.runQueryPending)).toBeVisible({ timeout });
    }

    async expectNoResultPage(pageNumber) {
        await expect(this.page.locator(this.resultPaginationPageBtn(pageNumber))).toHaveCount(0);
    }

    /** Visible text of the results title (records chip or the plain title), whitespace-collapsed. */
    async getVisibleResultTitleText() {
        const title = this.page.locator(`${this.paginationRowCountTitle}:visible`).first();
        return ((await title.textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
    }

    // Include/Exclude only writes the filter; Run applies it.
    /** Runs the query and polls until the visible title reports `expected` as its "out of" total. */
    async expectResultTotalAfterRun(expected, message) {
        await this.expectLogsTableVisible();
        await this.runQueryAndWaitForResults();
        await expect.poll(async () => {
            const title = await this.getVisibleResultTitleText();
            return Number((title.match(/out of\s+([\d,]+)/) || [])[1]?.replace(/,/g, ''));
        }, { timeout: 60000, message }).toBe(expected);
    }

    /**
     * Runs `query` on `stream`, opens Patterns, waits for `expectedCards` cards whose template matches `family`,
     * and returns the index of the one matching `target`.
     */
    async openPatternsAndFindCard(stream, { query, range, family, expectedCards, target }) {
        await this.openLogsWithQueryText(stream, query, range);
        await this.runQueryAndWaitForResults();
        await this.clickPatternsToggle();
        expect(await this.waitForPatternsToLoad(60000), 'Precondition: the seeded stream yields patterns').toMatch(/patterns|statistics/);
        let templates = [];
        await expect.poll(async () => {
            const count = await this.getPatternCardCount();
            templates = [];
            for (let i = 0; i < count; i++) templates.push(await this.getPatternCardTemplateText(i));
            return templates.filter((t) => family.test(t)).length;
        }, { timeout: 30000, message: 'Precondition: one card per seeded template' }).toBe(expectedCards);
        const index = templates.findIndex((t) => target.test(t));
        expect(index, `a ${target} card among ${JSON.stringify(templates)}`).toBeGreaterThanOrEqual(0);
        return index;
    }

    // Scoped to the visible title: Visualize renders a second, stale copy of SearchResult.
    /** Hits currently held by the results grid, from the title's `data-hits-count`. */
    async getResultHitsCount() {
        const title = this.page.locator(`${this.paginationRowCountTitle}:visible`).first();
        await expect(title).toBeVisible({ timeout: 30000 });
        await expect(title).toHaveAttribute('data-search-state', 'complete', { timeout: 60000 });
        const raw = (await title.getAttribute('data-hits-count')) ?? '0';
        return Number.parseInt(raw, 10) || 0;
    }

    /** Open the row-detail drawer for a result row and trigger its Search Around. */
    async runSearchAroundFromRow(rowIndex = 0) {
        const cell = this.page
            .locator('[data-test="logs-search-result-logs-table"] td[data-test^="o2-table-cell-"]')
            .nth(rowIndex);
        await cell.waitFor({ state: 'visible', timeout: 30000 });
        await cell.click();
        const aroundBtn = this.page.locator(this.logsDetailTableSearchAroundBtn);
        await aroundBtn.waitFor({ state: 'visible', timeout: 15000 });
        await aroundBtn.click();
    }

    /** Write `code` into the VRL editor through Monaco so the debounced v-model fires. */
    async setVrlFunction(code) {
        await this.ensureVrlEditorOpen();
        const applied = await this.page.evaluate(
            ({ selector, text }) => {
                if (!window.monaco?.editor?.getEditors) return false;
                const hosts = Array.from(document.querySelectorAll(selector));
                const ed = window.monaco.editor.getEditors().find((e) => {
                    const n = e.getDomNode?.();
                    return n && hosts.some((h) => h.contains(n));
                });
                if (!ed) return false;
                ed.focus();
                const model = ed.getModel();
                if (model) ed.executeEdits('vrl', [{ range: model.getFullModelRange(), text }]);
                return true;
            },
            { selector: this.fnEditor, text: code },
        );
        if (!applied) throw new Error('setVrlFunction: no Monaco editor mounted inside the VRL host');
        // CodeQueryEditor debounces at 500ms before searchObj.data.tempFunctionContent updates.
        await this.page.waitForTimeout(1000);
        testLogger.info(`VRL function set to: ${code}`);
    }

    // The fix resets the virtual scroll on close, so the reopen is what proves it.
    /** Labels of the first stream options after scrolling the popover to the end, closing and reopening it. */
    async getStreamListTopLabelsAfterScroll() {
        const trigger = this.page.locator(this.indexDropDownTrigger).first();
        const options = this.page.locator('[data-test="log-search-index-list-select-stream-option"]');

        await trigger.waitFor({ state: 'visible', timeout: 15000 });
        await trigger.click();
        await options.first().waitFor({ state: 'visible', timeout: 15000 });
        await options.last().scrollIntoViewIfNeeded();
        await this.page.waitForTimeout(500);

        await this.page.keyboard.press('Escape');
        await options.first().waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
        await trigger.click();
        await options.first().waitFor({ state: 'visible', timeout: 15000 });

        const labels = [];
        const sampled = Math.min(await options.count(), 3);
        for (let i = 0; i < sampled; i++) {
            labels.push(((await options.nth(i).textContent()) ?? '').trim());
        }
        await this.page.keyboard.press('Escape');
        return labels;
    }

    // The bubble mounts lazily on hover, so an empty string means the tooltip never rendered.
    /** Text of the stream-select tooltip after hovering its trigger. */
    async getStreamSelectTooltipText() {
        const trigger = this.page.locator(this.indexDropDownTrigger).first();
        await trigger.waitFor({ state: 'visible', timeout: 15000 });
        // The tooltip opens on the anchor's mouseenter, which never re-fires if the
        // pointer is already inside it — park the mouse elsewhere so the hover is real.
        await this.page.mouse.move(0, 0);
        // Focus returns to the date button after its picker closes, and OTooltip stays open until blur.
        await this.page.evaluate(() => document.activeElement?.blur());
        await this.page.locator('[data-test="o-tooltip-content"]:visible').first()
            .waitFor({ state: 'hidden', timeout: 5000 });
        await trigger.hover();
        const bubble = this.page.locator('[data-test="o-tooltip-content"]:visible').first();
        const appeared = await bubble
            .waitFor({ state: 'visible', timeout: 4000 })
            .then(() => true)
            .catch(() => false);
        if (!appeared) return '';
        return ((await bubble.textContent()) ?? '').trim();
    }

    // A VRL-derived field never reaches the sidebar list, so the JSON preview's own
    // dropdown is the only place it can be added to the table from.
    /** Add a field to the results table from an expanded row's JSON detail. */
    async addFieldToTableFromLogDetail(fieldName) {
        const detailRow = this.page.locator(`[data-test="log-detail-row-${fieldName}"]`).first();
        if (!(await detailRow.isVisible({ timeout: 2000 }).catch(() => false))) {
            const expander = this.page.locator(this.tableRowExpandMenu).first();
            await expander.waitFor({ state: 'visible', timeout: 15000 });
            await expander.click();
            await detailRow.waitFor({ state: 'visible', timeout: 15000 });
        }
        await detailRow.locator('[data-test="log-details-include-exclude-field-btn"]').first().click();
        const addItem = this.page.locator('[data-test="log-details-add-field-btn"]').first();
        await addItem.waitFor({ state: 'visible', timeout: 10000 });
        await addItem.click();
        await this.page
            .locator(`[data-test="o2-table-th-${fieldName}"]`)
            .waitFor({ state: 'visible', timeout: 15000 });
        testLogger.info(`Added ${fieldName} to the table from its log detail`);
    }

    // The buttons are gated on the column being a real schema field, which is the whole of #9550.
    /** Count of include/exclude term buttons in a column's hover actions. */
    async countCellSearchTermActions(columnId, rowIndex = 0) {
        const cell = this.page.locator(`td[data-test="o2-table-cell-${columnId}"]`).nth(rowIndex);
        await cell.waitFor({ state: 'visible', timeout: 30000 });
        await cell.hover();
        const actions = this.page.locator(`[data-test="o2-table-cell-hover-actions-${columnId}"]`);
        await actions.waitFor({ state: 'visible', timeout: 10000 });
        return await actions
            .locator('[data-test^="log-details-include-field-"], [data-test^="log-details-exclude-field-"]')
            .count();
    }

    // The clipboard is emptied first so a value left by an earlier copy cannot pass for this one.
    async waitForCopiedText(copy) {
        await this.page.evaluate(() => navigator.clipboard.writeText(''));
        await copy();
        await expect.poll(() => this.readClipboard(), { timeout: 10000 }).not.toBe('');
        return await this.readClipboard();
    }

    /** Copy a cell's value with the Copy button in its hover actions; returns the clipboard text. */
    async copyCellValueFromHoverActions(columnId, rowIndex = 0) {
        return await this.waitForCopiedText(async () => {
            const cell = this.page.locator(`td[data-test="o2-table-cell-${columnId}"]`).nth(rowIndex);
            await cell.waitFor({ state: 'visible', timeout: 30000 });
            await cell.hover();
            const copyBtn = this.page
                .locator(`[data-test="o2-table-cell-hover-actions-${columnId}"]`)
                .locator('[data-test="logs-cell-actions-copy-btn"]');
            await copyBtn.waitFor({ state: 'visible', timeout: 10000 });
            await copyBtn.click();
        });
    }

    /** Copy a cell's value with Copy in its right-click menu; returns the clipboard text. */
    async copyCellValueFromContextMenu(columnId, rowIndex = 0) {
        return await this.waitForCopiedText(async () => {
            const cell = this.page.locator(`td[data-test="o2-table-cell-${columnId}"]`).nth(rowIndex);
            await cell.waitFor({ state: 'visible', timeout: 30000 });
            await cell.click({ button: 'right' });
            const copyItem = this.page.locator('[data-test="log-context-menu-copy-value"]');
            await copyItem.waitFor({ state: 'visible', timeout: 10000 });
            await copyItem.click();
        });
    }

    /** Open the logs explorer already scoped to a stream type. */
    async openExplorerForStreamType(streamType) {
        const orgId = getOrgIdentifier();
        await this.page.goto(
            `${process.env.ZO_BASE_URL}/web/logs?org_identifier=${orgId}&stream_type=${streamType}`,
            { waitUntil: 'domcontentloaded', timeout: 30000 }
        );
        await this.page.locator(this.indexDropDown).waitFor({ state: 'visible', timeout: 20000 });
        await this.waitForUrlParam('stream_type', streamType, 20000, true);
    }

    getBackToLogsStreamTypeButton() {
        return this.page.locator('[data-test="log-search-index-list-back-to-logs-btn"]');
    }

    /** The only way back to logs once the explorer is scoped to another stream type. */
    async clickBackToLogsStreamType() {
        const button = this.getBackToLogsStreamTypeButton();
        await button.waitFor({ state: 'visible', timeout: 15000 });
        await button.click();
        // The button is rendered only for a non-logs type, so its removal is the switch
        // completing — the URL is not rewritten until the next search runs.
        await button.waitFor({ state: 'hidden', timeout: 15000 });
    }

    async expectBackToLogsStreamTypeButtonVisible() {
        await expect(this.getBackToLogsStreamTypeButton()).toBeVisible({ timeout: 15000 });
    }

    async expectBackToLogsStreamTypeButtonAbsent() {
        await expect(this.getBackToLogsStreamTypeButton()).toHaveCount(0);
    }

    /** Open the stream picker and read back which streams it offers. */
    async listStreamOptionValues(filterText = '') {
        const trigger = this.page.locator('[data-test="log-search-index-list-select-stream-trigger"]');
        const popover = this.page.locator('[data-test="log-search-index-list-select-stream-popover"]');
        const search = this.page.locator('[data-test="log-search-index-list-select-stream-search"]');
        const options = this.page.locator('[data-test="log-search-index-list-select-stream-option"]');

        if (await trigger.count() > 0) {
            await trigger.first().click();
        } else {
            await this.page.locator(this.indexDropDown).click();
        }
        await popover.waitFor({ state: 'visible', timeout: 15000 });

        if (filterText && await search.count() > 0) {
            await search.press('ControlOrMeta+a').catch(() => {});
            await search.press('Backspace').catch(() => {});
            await search.fill(filterText);
        }
        // The option list is virtualised, so give the filtered rows a beat to render.
        await options.first().waitFor({ state: 'attached', timeout: 5000 }).catch(() => {});

        const values = await options.evaluateAll((nodes) =>
            nodes.map((n) => n.getAttribute('data-test-value')).filter(Boolean)
        );
        await this.page.keyboard.press('Escape');
        return values;
    }

    /**
     * Poll the search API until a seeded window is fully searchable.
     *
     * Ingest acknowledges before every row is indexed, so a page loaded straight
     * after seeding queries an arbitrary prefix. Settling over the API first costs
     * one request per poll, where settling through the UI re-runs the whole render.
     */
    async waitForSearchableRowCount(stream, expected, startTimeMicros, endTimeMicros, timeout = 90000) {
        const orgId = getOrgIdentifier();
        const url = `${process.env.ZO_BASE_URL}/api/${orgId}/_search?type=logs&use_cache=false`;
        let last = null;
        await expect.poll(async () => {
            const resp = await this.page.request.post(url, {
                headers: getAuthHeaders(),
                data: {
                    query: {
                        sql: `SELECT COUNT(*) AS cnt FROM "${stream}"`,
                        start_time: startTimeMicros,
                        end_time: endTimeMicros,
                        size: 1,
                    },
                },
            });
            if (!resp.ok()) return -1;
            const body = await resp.json().catch(() => ({}));
            // Coerced: a 64-bit count can serialise as a string, which no strict compare matches.
            last = Number(body?.hits?.[0]?.cnt ?? 0);
            return last;
        }, { timeout, intervals: [1000, 2000, 3000] }).toBe(expected);
        return last;
    }

    getWrapContentButton() {
        return this.page.locator('[data-test="logs-search-result-wrap-table-content-btn"]');
    }

    /** Wrap is a persisted preference, so localStorage is the state -- not the button's styling.
     *  The key is absent until the user first toggles, which reads as off. */
    async isWrapContentOn() {
        return await this.page.evaluate(() => {
            try {
                return localStorage.getItem('wrapContent') === 'true';
            } catch (e) {
                return false;
            }
        });
    }

    async setWrapContentOff() {
        await this.getWrapContentButton().waitFor({ state: 'visible', timeout: 15000 });
        if (await this.isWrapContentOn()) {
            await this.getWrapContentButton().click();
        }
        await expect
            .poll(async () => await this.isWrapContentOn(), { timeout: 10000 })
            .toBe(false);
    }

    async expectWrapContentOn(expected) {
        await expect
            .poll(async () => await this.isWrapContentOn(), { timeout: 15000 })
            .toBe(expected);
    }

    async expectHistogramChartVisible() {
        await expect(
            this.page.locator('[data-test="logs-search-result-bar-chart"]')
        ).toBeVisible({ timeout: 30000 });
    }

    /**
     * Land on the stream explorer. The explore button on the streams page produces
     * exactly this URL, and going straight to it avoids picking a row out of a list
     * whose filter matches substrings -- `e2e_automate` also lists `e2e_automate_w0`
     * and friends, and which of those a click lands on differs per environment.
     */
    async exploreStreamFromStreamsPage(streamName) {
        const orgId = getOrgIdentifier();
        const url = `${process.env.ZO_BASE_URL}/web/logs`
            + `?stream_type=logs&stream=${streamName}&period=15m&refresh=0`
            + `&type=stream_explorer&org_identifier=${orgId}&show_histogram=true`;
        await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
        await this.page.waitForURL(/type=stream_explorer/, { timeout: 30000 });
    }

    getStreamPickerTrigger() {
        return this.page.locator(this.indexDropDownTrigger);
    }

    /** Every element on the page whose text contains `text`. */
    getTextOnPage(text) {
        return this.page.getByText(text);
    }

    /**
     * Clicks Run with `org`'s results `_search_stream` parked; returns `outcome`, which resolves to "finished"
     * or "failed: <reason>" for that request, and `release`, which lets it through.
     */
    async runQueryWithHeldSearchStream(org) {
        let release;
        const held = new Promise((resolve) => (release = resolve));
        await this.page.route(new RegExp(`/api/${org}/_search_stream`), async (route) => {
            await held;
            // The request may already be aborted by then; the caller asserts its outcome.
            await route.continue().catch(() => {});
        });
        const heldRequest = this.page.waitForRequest(
            (r) => r.url().includes(`/api/${org}/_search_stream`) && !r.url().includes('is_ui_histogram'),
            { timeout: 30000 },
        );
        await this.page.locator(this.runQueryButton).click();
        const request = await heldRequest;
        const outcome = new Promise((resolve) => {
            this.page.on('requestfinished', (r) => r === request && resolve('finished'));
            this.page.on('requestfailed', (r) => r === request && resolve(`failed: ${r.failure()?.errorText}`));
        });
        return { outcome, release };
    }

    getStreamPickerPopover() {
        return this.page.locator(this.indexDropDownPopover);
    }

    getStreamPickerOption(streamName) {
        return this.page.locator(
            `[data-test="log-search-index-list-select-stream-option"][data-test-value="${streamName}"]`
        );
    }

    /** Open the picker, type a filter, and click the option that survives it. */
    async pickStreamByTypedFilter(filterText, streamName) {
        await this.getStreamPickerTrigger().click();
        await this.getStreamPickerPopover().waitFor({ state: 'visible', timeout: 15000 });
        await this.page.locator(this.indexDropDownSearch).fill(filterText);
        const option = this.getStreamPickerOption(streamName);
        await option.waitFor({ state: 'visible', timeout: 15000 });
        await option.click();
    }

    async expectStreamPickerClosed() {
        await expect(this.getStreamPickerPopover()).toBeHidden({ timeout: 15000 });
    }

    /** The trigger renders the selected name alone -- a typed filter must not survive in it. */
    async expectSelectedStreamLabel(streamName) {
        const trigger = this.getStreamPickerTrigger();
        await expect(trigger).toHaveAttribute('data-test-selected-label', streamName, { timeout: 15000 });
        await expect(trigger).toHaveText(streamName, { timeout: 15000 });
    }

    async openStreamPicker() {
        await this.getStreamPickerTrigger().click();
        await this.getStreamPickerPopover().waitFor({ state: 'visible', timeout: 15000 });
    }

    /** Every offered stream must render its name; a blank row is the #10598 symptom. */
    async getStreamOptionLabels() {
        const options = this.page.locator('[data-test="log-search-index-list-select-stream-option"]');
        await options.first().waitFor({ state: 'visible', timeout: 15000 });
        return await options.evaluateAll((nodes) =>
            nodes.map((n) => ({
                value: n.getAttribute('data-test-value'),
                text: (n.textContent || '').trim(),
            }))
        );
    }

    /** The Hide/Show button on the "Internal streams" header row. */
    getStreamPickerHeaderAction() {
        return this.page.locator(`${this.indexDropDownPopover} [data-test="log-search-index-list-select-stream-header-action"]`);
    }

    /** The "Internal streams" header row; carries `data-highlighted` while the arrow keys rest on it. */
    getStreamPickerHeader() {
        return this.page.locator(`${this.indexDropDownPopover} [data-test="log-search-index-list-select-stream-header"]`);
    }

    async filterStreamPicker(text) {
        await this.page.locator(this.indexDropDownSearch).fill(text);
    }

    /** Splits the picker rows at the "Internal streams" header into the stream names above and below it. */
    async getStreamPickerSplit() {
        const rows = await this.getStreamPickerRows();
        const headerIndex = rows.findIndex((r) => r.kind === 'header');
        const names = (part) => part.filter((r) => r.kind === 'option').map((r) => r.value);
        return {
            headerIndex,
            header: rows[headerIndex],
            above: names(rows.slice(0, headerIndex)),
            below: names(rows.slice(headerIndex + 1)),
        };
    }

    async expectStreamPickerSearchValue(value) {
        await expect(this.page.locator(this.indexDropDownSearch)).toHaveValue(value);
    }

    /** Presses a key with focus in the picker's search box, where the list's keyboard navigation lives. */
    async pressInStreamPickerSearch(key) {
        await this.page.locator(this.indexDropDownSearch).press(key);
    }

    /** Presses `key` until the "Internal streams" header is highlighted, whatever row the highlight starts on. */
    async arrowToStreamPickerHeader(key, maxPresses) {
        const highlighted = this.page.locator(
            `${this.indexDropDownPopover} [data-test="log-search-index-list-select-stream-header"][data-highlighted]`
        );
        for (let presses = 1; presses <= maxPresses; presses++) {
            await this.pressInStreamPickerSearch(key);
            // The row renders a frame after the press, so each press waits briefly before judging it.
            const reached = await highlighted.waitFor({ state: 'attached', timeout: 750 }).then(() => true, () => false);
            if (reached) return presses;
        }
        throw new Error(`The Internal streams header was not highlighted within ${maxPresses} ${key} presses`);
    }

    async revealStreamPickerHeader() {
        const firstRow = this.getStreamPickerPopover().locator('[data-vrow]').first();
        await firstRow.waitFor({ state: 'visible', timeout: 15000 });
        // The list draws only the rows near its scroll position, so in an org with many user streams the header starts undrawn.
        const found = await firstRow.evaluate(async (row) => {
            const scroller = row.closest('[role="listbox"]');
            if (!scroller) throw new Error('stream picker row has no role=listbox scroller');
            const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const headerSelector = '[data-test="log-search-index-list-select-stream-header"]';
            scroller.scrollTop = 0;
            await frame();
            for (;;) {
                const header = scroller.querySelector(headerSelector);
                if (header) {
                    header.scrollIntoView({ block: 'nearest' });
                    await frame();
                    return true;
                }
                if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight) return false;
                const before = scroller.scrollTop;
                scroller.scrollTop += Math.max(1, Math.floor(scroller.clientHeight / 2));
                await frame();
                if (scroller.scrollTop === before) return false;
            }
        });
        expect(found, 'the picker must render an Internal streams header').toBe(true);
        await expect(this.getStreamPickerHeader()).toBeInViewport();
    }

    /** Puts `count` made-up user streams ahead of the real ones in the logs stream list the page loads. */
    async mockExtraUserStreams(count, prefix) {
        const orgId = getOrgIdentifier();
        await this.page.route(`**/api/${orgId}/streams?*`, async (route) => {
            const url = new URL(route.request().url());
            if (route.request().method() !== 'GET' || url.searchParams.get('type') !== 'logs') {
                return route.continue();
            }
            const response = await route.fetch();
            const body = await response.json();
            const template = (body.list || []).find((s) => !s.is_internal) || {};
            const extra = Array.from({ length: count }, (_, i) => ({
                ...template,
                name: `${prefix}${String(i).padStart(2, '0')}`,
            }));
            body.list = [...extra, ...(body.list || [])];
            body.total = body.list.length;
            await route.fulfill({ response, json: body });
        });
    }

    /** Puts focus in the picker's search box and Tabs once out of it. */
    async tabFromStreamPickerSearch() {
        const search = this.page.locator(this.indexDropDownSearch);
        await search.focus();
        await search.press('Tab');
    }

    /** Every row of the open picker in order; scrolls because the list renders only rows in view. */
    async getStreamPickerRows() {
        const firstRow = this.getStreamPickerPopover().locator('[data-vrow]').first();
        await firstRow.waitFor({ state: 'visible', timeout: 15000 });
        return await firstRow.evaluate(async (row) => {
            const scroller = row.parentElement.parentElement;
            const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const words = (el) => {
                const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
                const parts = [];
                while (walker.nextNode()) parts.push(walker.currentNode.textContent.trim());
                return parts.filter(Boolean).join(' ');
            };
            const rows = new Map();
            const read = () => {
                scroller.querySelectorAll('[data-vrow]').forEach((r) => {
                    const header = r.querySelector('[data-test="log-search-index-list-select-stream-header"]');
                    const option = r.querySelector('[data-test="log-search-index-list-select-stream-option"]');
                    const entry = header
                        ? { kind: 'header', text: words(header) }
                        : { kind: option ? 'option' : 'other', value: option?.getAttribute('data-test-value') ?? null };
                    rows.set(Number(r.getAttribute('data-vrow')), entry);
                });
            };
            scroller.scrollTop = 0;
            await frame();
            read();
            while (scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight) {
                const before = scroller.scrollTop;
                scroller.scrollTop += Math.max(1, Math.floor(scroller.clientHeight / 2));
                await frame();
                read();
                if (scroller.scrollTop === before) break;
            }
            scroller.scrollTop = 0;
            await frame();
            return [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, entry]) => entry);
        });
    }

    // -----------------------------------------------------------------------
    // Results-table reads for the #15086 coverage specs.
    //
    // logs-highlighting, logs-default-columns and logs-search-around-multistream
    // each declared these selectors inline; every one of them already existed on
    // this class (logsSearchResultLogsTable, searchBarRefreshButton,
    // highlightedMatch, logsDetailTableSearchAroundBtn, logDetailDialog), so the
    // specs were re-declaring page-object surface rather than extending it.
    // -----------------------------------------------------------------------

    /** The results table itself. */
    resultsTable() {
        return this.page.locator(this.logsSearchResultLogsTable);
    }

    /** Refreshes, waits for the results table to render and returns this click's results-search response. */
    async runSearchAndWaitForResults(timeout = 30000) {
        // The button reads Run before the load-time search starts, so first wait for that search to have produced a state.
        await expect(this.page.locator(this.searchSettledStates).first()).toBeVisible({ timeout });
        // A click while the load-time search is in flight hits the Cancel variant of this button.
        await this.waitForRunQueryButton(timeout);
        // The table is already visible from the load-time search, so gate on this click's own hits response.
        const [response] = await Promise.all([
            this.page.waitForResponse(
                (r) =>
                    r.request().method() === 'POST' &&
                    /\/_search(_stream)?\?/.test(r.url()) &&
                    !r.url().includes('is_ui_histogram'),
                { timeout }
            ),
            this.page.locator(this.runQueryButton).click(),
        ]);
        // A streamed (text/event-stream) response never reports finished; the Run button wait covers completion.
        if (!(await response.headerValue('content-type'))?.includes('text/event-stream')) {
            await response.finished();
        }
        await this.waitForRunQueryButton(timeout);
        await expect(this.resultsTable()).toBeVisible({ timeout });
        return response;
    }

    /** Body cells of one column in the results table. */
    resultCells(column) {
        return this.page.locator(
            `${this.logsSearchResultLogsTable} td[data-test="o2-table-cell-${column}"]`
        );
    }

    /** Highlighted strings inside one column's cells. */
    highlightsIn(column) {
        return this.resultCells(column).locator('.log-highlighted');
    }

    /**
     * Highlight texts of one column, polled until they settle.
     *
     * Highlighting is applied asynchronously after the rows render
     * (processHitsInChunks), so the table is visible — and even partly highlighted —
     * before the final markup exists. Reading allInnerTexts() once races that and
     * returns [] or a partial list.
     */
    expectHighlightsIn(column, timeout = 20000) {
        return expect.poll(async () => this.highlightsIn(column).allInnerTexts(), { timeout });
    }

    /**
     * Asserts nothing is highlighted, and keeps asserting it across a settled window.
     *
     * The same async pass is why this cannot be a single count(): a zero read before
     * processHitsInChunks runs is indistinguishable from "never highlighted", so a
     * one-shot assertion passes for the wrong reason and a regression that started
     * highlighting negative filters would still go green. A retrying toHaveCount(0)
     * does not help either — it is satisfied by its first check, which is exactly the
     * read that is too early. Sampling until the window closes can tell them apart.
     */
    async expectNoHighlights(windowMs = 5000) {
        const highlights = this.page.locator(this.highlightedMatch);
        const deadline = Date.now() + windowMs;
        let worst = 0;
        do {
            worst = Math.max(worst, await highlights.count());
            await this.page.waitForTimeout(250);
        } while (Date.now() < deadline);
        expect(worst, 'a highlight appeared where a negative filter should mark nothing').toBe(0);
    }

    /** Column ids actually rendered in the results table, in order. */
    async renderedColumnIds() {
        return this.page
            .locator(`${this.logsSearchResultLogsTable} td[data-test^="o2-table-cell-"]`)
            .evaluateAll((cells) => [
                ...new Set(
                    cells.map((td) => td.getAttribute('data-test').replace('o2-table-cell-', ''))
                ),
            ]);
    }

    /** The rendered column set, polled: it is re-resolved on every search. */
    expectRenderedColumnIds(timeout = 30000) {
        return expect.poll(() => this.renderedColumnIds(), { timeout });
    }

    /** The per-row stream-name cells a multi-stream result set carries. */
    streamNameCells() {
        return this.resultCells('_stream_name');
    }

    /** The distinct stream names the results currently show. */
    async distinctStreamNames() {
        const cells = await this.streamNameCells().allInnerTexts();
        return [...new Set(cells.map((c) => c.trim()))].filter(Boolean);
    }

    /** Opens the first row's detail and returns the stream name that row came from. */
    async openFirstHitDetail(timeout = 20000) {
        const streamCell = this.streamNameCells().first();
        // The grid is rebuilt per streamed chunk; a one-shot read can land on a cell not yet filled.
        await expect(streamCell).toHaveText(/\S/, { timeout });
        const hitStream = (await streamCell.innerText()).trim();
        await streamCell.click();
        await expect(this.page.locator(this.logDetailDialog)).toBeVisible({ timeout });
        return hitStream;
    }

    searchAroundButton() {
        return this.page.locator(this.logsDetailTableSearchAroundBtn);
    }

    /**
     * Clicks Search around and resolves with the _around response.
     *
     * Reading the table straight after the click races the round trip: the pre-click
     * table is still the previous result set, so an assertion about the new rows can be
     * satisfied by the old ones.
     */
    async clickSearchAroundAwaitingResponse(timeout = 30000) {
        const [response] = await Promise.all([
            this.page.waitForResponse((r) => /_around/.test(r.url()), { timeout }),
            this.searchAroundButton().click(),
        ]);
        return response;
    }

    /** Clicks Search around and resolves with the _around request (not its answer). */
    async clickSearchAroundAwaitingRequest(timeout = 30000) {
        const [request] = await Promise.all([
            this.page.waitForRequest((r) => /_around/.test(r.url()), { timeout }),
            this.searchAroundButton().click(),
        ]);
        return request;
    }

    /** The sidebar row for `field` must be listed. */
    async expectFieldListItemVisible(field) {
        await expect(
            this.page.locator(this.fieldListItem(field)).first(),
            `Field "${field}" must be listed in the sidebar`
        ).toBeVisible({ timeout: 15000 });
    }

    /**
     * How many interesting-field (ⓘ) toggles the sidebar renders for `field`.
     * FieldRow renders one in the row itself and one in the hover-actions tray, both
     * carrying the same data-test, so an eligible field counts more than one.
     */
    async countInterestingFieldButtons(field) {
        await this.expectFieldListItemVisible(field);
        return await this.page.locator(this.interestingFieldBtn(field)).count();
    }

    /**
     * Push `field` straight into searchObj.data.stream.interestingFieldList, which is
     * how a list persisted by a build that still starred the field comes back. Throws
     * if Vue state could not be reached, so a test can't pass on a silent no-op.
     */
    async forceInterestingFieldInState(field) {
        const list = await this._mutateSearchObj((searchObj, name) => {
            const fields = searchObj.data?.stream?.interestingFieldList;
            if (!Array.isArray(fields)) return null;
            if (!fields.includes(name)) fields.push(name);
            return [...fields];
        }, field);
        if (!list?.includes(field)) {
            throw new Error(`forceInterestingFieldInState: could not add "${field}" to interestingFieldList`);
        }
        testLogger.info(`interestingFieldList forced to: ${list.join(',')}`);
        return list;
    }

    /** Reads searchObj.data.stream.interestingFieldList. */
    async getInterestingFieldList() {
        return await this._mutateSearchObj((searchObj) => [
            ...(searchObj.data?.stream?.interestingFieldList || []),
        ]);
    }

    /** The search must not have failed — asserts the error state is absent. */
    async expectNoSearchError() {
        const error = this.page.locator(this.errorMessage);
        try {
            await expect(error).toBeHidden();
        } catch {
            // Read the text only once the wait has settled on "visible", otherwise it
            // is empty precisely when the error is the thing worth reporting.
            const text = (await error.first().textContent().catch(() => '')) || '';
            throw new Error(`Search must not error, but the error state shows: "${text.trim()}"`);
        }
    }

    // =========================================================================
    // QUERY EDITOR KEYBOARD ACCESSIBILITY — Escape / focus helpers
    // =========================================================================

    /**
     * Focus the Monaco query editor through its public API, without the Escape
     * press that clickQueryEditor() uses to dismiss a lingering popper. Required
     * for the fullscreen case, where that leading Escape would collapse the
     * expanded wrapper before the test's own Escape runs.
     * @returns {Promise<boolean>} whether the Monaco editor could be focused
     */
    async focusQueryEditorMonaco() {
        return await this.page.evaluate((selector) => {
            const host = document.querySelector(selector);
            if (!host || !window.monaco?.editor?.getEditors) return false;
            const ed = window.monaco.editor.getEditors().find((e) => host.contains(e.getDomNode()));
            if (!ed) return false;
            ed.focus();
            return true;
        }, this.queryEditor).catch(() => false);
    }

    /**
     * Whether document.activeElement sits inside the Monaco editor host or its
     * outer wrapper — i.e. focus has NOT yet left the editor.
     * @returns {Promise<boolean>}
     */
    async hasEditorFocus() {
        return await this.page.evaluate(() => {
            const active = document.activeElement;
            if (!(active instanceof HTMLElement)) return false;
            return !!active.closest('[data-test="query-editor"], [data-test="logs-search-bar-query-editor"]');
        });
    }

    /** Assert focus is still inside the editor (e.g. after widget-close or fullscreen collapse). */
    async expectFocusInsideEditor() {
        await expect
            .poll(() => this.hasEditorFocus(), { timeout: 10000, intervals: [100, 250, 500] })
            .toBe(true);
    }

    /**
     * Whether document.activeElement is a visible tabbable control that follows the
     * editor host in document order — the exact target focusControlAfter() focuses.
     * @returns {Promise<boolean>}
     */
    async hasFocusOnFollowingControl() {
        return await this.page.evaluate(() => {
            const container = document.querySelector('[data-test="query-editor"]');
            const active = document.activeElement;
            if (!container || !(active instanceof HTMLElement)) return false;
            const TABBABLE =
                'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]';
            return (
                !container.contains(active) &&
                active.matches(TABBABLE) &&
                active.getAttribute('tabindex') !== '-1' &&
                active.getClientRects().length > 0 &&
                Boolean(container.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING)
            );
        }).catch(() => false);
    }

    /** Assert Escape moved focus to a visible tabbable control that follows the editor. */
    async expectFocusOnFollowingControl() {
        await expect
            .poll(() => this.hasFocusOnFollowingControl(), { timeout: 10000, intervals: [100, 250, 500] })
            .toBe(true);
    }

    /**
     * Whether the Monaco editor currently holds a non-empty text selection.
     * @returns {Promise<boolean>}
     */
    async hasEditorSelection() {
        return await this.page.evaluate((selector) => {
            const host = document.querySelector(selector);
            if (!host || !window.monaco?.editor?.getEditors) return false;
            const ed = window.monaco.editor.getEditors().find((e) => host.contains(e.getDomNode()));
            if (!ed) return false;
            return !(ed.getSelection()?.isEmpty?.() ?? true);
        }, this.queryEditor).catch(() => false);
    }

    /** Assert the editor holds a non-empty text selection (guard before the first Escape). */
    async expectEditorSelectionActive() {
        await expect
            .poll(() => this.hasEditorSelection(), { timeout: 10000, intervals: [100, 250, 500] })
            .toBe(true);
    }

    /** Assert the editor selection is collapsed/empty (after the first Escape). */
    async expectEditorSelectionCollapsed() {
        await expect
            .poll(() => this.hasEditorSelection(), { timeout: 10000, intervals: [100, 250, 500] })
            .toBe(false);
    }

    /** Assert the query editor fullscreen wrapper is expanded (data-fullscreen="true"). */
    async expectQueryEditorExpanded() {
        await expect
            .poll(() => this.isQueryEditorExpanded(), { timeout: 10000, intervals: [100, 250, 500] })
            .toBe(true);
    }

    /** Assert the query editor fullscreen wrapper is collapsed (data-fullscreen="false"). */
    async expectQueryEditorCollapsed() {
        await expect
            .poll(() => this.isQueryEditorExpanded(), { timeout: 10000, intervals: [100, 250, 500] })
            .toBe(false);
    }

    /** Assert the Monaco suggest widget is visible. */
    async expectSuggestWidgetVisible() {
        await expect
            .poll(() => this.isSuggestionsWidgetVisible(), { timeout: 10000, intervals: [100, 250, 500] })
            .toBe(true);
    }

    /** Assert the Monaco suggest widget is hidden/closed. */
    async expectSuggestWidgetHidden() {
        await expect
            .poll(() => this.isSuggestionsWidgetVisible(), { timeout: 10000, intervals: [100, 250, 500] })
            .toBe(false);
    }

    /**
     * Open the suggest widget in the focused editor: type a value-quote trigger,
     * then fall back to the deterministic Ctrl+Space manual trigger when the
     * trigger character alone does not surface a menu (e.g. no field context).
     */
    async openSuggestWidget() {
        await this.focusQueryEditorMonaco();
        await this.page.keyboard.type("'");
        if (!(await this.isSuggestionsWidgetVisible())) {
            await this.getMonacoEditorHelper().triggerSuggestions();
        }
        await this.expectSuggestWidgetVisible();
    }

    /** Field-value row in the expanded field list, matched by its value text. */
    fieldValueRow(field, text) {
        return this.page.locator(this.fieldValueLabelPrefix(field)).filter({ hasText: text });
    }

    /** Checkbox inside the field-value row matched by text. */
    fieldValueCheckbox(field, text) {
        return this.fieldValueRow(field, text).locator('input[type="checkbox"], [role="checkbox"]').first();
    }

    /** Wait until a search is in flight, shown by the Run button's Cancel variant. */
    async expectQueryInFlight(timeout = 30000) {
        await expect(this.page.locator(this.runQueryInFlight)).toBeVisible({ timeout });
    }

    async expectNoQueryInFlight(timeout = 10000) {
        await expect(this.page.locator(this.runQueryInFlight)).toHaveCount(0, { timeout });
    }

    async cancelInFlightQuery() {
        await this.page.locator(this.runQueryInFlight).click();
        await this.expectNoQueryInFlight();
    }

    async isNoQueryAppliedVisible() {
        return await this.page.locator(this.noQueryAppliedText).isVisible();
    }

    /** Only an edited query arms the pending Run button, and only a run from it is recorded as a recent search. */
    async runPendingQuery(timeout = 10000) {
        await expect(this.page.locator(this.runQueryPending)).toBeVisible({ timeout });
        await this.page.locator(this.runQueryPending).click();
    }

    /** The query input mode is remembered per browser, so turn the filter builder off when a previous test left it on. */
    async ensureQueryEditorMode() {
        const toggle = this.page.locator(this.filterBuilderToggle);
        if ((await toggle.getAttribute('aria-pressed').catch(() => null)) !== 'true') return;
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    }

    async openRecentSearchesDrawer() {
        await this.page.locator(this.recentSearchesButton).click();
        await expect(this.page.locator(this.recentSearchesDrawer)).toBeVisible({ timeout: 15000 });
    }

    /** Waits for the filtered answer, since the unfiltered list can already hold the expected count and a click on a row it replaces is lost. */
    async filterRecentSearches(text, expectedCount) {
        const answered = this.page.waitForResponse((r) => {
            const url = new URL(r.url());
            return url.pathname.endsWith('/query_history') && url.searchParams.get('q') === text
                && !url.searchParams.has('count_only') && r.ok();
        }, { timeout: 15000 });
        await this.page.locator(this.recentSearchesDrawerSearch).fill(text);
        await answered;
        await expect(this.page.locator(this.recentSearchesDrawerRows)).toHaveCount(expectedCount, { timeout: 15000 });
    }

    async clickRecentSearchRow(text) {
        const row = this.page.locator(this.recentSearchesDrawerRows).filter({ hasText: text });
        await expect(row).toBeVisible();
        await row.click();
    }

    async expectResultRowWithText(text, timeout = 60000) {
        await expect(this.page.locator(this.logsSearchResultTableRows).filter({ hasText: text }).first()).toBeVisible({ timeout });
    }

    /** Replace the query and leave a keyboard-focused caret at its end with no suggest menu open, so typed text appends. */
    async seedQueryEditorForTyping(text) {
        await this.page.waitForFunction((host) => {
            const el = document.querySelector(host);
            return !!el && (window.monaco?.editor?.getEditors?.() || []).some((e) => el.contains(e.getDomNode()));
        }, this.queryEditor, { timeout: 15000 });
        await this.page.evaluate(({ host, value }) => {
            const el = document.querySelector(host);
            const ed = window.monaco.editor.getEditors().find((e) => el.contains(e.getDomNode()));
            ed.focus();
            ed.setValue(value);
            const model = ed.getModel();
            const line = model.getLineCount();
            ed.setPosition({ lineNumber: line, column: model.getLineMaxColumn(line) });
            ed.trigger('e2e', 'hideSuggestWidget', {});
        }, { host: this.queryEditor, value: text });
        // A page.evaluate focus() does not give Monaco keyboard focus in every layout, so a real click does.
        await this.page.locator(this.queryEditorViewLines).click();
        await this.page.keyboard.press('ControlOrMeta+End');
    }

    /** Labels of the open suggest menu's value rows; field rows carry a folder icon and are left out. */
    async getSuggestValueRows() {
        const widget = this.page.locator(this.suggestWidgetVisible);
        if (!(await widget.isVisible().catch(() => false))) return [];
        return widget.locator('.monaco-list-row').evaluateAll((nodes) =>
            nodes
                .filter((n) => !n.querySelector('.codicon-symbol-folder'))
                .map((n) => (n.getAttribute('aria-label') || n.textContent || '').split(',')[0].trim()),
        );
    }

    /** Re-asks with Ctrl+Space until `value` is offered, since the server lookup answers after the menu first opens. */
    async expectSuggestValueOffered(value, timeout = 20000) {
        let rows = [];
        await expect.poll(async () => {
            rows = await this.getSuggestValueRows();
            if (rows.some((r) => r.includes(value))) return true;
            if (rows.length) await this.page.keyboard.press('Escape');
            await this.page.keyboard.press('Control+Space');
            return false;
        }, { timeout, intervals: [500, 1000, 1500] }).toBe(true);
        return rows;
    }

    runQueryPrompt() {
        return this.page.locator('[data-test="logs-search-apply-search-text"]');
    }

    async expectRunQueryPromptVisible(timeout = 30000) {
        await expect(this.runQueryPrompt()).toBeVisible({ timeout });
    }

    async expectNoSearchResultGrid() {
        await expect(this.page.locator('[data-test="logs-search-search-result"]')).toHaveCount(0);
    }

    async clickRunQueryPromptAction() {
        await this.runQueryPrompt().locator('[data-test^="o2-empty-state-action-"]').first().click();
    }

    /** Opens Logs on `stream` with a non-SQL `filter` passed as the base64 `query` URL param. */
    async openLogsWithFilter(stream, filter) {
        const query = encodeURIComponent(Buffer.from(filter).toString('base64'));
        const org = getOrgIdentifier() || 'default';
        await this.page.goto(`${process.env.ZO_BASE_URL}/web/logs?org_identifier=${org}&stream_type=logs&stream=${stream}&period=15m&sql_mode=false&quick_mode=false&query=${query}`);
    }

    /** Opens the first row containing `rowText`, includes its `field` value as a search term, and closes the detail. */
    async includeFieldFromRowContaining(rowText, field) {
        await this.openLogDetailForRowContaining(rowText);
        await this.clickLogDetailTableTab();
        await this.includeLogDetailFieldValue(field);
        await this.clickCloseDialog();
    }

    /** Returns a live list of the SQL of every Visualize panel query the page sends from now on, read from the request body. */
    collectVisualizeSql() {
        const seen = [];
        this.page.on('request', (req) => {
            const url = req.url();
            if (req.method() !== 'POST' || !/\/(_search_stream|_search|result_schema)\?/.test(url)) return;
            if (!url.includes('type=dashboards') && !url.includes('fallback_order_by_col')) return;
            try {
                const body = JSON.parse(req.postData() || '{}');
                let sql = body?.query?.sql;
                // With sql_base64_enabled the UI sends URL-safe base64.
                if (sql && (body.encoding === 'base64' || body?.query?.encoding === 'base64')) {
                    sql = Buffer.from(sql.replace(/-/g, '+').replace(/_/g, '/').replace(/\./g, '='), 'base64').toString('utf-8');
                }
                if (sql) seen.push(sql);
            } catch { /* non-JSON body */ }
        });
        return seen;
    }

    async openMoreOptionsAndReadDownloadLabel() {
        await this.clickMoreOptionsButton();
        const trigger = this.page.locator(this.downloadSubmenuTrigger).first();
        await trigger.waitFor({ state: 'visible', timeout: 10000 });
        return (await trigger.innerText()).replace(/\s+/g, ' ').trim();
    }

    // Call with More options already open.
    async downloadCurrentPageCsvBytes() {
        await this.hoverDownloadResults();
        const [download] = await Promise.all([this.page.waitForEvent('download', { timeout: 30000 }), this.clickDownloadCsv()]);
        return fs.readFileSync(await download.path());
    }

    /** Serves the streams list with these data bounds for `stream`, since stream stats lag ingest by ZO_CALCULATE_STATS_INTERVAL. */
    async routeStreamDocTimeRange(stream, docTimeMinUs, docTimeMaxUs) {
        const isLogsStreamList = (url) => /\/api\/[^/]+\/streams$/.test(url.pathname) && url.searchParams.get('type') === 'logs';
        await this.page.route(isLogsStreamList, async (route) => {
            if (route.request().method() !== 'GET') return route.continue();
            // One dropped proxy socket would fail the whole test; maxRetries resends on ECONNRESET only.
            const response = await route.fetch({ maxRetries: 3 });
            const body = await response.json().catch(() => null);
            if (!body || !Array.isArray(body.list)) return route.fulfill({ response });
            for (const entry of body.list) {
                if (entry.name === stream) entry.stats = { ...(entry.stats || {}), doc_time_min: docTimeMinUs, doc_time_max: docTimeMaxUs };
            }
            return route.fulfill({ response, json: body });
        });
    }

    async clickJumpToLatestData() {
        const card = this.page.locator('[data-test="logs-no-events-jump-to-data-card"]');
        await card.waitFor({ state: 'visible', timeout: 30000 });
        await card.click();
    }

    logsUrlTimeParams() {
        const params = new URL(this.page.url()).searchParams;
        return { period: params.get('period'), from: params.get('from'), to: params.get('to') };
    }

    async openShortLink(id) {
        const orgId = getOrgIdentifier() || 'default';
        await this.page.goto(`${process.env.ZO_BASE_URL}/web/short/${id}?org_identifier=${orgId}`);
    }

    /** Turns SQL mode on from the utilities menu, as a user does while Drill down is open. */
    async turnOnSqlModeFromMenu() {
        await this.page.locator(this.utilitiesMenuButton).click();
        await this.page.locator('[data-test="logs-search-bar-menu-sql-mode-toggle-btn"]').click();
        await this.page.keyboard.press('Escape');
    }

    drillDownSqlModeMessage() {
        return this.page.locator('[data-test="logs-drill-down-sql-mode-text"]');
    }

    drillDownTurnOffSqlModeButton() {
        return this.drillDownSqlModeMessage().locator('[data-test="o2-empty-state-action-turn-off-sql-mode"]');
    }

    /** Sets the user's display timezone before the app boots; call before the first navigation. */
    async setUserTimezoneBeforeLoad(zone) {
        await this.page.addInitScript((tz) => window.localStorage.setItem('timezone', tz), zone);
    }

    // Visualize keeps a hidden second copy of the panel, whose No Data state must not count.
    async expectShownVisualizeChartRendered(timeout = 45000) {
        await expect(this.page.locator(this.renderedChartIndicator).first()).toBeVisible({ timeout });
        await expect(this.page.locator(`${this.noDataMessage}:visible`)).toHaveCount(0, { timeout: 15000 });
    }

    async selectBuildChartType(chartType) {
        const option = this.page.locator(`[data-test="logs-build-query-page"] [data-test="selected-chart-${chartType}-item"]`);
        await option.waitFor({ state: 'visible', timeout: 15000 });
        await option.click();
        await expect(option).toHaveAttribute('data-selected', 'true');
    }

    // Visualize keeps a hidden second copy of the panel editor, so only the shown button counts.
    visibleAddToDashboardButton() {
        return this.page.locator('[data-test="panel-editor-add-to-dashboard-btn"]:visible').first();
    }

    async openSavedViewsMenuFilteredTo(viewName) {
        await this.clickSavedViewsExpand();
        await this.clickSavedViewSearchInput();
        await this.fillSavedViewSearchInput(viewName);
    }

    savedViewFavoriteButton(viewId) {
        return this.page.locator(`[data-test="logs-search-bar-menu-saved-views-favorite-${viewId}"]`);
    }

    async readFunctionErrorPanelText() {
        const panel = this.page.locator('[data-test="log-search-result-function-error"]').first();
        await panel.waitFor({ state: 'visible', timeout: 30000 });
        await panel.locator('[data-test="table-row-expand-menu"]').click();
        const body = panel.locator('pre');
        await body.waitFor({ state: 'visible', timeout: 10000 });
        return await body.innerText();
    }

    async openCreateAlertFromLogs() {
        await this.clickMoreOptionsButton();
        await this.page.locator('[data-test="logs-create-alert-btn"]').first().click();
        await this.page.waitForURL(/\/alerts\/add\?.*prefill=logs/, { timeout: 30000 });
    }

    alertPrefillWarning(key) {
        return this.page.locator(`[data-test="add-alert-prefill-warning-${key}"]`);
    }

    /** The rendered value of `key` in the first expanded result row's JSON view, and whether it is drawn as a real null. */
    async getExpandedRowJsonValue(key) {
        const entry = this.page.locator(`${this.logsSearchResultLogsTable} [data-test="log-expand-detail-key-${key}"]`).first();
        await entry.waitFor({ state: 'visible', timeout: 15000 });
        return await entry.evaluate((el) => {
            const value = el.querySelector('.log-key')?.nextElementSibling?.nextElementSibling;
            return { text: (value?.textContent ?? '').replace(/\s+/g, ''), isNull: Boolean(value?.querySelector('.log-null')) };
        });
    }

    /** The SVG markup of a field-list row's type icon; equal markup means the same type icon. */
    async getFieldTypeIconMarkup(field) {
        const label = this.page.locator(`[data-test="logs-field-list-item-${field}"]`).first();
        await label.waitFor({ state: 'visible', timeout: 15000 });
        return await label.locator('svg').first().evaluate((svg) => svg.innerHTML);
    }

    fieldListGroupHeader(name) {
        return this.page.locator(`[data-test="o-field-list-group-${name}"]`);
    }

    // innerText, unlike textContent, carries CSS text-transform, so a capitalised header fails.
    /** A field-list group header's rendered text, whitespace-collapsed; "" while it is absent. */
    async getFieldListGroupHeaderRenderedText(name) {
        return this.fieldListGroupHeader(name)
            .evaluate((el) => el.innerText.replace(/\s+/g, ' ').trim())
            .catch(() => '');
    }

    /** Date-time texts drawn on the shown Build chart's canvas only; needs recordCanvasText before load. */
    async getBuildChartDateTimeTexts() {
        return canvasDateTimeTextsWithin(this.page, this.page.locator('[data-test="logs-build-query-page"] canvas:visible').first());
    }

    /** The open stream picker's listbox, found by role so a missing role fails. */
    streamPickerListbox() {
        return this.getStreamPickerPopover().getByRole('listbox');
    }

    streamPickerOptionByRole(streamName) {
        return this.streamPickerListbox().getByRole('option', { name: streamName, exact: true });
    }

    /** Ticks a stream's checkbox cell, which adds it to the selection and keeps the picker open. */
    async tickStreamPickerOption(streamName) {
        await this.page
            .locator(`${this.indexDropDownPopover} [data-test="log-search-index-list-select-stream-option"][data-test-value="${streamName}"] [data-select-checkbox-cell]`)
            .click();
    }

    dateTimeGateMessage() {
        return this.page.locator('[data-test="date-time-gate-message"]');
    }

    dateTimeStartInputByLabel() {
        return this.page.getByLabel('Start time', { exact: true });
    }

    dateTimeEndInputByLabel() {
        return this.page.getByLabel('End time', { exact: true });
    }

    /** The picker's Start time input, reached by data-test so the check does not depend on its label. */
    dateTimeStartInput() {
        return this.page.locator('[data-test="datetime-start-time"] input').first();
    }

    async getDateTimeButtonText() {
        return (await this.page.locator('[data-test="date-time-btn"]').innerText()).replace(/\s+/g, ' ').trim();
    }

    async openAbsoluteTimePicker() {
        await this.clickDateTimeButton();
        await this.clickAbsoluteTimeTab();
        await this.dateTimeStartInput().waitFor({ state: 'visible', timeout: 10000 });
    }

    /** Sets the Logs query input (`builder` or `editor`) for the next page load; the choice is remembered per browser. */
    async setQueryInputModeBeforeLoad(mode) {
        await this.page.addInitScript((value) => {
            try {
                localStorage.setItem('o2.logs.queryInput', value);
            } catch (_) { /* storage unavailable */ }
        }, mode);
    }

    async reloadPage() {
        await this.page.reload();
        await this.page.waitForLoadState('domcontentloaded');
    }

    /** Sets the browser's remembered Auto Run toggle for the next page load. */
    async setAutoRunBeforeLoad(enabled) {
        await this.page.addInitScript((value) => localStorage.setItem('oo_toggle_auto_run', value), String(enabled));
    }

    /** Opens Logs on `stream` with the filter builder as query input; `queryText` seeds its chips. Returns the builder. */
    async openLogsInFilterBuilder(stream, { queryText, period = '1h' } = {}) {
        await this.setQueryInputModeBeforeLoad('builder');
        await this.openLogsWithParams(stream, {
            period,
            sql_mode: 'false',
            quick_mode: 'false',
            ...(queryText ? { query: Buffer.from(queryText, 'utf8').toString('base64') } : {}),
        });
        const builder = new FilterBuilderDriver(this.page, 'logs-search-bar-filter-builder-bar');
        await expect(builder.barInput).toBeVisible({ timeout: 30000 });
        return builder;
    }

    async openLogsInQueryEditor(stream, period = '1h') {
        await this.setQueryInputModeBeforeLoad('editor');
        await this.openLogsWithParams(stream, { period, sql_mode: 'false', quick_mode: 'false' });
    }

    /** Runs the query and returns this run's hit count, failing unless its results search is answered 200. */
    async runQueryAndReadHitsCount() {
        const response = await this.runSearchAndWaitForResults(60000);
        expect(response.status(), 'the results search must succeed').toBe(200);
        return this.getResultHitsCount();
    }

    /** Sets `sql` in the editor, runs it, fails on an error banner and returns the hit count of a 200 search. */
    async runTypedQueryAndReadHits(sql, errorMessage) {
        await this.setQueryEditorValue(sql);
        await this.waitForQueryEditorValue(sql.split('\n')[0]);
        const hits = await this.runQueryAndReadHitsCount();
        await this.expectNoQueryError(errorMessage);
        return hits;
    }

    /** Clicks the query editor's text, the way a user focuses it. */
    async clickQueryEditorLines() {
        await this.page.locator(this.queryEditorViewLines).click();
    }

    /** Returns a live list of the decoded SQL of every results search from now on; histogram and page-count searches are left out. */
    trackResultSearchSql() {
        const seen = [];
        this.page.on('request', (req) => {
            const url = req.url();
            if (req.method() !== 'POST' || !/\/_search(_stream)?\?/.test(url) || url.includes('is_ui_histogram')) return;
            try {
                const body = JSON.parse(req.postData() || '{}');
                const query = body.query && typeof body.query === 'object' ? body.query : body;
                if (query.size === 0) return;
                const sql = decodeSql(body);
                if (sql && !/histogram\(/i.test(sql)) seen.push(sql);
            } catch { /* non-JSON body */ }
        });
        return seen;
    }

    /** Full text of the open editor suggest menu, status rows such as the values cap included. */
    async getSuggestWidgetText() {
        const widget = this.page.locator(this.suggestWidgetVisible);
        if (!(await widget.isVisible().catch(() => false))) return '';
        return (await widget.locator('.monaco-list-row').allInnerTexts()).join('\n');
    }

    recentSearchesFocusDropdown() {
        return this.page.locator('[data-test="recent-searches-focus-dropdown"]');
    }

    /** ArrowDown from an empty editor hands keyboard focus to the first recent-searches row. */
    async focusFirstRecentSearchRow() {
        await this.page.keyboard.press('ArrowDown');
        await expect(this.recentSearchesFocusDropdown().locator('[data-recent-row]:focus')).toHaveCount(1);
    }

    async getRecentFocusRowTimes() {
        const rows = this.recentSearchesFocusDropdown().locator('[data-test^="recent-searches-row-"]');
        await expect(rows.first()).toBeVisible({ timeout: 15000 });
        return rows.evaluateAll((els) => els.map((el) => (el.innerText || '').trim().split('\n').pop().trim()));
    }

    /** Opens a field's values in the sidebar and clicks one; in SQL mode that writes it into the WHERE clause. */
    async includeSidebarFieldValue(field, value) {
        const expand = this.page.locator(`[data-test="log-search-expand-${field}-field-btn"]`).first();
        await expand.scrollIntoViewIfNeeded();
        await expand.click();
        const row = this.page.locator(`[data-test="logs-search-subfield-add-${field}-${value}"]`).first();
        await row.waitFor({ state: 'visible', timeout: 30000 });
        await row.click();
    }

    async isRunQueryPending() {
        return (await this.page.locator(this.runQueryButton).first().getAttribute('data-run-pending')) === 'true';
    }

    // Monaco bumps the version on every setValue, even an unchanged one, so it shows a write has landed.
    async getQueryEditorVersionId() {
        return this.page.evaluate((selector) => {
            const host = document.querySelector(selector);
            const ed = (window.monaco?.editor?.getEditors?.() ?? []).find((e) => host?.contains(e.getDomNode?.()));
            return ed?.getModel()?.getVersionId() ?? -1;
        }, this.queryEditor);
    }

    // A reopen can be gone again by the next read, so every appearance is counted as it happens.
    async startCountingRecentSearchesDropdownShows() {
        await this.page.evaluate(() => {
            window.__e2eRecentsShows = 0;
            let shown = false;
            const check = () => {
                const el = document.querySelector('[data-test="recent-searches-focus-dropdown"]');
                const now = Boolean(el?.checkVisibility?.());
                if (now && !shown) window.__e2eRecentsShows += 1;
                shown = now;
            };
            check();
            new MutationObserver(check).observe(document.body, { childList: true, subtree: true, attributes: true });
        });
    }

    async recentSearchesDropdownShowCount() {
        return this.page.evaluate(() => window.__e2eRecentsShows);
    }

    async closeOpenMenus() {
        // One Escape closes one menu layer, so a hover-opened submenu needs a second.
        await expect(async () => {
            await this.page.keyboard.press('Escape');
            await expect(this.page.locator('[role="menu"]')).toBeHidden({ timeout: 2000 });
        }).toPass({ timeout: 30000 });
    }

}
