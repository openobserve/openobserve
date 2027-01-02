//dashboard panel configs page object
//methods: All configs related to dashboard panels

import { expect } from "@playwright/test";
import { SELECTORS, visibleOnly } from "./dashboard-selectors.js";

// Footer copy "{start}-{end} of {total}".
const ROW_COUNT_RANGE = /^\s*(\d+)-(\d+) of (\d+)\s*$/;

const PIE_LEGEND_VALUES = ["value", "percent"];
export const SERIES_LEGEND_VALUES = ["min", "max", "mean", "last"];

export default class DashboardPanelConfigs {
  constructor(page) {
    this.page = page;
    this.configBtn = page.locator('[data-test="panel-sidebar-header-collapsed"]');
    this.toggleAllSectionsBtn = page.locator(
      '[data-test="dashboard-config-toggle-all-sections-btn"]'
    );
    // Same button, narrowed to the all-sections-expanded state — used as a
    // deterministic wait target after clicking expand-all.
    this.toggleAllSectionsBtnExpanded = page.locator(
      '[data-test="dashboard-config-toggle-all-sections-btn"][data-test-all-expanded="true"]'
    );
    this.legend = page.locator(
      '[data-test="dashboard-config-legend-position"]'
    );

    this.unit = page.locator('[data-test="dashboard-config-unit"]');
    this.decimals = page.locator('[data-test="dashboard-config-decimals"]');
    this.description = page.locator(
      '[data-test="dashboard-config-description"]'
    );
    this.descriptionField = page.locator(
      '[data-test="dashboard-config-description-field"]'
    );
    this.axisWidth = page.locator('[data-test="dashboard-config-axis-width"]');
    this.showSymbols = page.locator(
      '[data-test="dashboard-config-show_symbol"]'
    );
    this.lineInterpolation = page.locator(
      '[data-test="dashboard-config-line_interpolation"]'
    );
    this.lineThickness = page.locator(
      '[data-test="dashboard-config-line_thickness"]'
    );
    this.axisBorder = page.locator(
      '[data-test="dashboard-config-axis-border"]'
    );
    this.yAxisMin = page.locator('[data-test="dashboard-config-y_axis_min"]');
    this.yAxisMax = page.locator('[data-test="dashboard-config-y_axis_max"]');
    this.yAxisMinField = this.yAxisMin.locator('[data-test$="-field"]');
    this.yAxisMaxField = this.yAxisMax.locator('[data-test$="-field"]');
    this.valuePosition = page.locator(
      '[data-test="dashboard-config-label-position"]'
    );
    this.valueRotate = page.locator(
      '[data-test="dashboard-config-label-rotate"]'
    );
    this.noValueReplacement = page.locator(
      '[data-test="dashboard-config-no-value-replacement-field"]'
    );
    this.trellisLayout = page.locator('[data-test="dashboard-trellis-chart"]');
    this.queryLimit = page.locator('[data-test="dashboard-config-limit"]');

    //GeoMap locators
    this.baseMap = page.locator('[data-test="dashboard-config-basemap"]');
    this.latitude = page.locator('[data-test="dashboard-config-latitude"]');
    this.longitude = page.locator('[data-test="dashboard-config-longitude"]');
    this.zoom = page.locator('[data-test="dashboard-config-zoom"]');
    this.symbolSize = page.locator('[data-test="dashboard-config-symbol"]');
    this.minimumSize = page.locator(
      '[data-test="dashboard-config-map-symbol-min"]'
    );
    this.maximumSize = page.locator(
      '[data-test="dashboard-config-map-symbol-max"]'
    );
    this.layerType = page.locator('[data-test="dashboard-config-layer-type"]');
    this.weight = page.locator('[data-test="dashboard-config-weight"]');

    //Table chart locators
    this.wrapcell = page.locator(
      '[data-test="dashboard-config-wrap-table-cells"]'
    );
    // The underlying toggle button (carries aria-checked), distinct from the
    // wrapcell label/container above used by selectWrapCell().
    this.wrapCellBtn = page.locator(
      '[data-test="dashboard-config-wrap-table-cells-btn"]'
    );
    this.transpose = page.locator(
      '[data-test="dashboard-config-table_transpose"]'
    );
    this.transposeBtn = page.locator(
      '[data-test="dashboard-config-table_transpose-btn"]'
    );
    this.dynamicColumn = page.locator(
      '[data-test="dashboard-config-table_dynamic_columns"]'
    );
    // The inner toggle button (carries aria-checked) for dynamic columns config
    this.dynamicColumnBtn = page.locator(
      '[data-test="dashboard-config-table_dynamic_columns-btn"]'
    );
    this.valueMapping = page.locator(
      '[data-test="dashboard-addpanel-config-value-mapping-add-btn"]'
    );
    this.overrideConfig = page.locator(
      '[data-test="dashboard-addpanel-config-override-config-add-btn"]'
    );
    this.tableFiltering = page.locator(
      '[data-test="dashboard-config-table-filtering"]'
    );

    // Column Formatting dialog (override config)
    this.overrideDialog = page.locator(
      '[data-test="override-config-popup-dialog"]'
    );
    this.overrideAddFieldBtn = page
      .locator('[data-test="dashboard-addpanel-config-add-column"]')
      .first();
    this.overrideSaveBtn = page.locator(
      '[data-test="override-config-popup-save"]'
    );
    this.overrideCancelBtn = page.locator(
      '[data-test="override-config-popup-cancel"]'
    );

    // Pivot table locators
    this.pivotRowTotals = page.locator(
      '[data-test="dashboard-config-pivot-row-totals"]'
    );
    this.pivotColTotals = page.locator(
      '[data-test="dashboard-config-pivot-col-totals"]'
    );
    this.pivotStickyColTotals = page.locator(
      '[data-test="dashboard-config-pivot-sticky-col-totals"]'
    );
    this.pivotStickyRowTotals = page.locator(
      '[data-test="dashboard-config-pivot-sticky-row-totals"]'
    );

    // Pagination locators
    this.paginationToggle = page.locator('[data-test="dashboard-config-show-pagination"]');
    this.rowsPerPageWrapper = page.locator('[data-test="dashboard-config-rows-per-page"]');
    this.rowsPerPageField = page.locator('[data-test="dashboard-config-rows-per-page-field"]');
    this.rowsPerPageInfo = page.locator('[data-test="dashboard-config-rows-per-page-info"]');
    this.tablePagination = page.locator('[data-test="dashboard-table-pagination"]');
    // Pagination container scoped inside the rendered panel table (distinct from the
    // unscoped tablePagination, which can also match a PromQL legend bottom slot).
    this.tablePaginationInTable = page.locator('[data-test="dashboard-panel-table"] [data-test="dashboard-table-pagination"]');
    this.tableRowsPerPageLabel = page.locator('[data-test="dashboard-table-rows-per-page-label"]');
    this.tableRowCount = page.locator('[data-test="dashboard-table-row-count"]');
    this.tablePaginationNextPage = page.locator('[data-test="dashboard-table-pagination-next-page"]');
    // Generic role=tooltip (e.g. rows-per-page info icon hover tooltip)
    this.infoTooltip = page.locator('[role="tooltip"]');

    //Metric Text
    this.bgColor = page.locator('[data-test="dashboard-config-color-mode"]');

    //Guage chart locators
    this.gaugeMin = page.locator('[data-test="dashboard-config-gauge-min"]');
    this.gaugeMax = page.locator('[data-test="dashboard-config-gauge-max"]');
    this.gaugeMinField = this.gaugeMin.locator('[data-test$="-field"]');
    this.gaugeMaxField = this.gaugeMax.locator('[data-test$="-field"]');
    this.gaugeRangeMode = page.locator('[data-test="dashboard-config-gauge-range-mode"]');
    this.gaugeRangeModeTrigger = page.locator('[data-test="dashboard-config-gauge-range-mode-trigger"]');
    this.gaugeMaxError = page.locator('[data-test="dashboard-config-gauge-max-error"]');
    this.gaugeEndLabels = page.locator('[data-test="dashboard-config-gauge-end-labels"]');
    this.gaugeStyle = page.locator('[data-test="dashboard-config-gauge_style"]');

    //Bar gauge locators
    this.barGaugeRangeMode = page.locator('[data-test="dashboard-config-bar-gauge-range-mode"]');
    this.barGaugeRangeModeTrigger = page.locator('[data-test="dashboard-config-bar-gauge-range-mode-trigger"]');
    this.barGaugeMode = page.locator('[data-test="dashboard-config-bar_gauge_mode"]');
    this.barGaugeModeTrigger = page.locator('[data-test="dashboard-config-bar_gauge_mode-trigger"]');
    this.barGaugeOrientation = page.locator('[data-test="dashboard-config-bar_gauge_orientation"]');
    this.barGaugeOrientationTrigger = page.locator('[data-test="dashboard-config-bar_gauge_orientation-trigger"]');
    this.barGaugeShowUnfilled = page.locator('[data-test="dashboard-config-bar_gauge_show_unfilled"]');

    //State timeline locators
    // Base test ids of the state timeline OSelects / toggle group; "-trigger" and "-option" derive from them.
    this.stateTimelineDisplayId = "dashboard-config-state_timeline_display";
    this.stateTimelineRowSortId = "dashboard-config-state-timeline-row-sort";
    this.stateTimelineTooltipModeId = "dashboard-config-state-timeline-tooltip-mode";
    this.stateValueAlignId = "dashboard-config-state_value_align";
    this.stateTimelineDisplay = page.locator(`[data-test="${this.stateTimelineDisplayId}"]`);
    this.stateTimelineDisplayTrigger = page.locator(`[data-test="${this.stateTimelineDisplayId}-trigger"]`);
    this.stateTimelineRowSort = page.locator(`[data-test="${this.stateTimelineRowSortId}"]`);
    this.stateTimelineRowSortTrigger = page.locator(`[data-test="${this.stateTimelineRowSortId}-trigger"]`);
    this.stateTimelineTooltipMode = page.locator(`[data-test="${this.stateTimelineTooltipModeId}"]`);
    this.stateTimelineTooltipModeTrigger = page.locator(`[data-test="${this.stateTimelineTooltipModeId}-trigger"]`);
    this.stateTimelineShowStateText = page.locator('[data-test="dashboard-config-state-timeline-show-state-text"]');
    this.stateValueAlign = page.locator(`[data-test="${this.stateValueAlignId}"]`);
    this.stateValueAlignOptions = page.locator(`[data-test="${this.stateValueAlignId}-option"]`);

    //Host map locators: the toggle groups' base ids, keyed by the control name the spec passes in
    this.hostmapToggleIds = {
      reduction: "dashboard-config-hostmap-reduction",
      groupSort: "dashboard-config-hostmap-group-sort",
      cellSort: "dashboard-config-hostmap-cell-sort",
      cellShape: "dashboard-config-hostmap-cell-shape",
      cellLabel: "dashboard-config-hostmap-cell-label",
    };
    this.hostmapToggleLocator = (id) => page.locator(`[data-test="${id}"]`);
    this.hostmapToggleOptions = (id) => page.locator(`[data-test="${id}-option"]`);
    this.hostmapEntityLabel = page.locator('[data-test="dashboard-config-hostmap-entity-label"]');
    this.hostmapGroupByFirst = page.locator('[data-test="dashboard-config-hostmap-group-by-1"]');
    this.hostmapGroupBySecond = page.locator('[data-test="dashboard-config-hostmap-group-by-2"]');
    this.hostmapCellLabelHint = page.locator('[data-test="dashboard-config-hostmap-cell-label-hint"]');
    //Distribution locators (OInput wrapper, its inner -field input and -error message)
    this.distributionBucketCount = page.locator('[data-test="dashboard-config-distribution_bucket_count"]');
    this.distributionBucketCountField = page.locator('[data-test="dashboard-config-distribution_bucket_count-field"]');
    this.distributionBucketCountError = page.locator('[data-test="dashboard-config-distribution_bucket_count-error"]');
    this.distributionBucketSize = page.locator('[data-test="dashboard-config-distribution_bucket_size"]');
    this.distributionBucketSizeField = page.locator('[data-test="dashboard-config-distribution_bucket_size-field"]');
    this.distributionBucketSizeError = page.locator('[data-test="dashboard-config-distribution_bucket_size-error"]');
    this.distributionBucketOffset = page.locator('[data-test="dashboard-config-distribution_bucket_offset"]');
    this.distributionBucketOffsetField = page.locator('[data-test="dashboard-config-distribution_bucket_offset-field"]');
    this.queryLimitField = page.locator('[data-test="dashboard-config-limit-field"]');

    //Sunburst locators (OSwitch wrapper and its -btn role="switch" control)
    this.sunburstShowLabels = page.locator('[data-test="dashboard-config-sunburst_show_labels"]');
    this.sunburstShowLabelsBtn = page.locator('[data-test="dashboard-config-sunburst_show_labels-btn"]');

    //Funnel locators: Stage order is an OSelect, Orientation an OToggleGroup, Show percent an OSwitch
    this.funnelSortId = "dashboard-config-funnel_sort";
    this.funnelSort = page.locator(`[data-test="${this.funnelSortId}"]`);
    this.funnelSortTrigger = page.locator(`[data-test="${this.funnelSortId}-trigger"]`);
    this.funnelOrientId = "dashboard-config-funnel_orient";
    this.funnelOrient = page.locator(`[data-test="${this.funnelOrientId}"]`);
    this.funnelOrientOptions = page.locator(`[data-test="${this.funnelOrientId}-option"]`);
    this.funnelShowPercent = page.locator('[data-test="dashboard-config-funnel_show_percent"]');

    this.alertListFolderId = "dashboard-config-alert_list_folder";
    this.alertListFolder = page.locator(`[data-test="${this.alertListFolderId}"]`);
    this.alertListFolderTrigger = page.locator(`[data-test="${this.alertListFolderId}-trigger"]`);
    this.alertListStateId = "dashboard-config-alert_list_state";
    this.alertListState = page.locator(`[data-test="${this.alertListStateId}"]`);
    this.alertListStateTrigger = page.locator(`[data-test="${this.alertListStateId}-trigger"]`);
    this.alertListStateOptions = page.locator(`[data-test="${this.alertListStateId}-option"]`);
    this.alertListStateOption = (value) => this.alertListStateOptions.and(page.locator(`[data-test-value="${value}"]`));
    this.alertListSortId = "dashboard-config-alert_list_sort";
    this.alertListSort = page.locator(`[data-test="${this.alertListSortId}"]`);
    this.alertListSortTrigger = page.locator(`[data-test="${this.alertListSortId}-trigger"]`);
    this.alertListMax = page.locator('[data-test="dashboard-config-alert_list_max"]');
    this.alertListMaxField = page.locator('[data-test="dashboard-config-alert_list_max-field"]');

    //Box plot locators: Whiskers is an OSelect
    this.boxplotWhiskerId = "dashboard-config-boxplot_whisker";
    this.boxplotWhisker = page.locator(`[data-test="${this.boxplotWhiskerId}"]`);
    this.boxplotWhiskerTrigger = page.locator(`[data-test="${this.boxplotWhiskerId}-trigger"]`);

    //Logs panel locators: the three field pickers are OCombobox, Order an OSelect, the rest OSwitch
    this.logsFieldIds = {
      message: "dashboard-config-logs_message_field",
      level: "dashboard-config-logs_level_field",
      time: "dashboard-config-logs_time_field",
    };
    this.logsOrderId = "dashboard-config-logs_order";
    this.logsOrder = page.locator(`[data-test="${this.logsOrderId}"]`);
    this.logsOrderTrigger = page.locator(`[data-test="${this.logsOrderId}-trigger"]`);
    this.logsShowTime = page.locator('[data-test="dashboard-config-logs_show_time"]');
    this.logsWrap = page.locator('[data-test="dashboard-config-logs_wrap"]');
    this.logsPrettifyJson = page.locator('[data-test="dashboard-config-logs_prettify_json"]');

    //Map locators
    this.mapType = page.locator('[data-test="dashboard-config-map-type"]');

    this.sidebarScrollContainer = page.locator('[data-test="panel-sidebar-content"]');
    this.connectNullValuesToggle = page.locator(
      '[data-test="dashboard-config-connect-null-values"]'
    );

    // Time Shift (Compare Against / Multi-Window) locators
    this.timeShiftAddBtn = page.locator(
      '[data-test="dashboard-addpanel-config-time-shift-add-btn"]'
    );

    // Column Order Popup locators (PromQL Aggregate mode)
    // ColumnOrderPopUp is now an ODialog with parent slug `dashboard-column-order-popup`;
    // primary/secondary buttons live inside as `o-dialog-{primary,secondary}-btn`.
    this.columnOrderBtn = page.locator('[data-test="dashboard-config-column-order-button"]');
    this.columnOrderDialog = page.locator('[data-test="dashboard-column-order-popup"]');
    this.columnOrderRows = page.locator('[data-test^="column-order-row-"]');
    this.columnOrderDraggableList = page.locator('[data-test="dashboard-column-order-drag"]');
    this.columnOrderDescription = page.locator('[data-test="dashboard-column-order-description"]');
    this.columnOrderEmptyState = page.locator('[data-test="dashboard-column-order-empty-state"]');
    this.columnOrderDragHandles = page.locator('[data-test^="column-order-drag-handle-"]');
    this.columnOrderDialogPrimaryBtn = page.locator(
      '[data-test="dashboard-column-order-popup"] [data-test="o-dialog-primary-btn"]'
    );
    this.columnOrderDialogSecondaryBtn = page.locator(
      '[data-test="dashboard-column-order-popup"] [data-test="o-dialog-secondary-btn"]'
    );
    this.columnOrderDialogCloseBtn = page.locator(
      '[data-test="dashboard-column-order-popup"] [data-test="o-dialog-close-btn"]'
    );

    // Color By Series locators
    // ColorBySeriesPopUp is now an ODialog with parent slug `color-by-series-popup-dialog`;
    // save/cancel are the ODialog footer buttons.
    this.colorBySeriesBtn = page.locator(
      '[data-test="dashboard-addpanel-config-colorBySeries-add-btn"]'
    );
    // Inner content div (still rendered inside the ODialog body). The test asserts
    // visibility/hidden on this selector explicitly, so keep it as-is.
    this.colorBySeriesPopup = page.locator(
      '[data-test="dashboard-color-by-series-popup"]'
    );
    this.colorBySeriesAddColorBtn = page.locator(
      '[data-test="color-by-series-popup-dialog"] [data-test="o-dialog-neutral-btn"]'
    );
    this.colorBySeriesSaveBtn = page.locator(
      '[data-test="color-by-series-popup-dialog"] [data-test="o-dialog-primary-btn"]'
    );
    // ColorBySeriesPopUp doesn't declare a secondary button (only neutral + primary);
    // closing without saving uses the ODialog × button.
    this.colorBySeriesCancelBtn = page.locator(
      '[data-test="color-by-series-popup-dialog"] [data-test="o-dialog-close-btn"]'
    );

    // ===== Config-panel elements referenced directly by the config-* spec suite =====
    // (relocated from the specs so no raw page.locator lives in the tests)

    // Line style
    this.showSymbolTrigger = page.locator('[data-test="dashboard-config-show_symbol-trigger"]');
    this.lineInterpolationTrigger = page.locator('[data-test="dashboard-config-line_interpolation-trigger"]');

    // Trellis
    this.trellisTrigger = page.locator('[data-test="dashboard-trellis-chart-trigger"]');
    this.trellisNumColumns = page.locator('[data-test="trellis-chart-num-of-columns"]');
    this.trellisGroupByYAxis = page.locator('[data-test="dashboard-config-trellis-group-by-y-axis"]');
    this.trellisNumColumnsField = page.locator('[data-test="trellis-chart-num-of-columns"] [data-test$="-field"]');
    this.trellisYAxisModeId = "dashboard-config-trellis-y-axis-mode";
    this.trellisYAxisMode = page.locator(`[data-test="${this.trellisYAxisModeId}"]`);
    this.trellisYAxisModeOptions = page.locator(`[data-test="${this.trellisYAxisModeId}-option"]`);

    // General settings
    this.customUnit = page.locator('[data-test="dashboard-config-custom-unit"]');
    this.noValueReplacementWrapper = page.locator('[data-test="dashboard-config-no-value-replacement"]');

    // Axis settings
    this.showGridlines = page.locator('[data-test="dashboard-config-show-gridlines"]');
    this.labelPositionTrigger = page.locator('[data-test="dashboard-config-label-position-trigger"]');
    this.axisLabelRotate = page.locator('[data-test="dashboard-config-axis-label-rotate"]');
    this.axisLabelTruncate = page.locator('[data-test="dashboard-config-axis-label-truncate"]');

    // Legends
    this.showLegend = page.locator('[data-test="dashboard-config-show-legend"]');
    this.legendsScrollable = page.locator('[data-test="dashboard-config-legends-scrollable"]');
    this.legendWidth = page.locator('[data-test="dashboard-config-legend-width"]');
    this.legendHeight = page.locator('[data-test="dashboard-config-legend-height"]');
    this.legendWidthUnitActive = page.locator('[data-test="dashboard-config-legend-width-unit-active"]');
    this.legendWidthUnitInactive = page.locator('[data-test="dashboard-config-legend-width-unit-inactive"]');
    this.legendHeightUnitActive = page.locator('[data-test="dashboard-config-legend-height-unit-active"]');
    this.legendHeightUnitInactive = page.locator('[data-test="dashboard-config-legend-height-unit-inactive"]');
    // Multi-select dropdown; a pie or donut offers "value" and "percent"
    this.legendValues = page.locator('[data-test="dashboard-config-legend-values"]');
    this.legendValuesTrigger = page.locator('[data-test="dashboard-config-legend-values-trigger"]');
    this.legendTable = page.locator('[data-test="dashboard-legend-table"]');

    // Gauge & Maps
    this.geomapRenderer = page.locator('[data-test="dashboard-geomap-renderer"]');
    this.mapSymbolFixed = page.locator('[data-test="dashboard-config-map-symbol-fixed"]');
    this.symbolTrigger = page.locator('[data-test="dashboard-config-symbol-trigger"]');
    this.layerTypeTrigger = page.locator('[data-test="dashboard-config-layer-type-trigger"]');
    this.mapTypeTrigger = page.locator('[data-test="dashboard-config-map-type-trigger"]');

    // Advanced settings
    this.timeShiftRemoveButtons = page.locator('[data-test^="dashboard-addpanel-config-time-shift-remove-"]');
    this.topResults = page.locator('[data-test="dashboard-config-top_results"]');
    this.topResultsOthers = page.locator('[data-test="dashboard-config-top_results_others"]');
    this.chartAlign = page.locator('[data-test="dashboard-config-chart-align"]');
    this.chartAlignOptions = page.locator('[data-test="dashboard-config-chart-align-option"]');
    this.sparklineType = page.locator('[data-test="dashboard-config-sparkline-type"]');
    this.sparklineLayout = page.locator('[data-test="dashboard-config-sparkline-layout"]');
    this.sparklineLineWidthInput = page.locator('[data-test="dashboard-config-sparkline-line-width"]');
    this.sparklineFillOpacity = page.locator('[data-test="dashboard-config-sparkline-fill-opacity"]');
    this.panelSchemaRendererError = page.locator('[data-test="panel-schema-renderer-error-message"]');

    // Mark line
    this.marklineAddBtn = page.locator('[data-test="dashboard-addpanel-config-markline-add-btn"]');

    // PromQL settings
    this.stepValue = page.locator('[data-test="dashboard-config-step-value"]');
    this.stepValueField = page.locator('[data-test="dashboard-config-step-value-field"]');
    this.promqlLegendInfo = page.locator('[data-test="dashboard-config-promql-legend-info"]');
    this.aggregation = page.locator('[data-test="dashboard-config-aggregation"]');
    this.promqlTableMode = page.locator('[data-test="dashboard-config-promql-table-mode"]');
    this.promqlTableModeTrigger = page.locator('[data-test="dashboard-config-promql-table-mode-trigger"]');
    this.stickyFirstColumn = page.locator('[data-test="dashboard-config-sticky-first-column"]');
    this.tableAggregations = page.locator('[data-test="dashboard-config-table-aggregations"]');
    this.tableAggregationsTrigger = page.locator('[data-test="dashboard-config-table-aggregations-trigger"]');
    this.visibleColumns = page.locator('[data-test="dashboard-config-visible-columns"]');
    this.visibleColumnsTrigger = page.locator('[data-test="dashboard-config-visible-columns-trigger"]');
    this.visibleColumnsSearch = page.locator('[data-test="dashboard-config-visible-columns-search"]');
    this.hiddenColumns = page.locator('[data-test="dashboard-config-hidden-columns"]');
    this.hiddenColumnsTrigger = page.locator('[data-test="dashboard-config-hidden-columns-trigger"]');
    this.hiddenColumnsSearch = page.locator('[data-test="dashboard-config-hidden-columns-search"]');
    this.stickyColumns = page.locator('[data-test="dashboard-config-sticky-columns"]');
    this.stickyColumnsTrigger = page.locator('[data-test="dashboard-config-sticky-columns-trigger"]');
    this.stickyColumnsSearch = page.locator('[data-test="dashboard-config-sticky-columns-search"]');
    this.geoLatLabel = page.locator('[data-test="dashboard-config-geo-lat-label"]');
    this.geoLonLabel = page.locator('[data-test="dashboard-config-geo-lon-label"]');
    this.geoWeightLabel = page.locator('[data-test="dashboard-config-geo-weight-label"]');
    this.mapsNameLabel = page.locator('[data-test="dashboard-config-maps-name-label"]');
    this.mapsNameLabelField = this.mapsNameLabel.locator('[data-test$="-field"]');
    this.promqlLegend = page.locator('[data-test="dashboard-config-promql-legend"]');
    this.addQueryBtn = page.locator('[data-test="dashboard-panel-query-tab-add"]');
    this.promqlSeriesLimit = page.locator('[data-test="dashboard-config-promql-series-limit"]');
    this.promqlSeriesLimitField = this.promqlSeriesLimit.locator('[data-test$="-field"]');
    this.promqlQueryTypeTrigger = page.locator('[data-test="dashboard-promql-builder-query-type-trigger"]');
    this.mapRoam = page.locator('[data-test="dashboard-config-map-roam"]');
    this.mapRoamBtn = this.mapRoam.locator('[data-test$="-btn"]');
    this.thresholdsShowAs = page.locator('[data-test="dashboard-config-thresholds-show-as"]');
    this.thresholdsShowAsTrigger = page.locator('[data-test="dashboard-config-thresholds-show-as-trigger"]');
    this.thresholdsAddStep = page.locator('[data-test="dashboard-config-thresholds-add-step"]');
    this.thresholdStepValueFields = page.locator(
      '[data-test^="dashboard-config-thresholds-step-"][data-test$="-value-field"]'
    );
    this.thresholdStepValueField = (index) =>
      page.locator(`[data-test="dashboard-config-thresholds-step-${index}-value-field"]`);

    // Heatmap colour settings
    this.heatmapColorMin = page.locator('[data-test="dashboard-config-heatmap_color_min"]');
    this.heatmapColorMinField = page.locator('[data-test="dashboard-config-heatmap_color_min-field"]');
    this.heatmapColorMax = page.locator('[data-test="dashboard-config-heatmap_color_max"]');
    this.heatmapColorMaxField = page.locator('[data-test="dashboard-config-heatmap_color_max-field"]');
    this.heatmapColorMaxError = page.locator('[data-test="dashboard-config-heatmap_color_max-error"]');
    this.heatmapPalette = page.locator('[data-test="dashboard-config-heatmap_palette"]');
    this.heatmapPaletteTrigger = page.locator('[data-test="dashboard-config-heatmap_palette-trigger"]');
    this.heatmapPaletteReverse = page.locator('[data-test="dashboard-config-heatmap_palette_reverse"]');
    this.heatmapPaletteReverseBtn = page.locator('[data-test="dashboard-config-heatmap_palette_reverse-btn"]');
    this.heatmapColorScale = page.locator('[data-test="dashboard-config-heatmap_color_scale"]');

    // Heatmap PromQL histogram settings
    this.heatmapHistogramMode = page.locator('[data-test="dashboard-config-heatmap_mode"]');
    this.heatmapHistogramModeBtn = page.locator('[data-test="dashboard-config-heatmap_mode-btn"]');
    this.heatmapBucketUnit = page.locator('[data-test="dashboard-config-bucket_unit"]');

    // Heatmap y-axis settings
    this.heatmapYSort = page.locator('[data-test="dashboard-config-heatmap_y_sort"]');
    this.heatmapYSortOptions = page.locator('[data-test="dashboard-config-heatmap_y_sort-option"]');
    this.heatmapYBucket = page.locator('[data-test="dashboard-config-heatmap_y_bucket"]');
    this.heatmapYBucketSize = page.locator('[data-test="dashboard-config-heatmap_y_bucket_size"]');
    this.heatmapYBucketSizeField = page.locator('[data-test="dashboard-config-heatmap_y_bucket_size-field"]');
    this.heatmapYBucketSizeError = page.locator('[data-test="dashboard-config-heatmap_y_bucket_size-error"]');
    this.heatmapYBucketBase = page.locator('[data-test="dashboard-config-heatmap_y_bucket_base"]');
    this.heatmapYMin = page.locator('[data-test="dashboard-config-heatmap_y_min"]');
    this.heatmapYMinField = page.locator('[data-test="dashboard-config-heatmap_y_min-field"]');
    this.heatmapYMax = page.locator('[data-test="dashboard-config-heatmap_y_max"]');
    this.heatmapYMaxField = page.locator('[data-test="dashboard-config-heatmap_y_max-field"]');
    this.heatmapYMaxError = page.locator('[data-test="dashboard-config-heatmap_y_max-error"]');
  }

  /** Types a PromQL series limit into the config sidebar input. */
  async setPromqlSeriesLimit(limit) {
    await this.scrollSidebarToElement(this.promqlSeriesLimit);
    await this.promqlSeriesLimitField.fill(String(limit));
  }

  /** Types a PromQL step (e.g. "1s") into the config sidebar input. */
  async setStepValue(step) {
    await this.scrollSidebarToElement(this.stepValue);
    await this.stepValueField.fill(String(step));
  }

  /** Picks Range or Instant in the PromQL custom-mode query type select. */
  async selectPromqlQueryType(label) {
    await this.selectConfigOption("dashboard-promql-builder-query-type", label);
  }

  /** Picks the reducer, e.g. "Max (maximum value)", in the aggregation select. */
  async selectAggregation(label) {
    await this.selectConfigOption("dashboard-config-aggregation", label);
  }

  /** Picks how thresholds draw, e.g. "Shaded band" or "Limit line only". */
  async selectThresholdsShowAs(label) {
    await this.scrollSidebarToElement(this.thresholdsShowAs);
    await this.selectConfigOption("dashboard-config-thresholds-show-as", label);
  }

  /** Adds a threshold step and sets its value. */
  async addThresholdStep(value) {
    const index = await this.thresholdStepValueFields.count();
    await this.thresholdsAddStep.click();
    const field = this.thresholdStepValueField(index);
    await field.fill(String(value));
    await field.press("Tab");
  }

  async toggleMapRoam() {
    await this.scrollSidebarToElement(this.mapRoam);
    await this.mapRoam.click();
  }

  async expectMapRoam(enabled) {
    await this.scrollSidebarToElement(this.mapRoam);
    await expect(this.mapRoamBtn).toHaveAttribute("aria-checked", String(enabled));
  }

  /** Sets which PromQL label holds the country name. */
  async setMapsNameLabel(label) {
    await this.scrollSidebarToElement(this.mapsNameLabel);
    await this.mapsNameLabelField.fill(label);
  }
  async _clickVirtualOption(dataTestParent, label) {
    const option = this.page.locator(
      `[data-test="${dataTestParent}-option"][data-test-label="${label}"]`
    );
    await option.waitFor({ state: "visible", timeout: 15000 });
    await option.click();
  }

  /// Open the config panel
  async openConfigPanel() {
    await this.configBtn.waitFor({ state: "visible" });
    await this.configBtn.click();
    await this.expandAllConfigSections();
  }

  /**
   * Config sections start collapsed after the config-panel redesign. Expand them
   * all (via the unfold-all button) so section options — legend, axis, pivot,
   * table, etc. — render and are interactable. Idempotent: skips the click when
   * every section is already expanded (the button reflects the state via
   * data-test-all-expanded), and waits for the state flip so section-open
   * animations have started before callers query section content.
   */
  async expandAllConfigSections() {
    await this.toggleAllSectionsBtn.waitFor({ state: "visible" });
    const expanded = await this.toggleAllSectionsBtn.getAttribute(
      "data-test-all-expanded"
    );
    if (expanded === "true") return;
    await this.toggleAllSectionsBtn.click();
    await this.toggleAllSectionsBtnExpanded.waitFor({
      state: "visible",
      timeout: 5000,
    });
    // Wait for the sections' open (height) animations to finish. Clicking an
    // OSelect while sections are still animating moves the trigger mid-open,
    // which dismisses the just-opened dropdown (close-on-scroll/anchor-move) —
    // the source of flaky option-click timeouts.
    await this.page
      .waitForFunction(() =>
        Array.from(
          document.querySelectorAll('[data-test="o-collapsible-content"]')
        ).every((el) => el.getAnimations().length === 0)
      )
      .catch(() => {});
  }
  // Select legend position. This is now a segmented toggle (OToggleGroup): the
  // option items are always visible, so click the matching item directly — no
  // dropdown trigger to open.
  async legendPosition(position) {
    await this._clickVirtualOption("dashboard-config-legend-position", position);
  }

  // Select legend type ("Auto" | "Plain" | "Scroll"). OToggleGroup, items always rendered.
  async selectLegendsType(type) {
    await this._clickVirtualOption("dashboard-config-legends-scrollable", type);
  }

  /**
   * Legend values option of a pie/donut panel; rendered only while the dropdown is open.
   * @param {"value"|"percent"} key
   */
  getLegendValuesOption(key) {
    return this.page.locator(
      `[data-test="dashboard-config-legend-values-option"][data-test-value="${key}"]`
    );
  }

  /**
   * Bring the Legend values dropdown to exactly the given selection.
   * @param {string[]} keys - values that should end up picked
   * @param {string[]} offered - values the chart type offers
   */
  async setLegendValues(keys, offered = PIE_LEGEND_VALUES) {
    await this.scrollSidebarToElement(this.legendValues);
    const picked = async () =>
      ((await this.legendValuesTrigger.getAttribute("data-test-selected-value")) ?? "")
        .split(",")
        .filter(Boolean);
    await this.legendValuesTrigger.click();
    for (const key of offered) {
      if ((await picked()).includes(key) !== keys.includes(key)) {
        await this.getLegendValuesOption(key).click();
      }
    }
    await this.page.keyboard.press("Escape");
    await this.expectLegendValuesSelected(keys, offered);
  }

  /**
   * Assert the legend table beside or below the chart has exactly these columns and at least one series.
   * @param {string[]} headers - column headers in order
   */
  async expectLegendTable(headers) {
    await expect(this.legendTable).toBeVisible();
    await expect(this.legendTable.locator("thead th")).toHaveText(headers);
    await expect(
      this.legendTable.locator('[data-test="dashboard-legend-table-name"]').first()
    ).toBeVisible();
  }

  /** Flip the Show Legends switch. */
  async toggleShowLegends() {
    await this.showLegend.click();
  }

  /**
   * Assert the Legend values dropdown is shown with the given options, or absent.
   * @param {boolean} visible
   * @param {string[]} offered - values the chart type offers
   */
  async expectLegendValuesVisible(visible = true, offered = PIE_LEGEND_VALUES) {
    if (!visible) {
      await expect(this.legendValues).toBeHidden();
      return;
    }
    await this.scrollSidebarToElement(this.legendValues);
    await this.legendValuesTrigger.click();
    for (const key of offered) {
      await expect(this.getLegendValuesOption(key)).toBeVisible();
    }
    await this.page.keyboard.press("Escape");
  }

  /**
   * Assert the PromQL Aggregation Function selector is shown or hidden.
   * @param {boolean} visible
   */
  async expectAggregationVisible(visible = true) {
    if (visible) {
      await expect(this.aggregation).toBeVisible();
    } else {
      await expect(this.aggregation).toBeHidden();
    }
  }

  /**
   * Assert the Legend values dropdown holds exactly the given selection.
   * @param {string[]} keys - values expected to be picked
   * @param {string[]} offered - values the chart type offers
   */
  async expectLegendValuesSelected(keys, offered = PIE_LEGEND_VALUES) {
    await this.scrollSidebarToElement(this.legendValues);
    await expect(this.legendValuesTrigger).toHaveAttribute(
      "data-test-selected-value",
      offered.filter((key) => keys.includes(key)).join(",")
    );
  }

  // Select chart alignment ("Auto" | "Left" | "Center"). Same OToggleGroup shape as
  // legend position — the items are always rendered, so click the label directly.
  async selectChartAlign(align) {
    await this._clickVirtualOption("dashboard-config-chart-align", align);
  }

  // Return the panel description input field locator
  getDescriptionField() {
    return this.descriptionField;
  }

  /**
   * Open an OSelect dropdown and keep retrying until its search box holds, since a
   * focus shift right after the popover opens dismisses it again.
   * @returns {{trigger: import('@playwright/test').Locator, search: import('@playwright/test').Locator}}
   */
  async _openSelectDropdown(parentDataTest) {
    const trigger = this.page.locator(`[data-test="${parentDataTest}-trigger"]`);
    const search = this.page.locator(`[data-test="${parentDataTest}-search"]`);
    await trigger.waitFor({ state: "visible", timeout: 10000 });
    await expect(async () => {
      if ((await trigger.getAttribute("aria-expanded")) !== "true") {
        await trigger.click();
      }
      await search.waitFor({ state: "visible", timeout: 2000 });
    }).toPass({ timeout: 15000, intervals: [500, 1000, 2000] });
    return { trigger, search };
  }

  // Select unit
  async selectUnit(unit) {
    const { search } = await this._openSelectDropdown("dashboard-config-unit");
    // OSelect has 18+ items; use search to filter before clicking
    await search.fill(unit);
    await this._clickVirtualOption("dashboard-config-unit", unit);
  }

  // ========== Unit select — the "Other Locale" group of per-locale Locale Format units ==========
  // The locale options nest under a non-selectable "Other Locale" expander row, so they
  // only exist in the DOM while that row is expanded or a search is flattening the list.

  /** Trigger of a unit OSelect; carries the saved unit in data-test-selected-value. */
  getUnitTrigger(parentDataTest = "dashboard-config-unit") {
    return this.page.locator(`[data-test="${parentDataTest}-trigger"]`);
  }

  /** The non-selectable "Other Locale" expander row of a unit OSelect. */
  getLocaleGroupRow(parentDataTest = "dashboard-config-unit") {
    return this.page.locator(
      `[data-test="${parentDataTest}-expand"][data-test-value="other-locale"]`
    );
  }

  /** Every currently rendered locale option ("locale:<tag>") of a unit OSelect. */
  getLocaleOptions(parentDataTest = "dashboard-config-unit") {
    return this.page.locator(
      `[data-test="${parentDataTest}-option"][data-test-value^="locale:"]`
    );
  }

  /** The locale option for one BCP-47 tag, e.g. "de-DE". */
  getLocaleOption(tag, parentDataTest = "dashboard-config-unit") {
    return this.page.locator(
      `[data-test="${parentDataTest}-option"][data-test-value="locale:${tag}"]`
    );
  }

  /** Expand/collapse the "Other Locale" row and wait for its new aria-expanded state. */
  async toggleLocaleGroup(parentDataTest = "dashboard-config-unit") {
    const row = this.getLocaleGroupRow(parentDataTest);
    await row.waitFor({ state: "visible", timeout: 10000 });
    const wasExpanded = (await row.getAttribute("aria-expanded")) === "true";
    await row.click();
    await expect(row).toHaveAttribute(
      "aria-expanded",
      wasExpanded ? "false" : "true"
    );
    return !wasExpanded;
  }

  /**
   * Type into a unit OSelect's search box. Searching by the underscored locale code
   * ("de_DE") rather than the language name keeps lookups independent of the viewer's
   * UI language, which is what renders the name half of each locale label.
   */
  async searchUnitOptions(term, parentDataTest = "dashboard-config-unit") {
    const { search } = await this._openSelectDropdown(parentDataTest);
    await search.fill(term);
    return search;
  }

  /** Pick the Locale Format unit for `tag` (e.g. "de-DE") from a unit OSelect. */
  async selectLocaleUnit(tag, parentDataTest = "dashboard-config-unit") {
    await this.searchUnitOptions(tag.replaceAll("-", "_"), parentDataTest);
    const option = this.getLocaleOption(tag, parentDataTest);
    await option.waitFor({ state: "visible", timeout: 10000 });
    await option.click();
  }

  /** Pick a per-locale Locale Format unit in the Column Formatting dialog's unit select. */
  async selectFormatUnitLocale(tag) {
    const unitSelect = this.getOverrideUnitSelect();
    await unitSelect.waitFor({ state: "visible", timeout: 5000 });
    const parentDataTest = await unitSelect.getAttribute("data-test");
    await this.selectLocaleUnit(tag, parentDataTest);
  }

  //Decimals
  async selectDecimals(decimal) {
    await this.decimals.waitFor({ state: "visible" });
    await this.decimals.locator('[data-test$="-field"]').fill(decimal);
  }

  //Query limit
  async selectQueryLimit(limit) {
    await this.queryLimit.waitFor({ state: "visible" });
    await this.queryLimit.locator('[data-test$="-field"]').fill(limit);
  }

  //No value replacement
  async selectNoValueReplace(replacement) {
    await this.noValueReplacement.waitFor({ state: "visible" });
    await this.noValueReplacement.click();
    await this.noValueReplacement.fill(replacement);
  }

  //Axis width
  async selectAxisWidth(width) {
    await this.axisWidth.waitFor({ state: "visible" });
    await this.axisWidth.locator('[data-test$="-field"]').fill(width);
  }
  //YAxis Min and Max
  async Y_AxisMin(min) {
    await this.yAxisMin.waitFor({ state: "visible" });
    await this.yAxisMin.locator('[data-test$="-field"]').fill(min);
  }
  // YAxis Max
  async Y_AxisMax(max) {
    await this.yAxisMax.waitFor({ state: "visible" });
    await this.yAxisMax.locator('[data-test$="-field"]').fill(max);
  }

  // Value position
  async selectValuePosition(position) {
    const trigger = this.page.locator('[data-test="dashboard-config-label-position-trigger"]');
    await this.scrollSidebarToElement(trigger);
    await trigger.click();
    await this._clickVirtualOption("dashboard-config-label-position", position);
  }

  // Value rotate
  async selectValueRotate(rotate) {
    await this.valueRotate.waitFor({ state: "visible" });
    await this.valueRotate.locator('[data-test$="-field"]').fill(rotate);
  }

  //show symbols
  async selectSymbols(symbols) {
    const trigger = this.page.locator('[data-test="dashboard-config-show_symbol-trigger"]');
    await this.scrollSidebarToElement(trigger);
    await trigger.click();
    await this._clickVirtualOption("dashboard-config-show_symbol", symbols);
  }
  // Line interpolation
  async selectLineInterpolation(interpolation) {
    const trigger = this.page.locator('[data-test="dashboard-config-line_interpolation-trigger"]');
    await this.scrollSidebarToElement(trigger);
    await trigger.click();
    await this._clickVirtualOption("dashboard-config-line_interpolation", interpolation);
  }

  // Line thickness
  async selectLineThickness(thickness) {
    await this.lineThickness.waitFor({ state: "visible" });
    await this.lineThickness.locator('[data-test$="-field"]').fill(thickness);
  }
  //Trellis Layout
  async selectTrellisLayout(layout) {
    const trigger = this.page.locator('[data-test="dashboard-trellis-chart-trigger"]');
    await this.scrollSidebarToElement(trigger);
    // Trellis is disabled when breakdown field is empty; wait for it to be enabled
    await expect(trigger).toBeEnabled({ timeout: 15000 });
    await trigger.click();
    await this._clickVirtualOption("dashboard-trellis-chart", layout);
  }

  async selectCustomTrellisLayout(columns) {
    await this.selectTrellisLayout("Custom");
    await this.scrollSidebarToElement(this.trellisNumColumnsField);
    await this.trellisNumColumnsField.fill(String(columns));
    await this.trellisNumColumnsField.blur();
  }

  async selectTrellisYAxisMode(label, value) {
    await this.scrollSidebarToElement(this.trellisYAxisMode);
    await this._clickVirtualOption(this.trellisYAxisModeId, label);
    await expect(this.trellisYAxisMode).toHaveAttribute("data-test-selected-value", value);
  }

  /** Assert the trellis Y-axis scale's committed value, retrying while a reopened panel hydrates. */
  async expectTrellisYAxisMode(value) {
    await this.scrollSidebarToElement(this.trellisYAxisMode);
    await expect(this.trellisYAxisMode).toHaveAttribute("data-test-selected-value", value, { timeout: 15000 });
  }

  async getTrellisYAxisModeLabels() {
    await this.scrollSidebarToElement(this.trellisYAxisMode);
    await this.trellisYAxisModeOptions.first().waitFor({ state: "visible", timeout: 10000 });
    return this.trellisYAxisModeOptions.evaluateAll((els) => els.map((el) => el.getAttribute("data-test-label")));
  }

  //GEO Map Configs

  //Base Map
  async selectBaseMap(map) {
    const trigger = this.page.locator('[data-test="dashboard-config-basemap-trigger"]');
    await trigger.waitFor({ state: "visible" });
    await trigger.click();
    await this._clickVirtualOption("dashboard-config-basemap", map);
  }

  //Lattitude and longitude
  //Lattitude
  async selectLatitude(lat) {
    await this.latitude.waitFor({ state: "visible" });
    await this.latitude.locator('[data-test$="-field"]').fill(lat);
  }
  //Longitude
  async selectLongitude(long) {
    await this.longitude.waitFor({ state: "visible" });
    await this.longitude.locator('[data-test$="-field"]').fill(long);
  }

  //Zoom
  async selectZoom(zoom) {
    await this.zoom.waitFor({ state: "visible" });
    await this.zoom.locator('[data-test$="-field"]').fill(zoom);
  }

  //Symbol size
  async selectSymbolSize(size) {
    const trigger = this.page.locator('[data-test="dashboard-config-symbol-trigger"]');
    await this.scrollSidebarToElement(trigger);
    await trigger.click();
    await this._clickVirtualOption("dashboard-config-symbol", size);
  }

  //Minimum and maximum size
  async selectMinimumMaximumSize(minimum) {
    await this.minimumSize.waitFor({ state: "visible" });
    await this.minimumSize.locator('[data-test$="-field"]').fill(minimum);
  }
  //Maximum size
  async selectMaximumSize(maximum) {
    await this.maximumSize.waitFor({ state: "visible" });
    await this.maximumSize.locator('[data-test$="-field"]').fill(maximum);
  }

  //layer type
  async selectLayerType(type) {
    const trigger = this.page.locator('[data-test="dashboard-config-layer-type-trigger"]');
    await this.scrollSidebarToElement(trigger);
    await trigger.click();
    await this._clickVirtualOption("dashboard-config-layer-type", type);
  }

  //weight
  async selectWeight(Weight) {
    await this.weight.waitFor({ state: "visible" });
    await this.weight.locator('[data-test$="-field"]').fill(Weight);
  }

  //Map configs
  async selectMapType(type) {
    const trigger = this.page.locator('[data-test="dashboard-config-map-type-trigger"]');
    await trigger.waitFor({ state: "visible" });
    await trigger.click();
    await this._clickVirtualOption("dashboard-config-map-type", type);
  }

  //table chast configs

  //wrap cell
  async selectWrapCell() {
    await this.wrapcell.waitFor({ state: "visible" });
    await this.wrapcell.click();
  }
  //Transpose
  async selectTranspose() {
    await this.transpose.waitFor({ state: "visible" });
    await this.transpose.click();
  }

  //allow dynamic columns
  async selectDynamicColumns() {
    await this.dynamicColumn.waitFor({ state: "visible" });
    await this.dynamicColumn.click();
  }

  //Override config
  async selectOverrideConfig() {
    await this.overrideConfig.waitFor({ state: "visible" });
    await this.overrideConfig.click();
  }

  /** Toggle the "Filtering" switch (config.table_filtering) in the Table config section. */
  async toggleTableFiltering() {
    await this.scrollSidebarToElement(this.tableFiltering);
    const innerBtn = this.tableFiltering.locator('[data-test$="-btn"]');
    await innerBtn.click();
  }

  /** Returns true if column filtering is currently enabled. */
  async isTableFilteringEnabled() {
    return this.getToggleState(this.tableFiltering);
  }

  /**
   * Open the Column Formatting dialog, add the first field, force it numeric so the
   * unit applies, select a unit, then save. Strictly data-test driven.
   * @param {Object} options
   * @param {string} [options.unitName] - Unit label to select (e.g. "Bytes (1024)", "Milliseconds (ms)")
   */
  async configureOverrideWithUnit({ unitName = "Bytes (1024)" } = {}) {
    await this.openOverrideConfig();
    await this.addFirstOverrideField();

    const unitSelect = this.getOverrideUnitSelect();
    if (!(await unitSelect.isVisible().catch(() => false))) {
      await this.selectFieldType("num");
    }
    await this.selectFormatUnit(unitName);

    await this.overrideSaveBtn.click();
    await this.overrideDialog.waitFor({ state: "hidden", timeout: 5000 }).catch(() => {});
  }

  /**
   * Click "Add field" and select the first available field in the dropdown.
   * The dropdown lists columns in panel order (x-axis/_timestamp first, then y-axis
   * fields), so this targets the x-axis column — useful when a genuinely text/date
   * column is wanted (e.g. auto/unique-color tests).
   */
  async addFirstOverrideField() {
    await this.overrideAddFieldBtn.waitFor({ state: "visible", timeout: 10000 });
    await this.overrideAddFieldBtn.click();
    const firstField = this.page
      .locator('[data-test^="dashboard-addpanel-config-add-field-"]')
      .first();
    await firstField.waitFor({ state: "visible", timeout: 5000 });
    await firstField.click();
    await this.waitForAddFieldMenuClosed();
  }

  /**
   * Click "Add field" and select the LAST available field in the dropdown — the
   * y-axis value column in a single-y-field table panel (x-axis/_timestamp is always
   * listed first). Use this when the column under test must be the numeric y-value.
   */
  async addLastOverrideField() {
    await this.overrideAddFieldBtn.waitFor({ state: "visible", timeout: 10000 });
    await this.overrideAddFieldBtn.click();
    const fieldOptions = this.page.locator(
      '[data-test^="dashboard-addpanel-config-add-field-"]'
    );
    await fieldOptions.first().waitFor({ state: "visible", timeout: 5000 });
    await fieldOptions.last().click();
    await this.waitForAddFieldMenuClosed();
  }

  /** Wait for the "Add field" dropdown to unmount after a field is picked. */
  async waitForAddFieldMenuClosed() {
    // The menu hands focus back to its trigger on unmount, which dismisses any popover opened before then.
    await this.page
      .locator('[data-test^="dashboard-addpanel-config-add-field-"]')
      .first()
      .waitFor({ state: "detached", timeout: 5000 });
  }

  /** Select a unit from the Value Formatting OSelect for the currently configured column. */
  async selectFormatUnit(unitName) {
    const unitSelect = this.getOverrideUnitSelect();
    await unitSelect.waitFor({ state: "visible", timeout: 5000 });
    // OSelect's listbox virtualizes options regardless of list size (~19 unit
    // options) — off-screen entries like "Custom" (the last one) aren't real DOM
    // nodes until scrolled to. Type into the built-in search box instead, which
    // narrows filteredOptions so the match renders immediately.
    const parentDataTest = await unitSelect.getAttribute("data-test");
    const { search } = await this._openSelectDropdown(parentDataTest);
    await search.fill(unitName);

    const unitOption = this.page.locator(
      `[data-test="${parentDataTest}-option"][data-test-label="${unitName}"]`
    );
    await unitOption.waitFor({ state: "visible", timeout: 5000 });
    await unitOption.click();
  }

  /** Open the Column Formatting dialog and wait for it to be visible. */
  async openOverrideConfig() {
    await this.scrollSidebarToElement(this.overrideConfig);
    await this.overrideConfig.click();
    await this.overrideDialog.waitFor({ state: "visible", timeout: 10000 });
  }

  /** Row locator for an added field in the Column Formatting dialog. */
  getOverrideFieldRow(index = 0) {
    return this.overrideDialog.locator(
      `[data-test="override-config-row-${index}"]`,
    );
  }

  /** "Add Rule" button for the currently configured column (Conditional Styling section). */
  getAddConditionRuleBtn() {
    return this.overrideDialog.locator('[data-test^="o2-format-add-rule-"]').first();
  }

  /** Custom unit input for the currently configured column (visible when unit = Custom). */
  getCustomUnitInput() {
    return this.overrideDialog.locator('[data-test^="o2-format-custom-unit-"]').first();
  }

  /** Value-Formatting unit select of the selected field in the dialog. */
  getOverrideUnitSelect() {
    return this.overrideDialog.locator('[data-test^="o2-format-unit-"]').first();
  }

  /** Close the Column Formatting dialog via Cancel. */
  async closeOverrideConfig() {
    await this.overrideCancelBtn.click();
    await this.overrideDialog.waitFor({ state: "hidden", timeout: 5000 });
  }

  // ========== Column Formatting — field type / alignment / colors / conditional rules ==========
  // All target the single field row added via configureOverrideWithUnit/openOverrideConfig
  // + overrideAddFieldBtn, using attribute-prefix matches since the field alias is dynamic.

  /** Select the field-type toggle (auto|num|text) for the currently configured column. */
  async selectFieldType(type) {
    const btn = this.overrideDialog
      .locator(`[data-test^="o2-format-field-type-${type}-"]`)
      .first();
    await btn.waitFor({ state: "visible", timeout: 5000 });
    await btn.click();
  }

  /** Fill the custom unit input (visible only when unit = Custom). */
  async fillCustomUnit(value) {
    const input = this.overrideDialog
      .locator('[data-test^="o2-format-custom-unit-"]')
      .first();
    await input.waitFor({ state: "visible", timeout: 5000 });
    await input.locator('[data-test$="-field"]').fill(value);
  }

  /**
   * Set a color via the ColorSwatchPicker's native color input (the "custom" swatch),
   * which accepts any hex value regardless of the curated swatch list.
   * @param {"text"|"bg"} kind
   * @param {string} hex
   */
  async setFormatColor(kind, hex) {
    const wrapper = this.overrideDialog
      .locator(`[data-test^="o2-format-${kind}-color-"]`)
      .first();
    await wrapper.waitFor({ state: "visible", timeout: 5000 });
    const colorInput = wrapper.locator('input[type="color"]');
    await colorInput.evaluate((el, value) => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value"
      ).set;
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, hex);
  }

  /** Toggle the auto/unique-value color checkbox for the currently configured column. */
  async toggleAutoColor() {
    const btn = this.overrideDialog
      .locator('[data-test^="o2-format-unique-color-"]')
      .first();
    await btn.waitFor({ state: "visible", timeout: 5000 });
    await btn.click();
    await expect(btn.locator('[role="checkbox"]')).toHaveAttribute("aria-checked", "true", {
      timeout: 5000,
    });
  }

  /**
   * Select alignment (auto|left|center|right). Alignment buttons have no data-test
   * (verified against source); the second `.cf-seg` toggle group in the popup is
   * Alignment (the first is Field Type).
   */
  async selectAlignment(label) {
    const group = this.overrideDialog.locator(".cf-seg").nth(1);
    await group.getByText(label, { exact: true }).click();
  }

  /** Click "Add Rule" to append a conditional styling rule for the current column. */
  async addConditionalRule() {
    const addBtn = this.overrideDialog
      .locator('[data-test^="o2-format-add-rule-"]')
      .first();
    await addBtn.waitFor({ state: "visible", timeout: 5000 });
    await addBtn.click();
  }

  /**
   * Fill the threshold for the conditional rule at ruleIdx (default operator "<").
   * The threshold OInput carries `o2-format-cond-threshold-<field>-<ruleIdx>`, which
   * OInput forwards to its inner <input> as `...-field`.
   */
  async fillConditionThreshold(ruleIdx, threshold) {
    const thresholdInput = this.overrideDialog
      .locator(
        `[data-test^="o2-format-cond-threshold-"][data-test$="-${ruleIdx}-field"]`
      )
      .first();
    await thresholdInput.waitFor({ state: "visible", timeout: 5000 });
    await thresholdInput.fill(String(threshold));
  }

  /** Set the text/bg color for the conditional rule at ruleIdx (data-test driven). */
  async setConditionRuleColor(ruleIdx, kind, hex) {
    // Exclude the swatch buttons (…-swatch-N) so a rule-N swatch can't be mistaken
    // for the ColorSwatchPicker root, whose data-test ends in the same "-N".
    const wrapper = this.overrideDialog
      .locator(
        `[data-test^="o2-format-cond-${kind}-"][data-test$="-${ruleIdx}"]:not([data-test*="-swatch-"])`
      )
      .first();
    await wrapper.waitFor({ state: "visible", timeout: 5000 });
    const colorInput = wrapper.locator('input[type="color"]');
    await colorInput.evaluate((el, value) => {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        "value"
      ).set;
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, hex);
  }

  /**
   * Open value mapping popup, fill one mapping row, then click Apply.
   * Popup auto-adds one row on open (onMounted).
   * @param {Object} options
   * @param {string} [options.value] - Value to match (type=value row)
   * @param {string} [options.text] - Display text to show
   * @param {boolean} [options.setColor] - Whether to set a background colour (clicks a swatch in the picker)
   */
  async configureValueMapping({ value = "test_value", text = "Mapped!", setColor = true } = {}) {
    const valueMappingBtn = this.page.locator('[data-test="dashboard-addpanel-config-value-mapping-add-btn"]');
    await this.scrollSidebarToElement(valueMappingBtn);
    await valueMappingBtn.click();

    const popup = this.page.locator('[data-test="dashboard-value-mapping-popup"]');
    await popup.waitFor({ state: "visible", timeout: 10000 });

    const valueInput = popup.locator('[data-test="dashboard-addpanel-config-value-mapping-value-input-0"]');
    await valueInput.waitFor({ state: "visible", timeout: 5000 });
    await valueInput.locator('[data-test$="-field"]').fill(value);

    const textInput = popup.locator('[data-test="dashboard-addpanel-config-value-mapping-text-input-0"]');
    await textInput.locator('[data-test$="-field"]').fill(text);

    if (setColor) {
      const bgSwatch = popup.locator(
        '[data-test="dashboard-addpanel-config-value-mapping-bg-color-0-swatch-0"]'
      );
      await bgSwatch.waitFor({ state: "visible", timeout: 5000 });
      await bgSwatch.click();
    }

    // ValueMappingPopUp is now an ODialog — Apply is the primary footer button
    await popup.locator('[data-test="o-dialog-primary-btn"]').click();
    await popup.waitFor({ state: "hidden", timeout: 5000 });
  }

  /**
   * Open value mapping popup and return the popup locator (for external assertions).
   */
  async openValueMappingPopup() {
    const valueMappingBtn = this.page.locator('[data-test="dashboard-addpanel-config-value-mapping-add-btn"]');
    await this.scrollSidebarToElement(valueMappingBtn);
    await valueMappingBtn.click();
    const popup = this.page.locator('[data-test="dashboard-value-mapping-popup"]');
    await popup.waitFor({ state: "visible", timeout: 10000 });
    return popup;
  }

  /**
   * Close value mapping popup via the X button without saving.
   */
  async closeValueMappingPopup() {
    const popup = this.page.locator('[data-test="dashboard-value-mapping-popup"]');
    await popup.locator('[data-test="o-dialog-close-btn"]').click();
    await popup.waitFor({ state: "hidden", timeout: 5000 });
  }

  /**
   * Fill a value-mapping row's value and/or display-text inputs (type=value rows).
   * @param {import('@playwright/test').Locator} popup
   * @param {number} index
   * @param {{value?: string, text?: string}} fields
   */
  async fillValueMappingRow(popup, index, { value, text } = {}) {
    if (value !== undefined) {
      await popup
        .locator(`[data-test="dashboard-addpanel-config-value-mapping-value-input-${index}"]`)
        .locator('[data-test$="-field"]')
        .fill(value);
    }
    if (text !== undefined) {
      await popup
        .locator(`[data-test="dashboard-addpanel-config-value-mapping-text-input-${index}"]`)
        .locator('[data-test$="-field"]')
        .fill(text);
    }
  }

  /** Append a new mapping row via the dialog's "Add New Mapping" (neutral) button. */
  async addValueMappingRow(popup) {
    await popup.locator('[data-test="o-dialog-neutral-btn"]').click();
  }

  /** Remove a mapping row via its per-row delete button (sits outside the row border). */
  async deleteValueMappingRow(popup, index) {
    await popup
      .locator(`[data-test="dashboard-addpanel-config-value-mapping-delete-btn-${index}"]`)
      .click();
  }

  valueMappingRows(popup) {
    return popup.locator(
      '[data-test^="dashboard-addpanel-config-value-mapping-type-select-"]:not([data-test$="-trigger"])'
    );
  }

  /**
   * The inner input for a value-mapping row field, for reading back persisted values.
   * @param {import('@playwright/test').Locator} popup
   * @param {number} index - mapping row index
   * @param {"value"|"text"|"from"|"to"} kind - which field of the row
   */
  valueMappingRowField(popup, index, kind) {
    return popup
      .locator(`[data-test="dashboard-addpanel-config-value-mapping-${kind}-input-${index}"]`)
      .locator('[data-test$="-field"]');
  }

  /** Apply the value-mapping dialog (primary button) and wait for it to close. */
  async applyValueMappingPopup(popup) {
    await popup.locator('[data-test="o-dialog-primary-btn"]').click();
    await popup.waitFor({ state: "hidden", timeout: 5000 });
  }

  /**
   * Select a value-mapping row's type via its OSelect ("Equals"/"Between"/"Matches regex").
   * Options are portaled, so match by label on the page (not scoped to the popup).
   */
  async selectValueMappingType(popup, index, label) {
    const parent = `dashboard-addpanel-config-value-mapping-type-select-${index}`;
    await popup.locator(`[data-test="${parent}-trigger"]`).click();
    await this._clickVirtualOption(parent, label);
  }

  /**
   * Fill a "Between" (range) mapping row: from/to bounds + display text.
   * The row's type must already be set to range (see selectValueMappingType).
   */
  async fillValueMappingRange(popup, index, { from, to, text } = {}) {
    const field = (kind) =>
      popup
        .locator(`[data-test="dashboard-addpanel-config-value-mapping-${kind}-input-${index}"]`)
        .locator('[data-test$="-field"]');
    if (from !== undefined) await field("from").fill(String(from));
    if (to !== undefined) await field("to").fill(String(to));
    if (text !== undefined) await field("text").fill(String(text));
  }

  /**
   * A swatch button inside a mapping row's ColorSwatchPicker.
   * @param {import('@playwright/test').Locator} popup
   * @param {number} index - mapping row index
   * @param {"text-color"|"bg-color"} kind
   * @param {number|"none"} swatch - palette index, or "none" for the clear button
   */
  valueMappingColorSwatch(popup, index, kind, swatch) {
    const suffix = swatch === "none" ? "none" : `swatch-${swatch}`;
    return popup.locator(
      `[data-test="dashboard-addpanel-config-value-mapping-${kind}-${index}-${suffix}"]`
    );
  }

  /** Click a mapping row's text/background colour swatch. Returns the swatch locator. */
  async pickValueMappingColorSwatch(popup, index, kind, swatch) {
    const target = this.valueMappingColorSwatch(popup, index, kind, swatch);
    await target.waitFor({ state: "visible", timeout: 5000 });
    await target.click();
    return target;
  }

  /** Toggle the sparkline enable switch. */
  async enableSparkline() {
    const enableSwitch = this.page.locator('[data-test="dashboard-config-sparkline-enable"]');
    await this.scrollSidebarToElement(enableSwitch);
    await enableSwitch.locator('[data-test$="-btn"]').click();
  }

  /** Read the sparkline enable switch state (aria-checked on the inner button). */
  async isSparklineEnabled() {
    const btn = this.page.locator(
      '[data-test="dashboard-config-sparkline-enable"] [data-test$="-btn"]'
    );
    await btn.waitFor({ state: "visible", timeout: 10000 });
    return (await btn.getAttribute("aria-checked")) === "true";
  }

  /** Select a sparkline chart type by its option label ("Auto (Area)"/"Line"/"Area"/"Bar"). */
  async selectSparklineType(label) {
    const trigger = this.page.locator('[data-test="dashboard-config-sparkline-type-trigger"]');
    await this.scrollSidebarToElement(trigger);
    await trigger.click();
    await this._clickVirtualOption("dashboard-config-sparkline-type", label);
  }

  /** Select a sparkline layout by its option label ("Auto"/"Bottom"/"Background"). */
  async selectSparklineLayout(label) {
    const trigger = this.page.locator('[data-test="dashboard-config-sparkline-layout-trigger"]');
    await this.scrollSidebarToElement(trigger);
    await trigger.click();
    await this._clickVirtualOption("dashboard-config-sparkline-layout", label);
  }

  /** Pick a sparkline colour swatch by index (0..7 are the series palette). Returns the swatch. */
  async pickSparklineColorSwatch(index = 0) {
    const swatch = this.page.locator(
      `[data-test="dashboard-config-sparkline-color-swatch-${index}"]`
    );
    await this.scrollSidebarToElement(swatch);
    await swatch.click();
    return swatch;
  }

  /** Set the sparkline line width (numeric OInput; hidden for Bar type). */
  async setSparklineLineWidth(width) {
    const input = this.page.locator('[data-test="dashboard-config-sparkline-line-width"]');
    await this.scrollSidebarToElement(input);
    await input.locator('[data-test$="-field"]').fill(String(width));
  }

  /** Read the sparkline line width input's current value. */
  async getSparklineLineWidth() {
    const field = this.page.locator(
      '[data-test="dashboard-config-sparkline-line-width"] [data-test$="-field"]'
    );
    await field.waitFor({ state: "visible", timeout: 10000 });
    return field.inputValue();
  }


  // Add and configure override with dynamic column and type
  // Click-hold on the sidebar and scroll down until the Override button is visible
  async scrollDownSidebarUntilOverrideVisible() {
    const sidebar = this.sidebarScrollContainer;
    await sidebar.waitFor({ state: "visible" });

    // Bring sidebar into view and hover so wheel events target it
    await sidebar.scrollIntoViewIfNeeded();
    await sidebar.hover();

    // Press and hold mouse, then wheel scroll in chunks while checking visibility
    await this.page.mouse.down();
    for (let i = 0; i < 12; i++) {
      if (await this.overrideConfig.isVisible().catch(() => false)) break;
      await this.page.mouse.wheel(0, 900);
    }
    await this.page.mouse.up();

    // If still not visible, do a final programmatic scroll as a safe fallback
    if (!(await this.overrideConfig.isVisible().catch(() => false))) {
      await this.page.evaluate((selector) => {
        const el = document.querySelector(selector);
        if (el) el.scrollTop = el.scrollHeight;
      }, '[data-test="panel-sidebar-content"]');
    }

    // Ensure the button is actually visible before proceeding
    // First wait for it to be attached
    await this.overrideConfig.waitFor({ state: "attached", timeout: 20000 });

    // Try to scroll it into view with timeout handling
    try {
      await this.overrideConfig.scrollIntoViewIfNeeded({ timeout: 10000 });
    } catch (e) {
      // If scrollIntoView fails, try programmatic scroll one more time
      await this.page.evaluate(() => {
        const button = document.querySelector('[data-test="dashboard-addpanel-config-override-config-add-btn"]');
        if (button) {
          button.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    }

    // Finally wait for it to be visible
    await this.overrideConfig.waitFor({ state: "visible", timeout: 10000 });
  }
  //Metric Text
  //BG color
  async selectBGColor(color) {
    const trigger = this.page.locator('[data-test="dashboard-config-color-mode-trigger"]');
    const option = this.page.locator(
      `[data-test="dashboard-config-color-mode-option"][data-test-label="${color}"]`
    );
    await trigger.waitFor({ state: "visible" });
    await trigger.scrollIntoViewIfNeeded();
    // The sidebar closes open dropdowns on scroll, and a scroll event fires a frame later, after a same-frame click opened the list.
    await this.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(async () => {
      if ((await trigger.getAttribute("aria-expanded")) !== "true") {
        await trigger.click();
      }
      await option.waitFor({ state: "visible", timeout: 2000 });
    }).toPass({ timeout: 15000, intervals: [500, 1000, 2000] });
    await option.click();
  }

  //Guage chart configs
  async selectGuageMin(min) {
    await this.gaugeMin.waitFor({ state: "visible" });
    await this.gaugeMin.locator('[data-test$="-field"]').fill(min);
  }
  //Guage Max
  async selectGuageMax(max) {
    await this.gaugeMax.waitFor({ state: "visible" });
    await this.gaugeMax.locator('[data-test$="-field"]').fill(max);
  }

  async selectGaugeRangeMode(label) {
    await this.selectConfigOption("dashboard-config-gauge-range-mode", label);
  }

  //Bar gauge configs
  async selectBarGaugeRangeMode(label) {
    await this.selectConfigOption("dashboard-config-bar-gauge-range-mode", label);
  }

  async selectBarGaugeMode(label) {
    await this.selectConfigOption("dashboard-config-bar_gauge_mode", label);
  }

  async selectBarGaugeOrientation(label) {
    await this.selectConfigOption("dashboard-config-bar_gauge_orientation", label);
  }

  // ========== State timeline ==========

  async selectStateTimelineDisplay(label) {
    await this.selectConfigOption(this.stateTimelineDisplayId, label);
  }

  async selectStateTimelineRowSort(label) {
    await this.selectConfigOption(this.stateTimelineRowSortId, label);
  }

  async selectStateTimelineTooltipMode(label) {
    await this.selectConfigOption(this.stateTimelineTooltipModeId, label);
  }

  async getStateTimelineDisplayOptionLabels() {
    return this.getConfigSelectOptionLabels(this.stateTimelineDisplayId);
  }

  async getStateTimelineRowSortOptionLabels() {
    return this.getConfigSelectOptionLabels(this.stateTimelineRowSortId);
  }

  async getStateTimelineTooltipModeOptionLabels() {
    return this.getConfigSelectOptionLabels(this.stateTimelineTooltipModeId);
  }

  async selectStateValueAlign(label, value) {
    await this.scrollSidebarToElement(this.stateValueAlign);
    await this._clickVirtualOption(this.stateValueAlignId, label);
    await expect(this.stateValueAlign).toHaveAttribute("data-test-selected-value", value);
  }

  /** Assert the state text alignment's committed value, retrying while a reopened panel hydrates. */
  async expectStateValueAlign(value) {
    await this.scrollSidebarToElement(this.stateValueAlign);
    await expect(this.stateValueAlign).toHaveAttribute("data-test-selected-value", value, { timeout: 15000 });
  }

  /** Labels of the state text alignment items; the Default item names the mode's fallback. */
  async getStateValueAlignOptionLabels() {
    await this.scrollSidebarToElement(this.stateValueAlign);
    await this.stateValueAlignOptions.first().waitFor({ state: "visible", timeout: 10000 });
    return this.stateValueAlignOptions.evaluateAll((els) => els.map((el) => el.getAttribute("data-test-label")));
  }

  hostmapToggle(control) {
    const id = this.hostmapToggleIds[control];
    if (!id) throw new Error(`Unknown host map control: ${control}`);
    return this.hostmapToggleLocator(id);
  }

  async selectHostmapOption(control, label, value) {
    const toggle = this.hostmapToggle(control);
    await this.scrollSidebarToElement(toggle);
    await this._clickVirtualOption(this.hostmapToggleIds[control], label);
    await expect(toggle).toHaveAttribute("data-test-selected-value", value);
  }

  /** Assert a host map toggle's committed value, retrying while a reopened panel hydrates. */
  async expectHostmapOption(control, value) {
    const toggle = this.hostmapToggle(control);
    await this.scrollSidebarToElement(toggle);
    await expect(toggle).toHaveAttribute("data-test-selected-value", value, { timeout: 15000 });
  }

  async getHostmapOptionLabels(control) {
    const toggle = this.hostmapToggle(control);
    const options = this.hostmapToggleOptions(this.hostmapToggleIds[control]);
    await this.scrollSidebarToElement(toggle);
    await options.first().waitFor({ state: "visible", timeout: 10000 });
    return options.evaluateAll((els) => els.map((el) => el.getAttribute("data-test-label")));
  }

  /** Assert a config OSelect's committed value, retrying while a reopened panel hydrates. */
  async expectConfigSelectValue(trigger, value) {
    await this.scrollSidebarToElement(trigger);
    await expect(trigger).toHaveAttribute("data-test-selected-value", value, { timeout: 15000 });
  }

  /** Labels of an OSelect's options, read from the open popover and then closed again. */
  async getConfigSelectOptionLabels(baseTestId) {
    await this.openConfigSelect(baseTestId);
    const options = this.page.locator(`[data-test="${baseTestId}-option"]`);
    await options.first().waitFor({ state: "visible", timeout: 5000 });
    const labels = await options.evaluateAll((els) => els.map((el) => el.getAttribute("data-test-label")));
    await this.page.keyboard.press("Escape");
    await expect(this.page.locator(`[data-test="${baseTestId}-trigger"]`)).not.toHaveAttribute("data-state", "open");
    return labels;
  }

  // Get connect null values toggle state
  async getConnectNullValuesState() {
    await this.connectNullValuesToggle.waitFor({ state: "visible", timeout: 10000 });
    // OSwitch inner <button> carries data-test="{parentDataTest}-btn" and aria-checked
    const ariaChecked = await this.connectNullValuesToggle
      .locator('[data-test$="-btn"]')
      .getAttribute("aria-checked");
    return ariaChecked === "true";
  }

  // Verify connect null values toggle state
  async verifyConnectNullValuesToggle(expectedState = true) {
    const isChecked = await this.getConnectNullValuesState();

    if (expectedState !== isChecked) {
      throw new Error(
        `Expected connect null values to be ${expectedState} but actual state is ${isChecked}`
      );
    }

    return isChecked;
  }

  /**
   * Drive an OSwitch config toggle to `desired` and prove it got there.
   *
   * A bare `toggle.click()` is not enough in the config sidebar: the toggle is
   * inside an OCollapsible that is still running its open animation right after
   * expandAllConfigSections(), so a click can land while the row is moving and
   * either miss or be swallowed. Nothing surfaces at that point — the test only
   * fails much later, at the post-save persistence assertion, pointing at the
   * wrong step.
   *
   * Read the state first and click only when it actually needs to change, so the
   * helper is idempotent and safe to retry; then assert on the OSwitch's own
   * `aria-checked` (an expect, so it retries while Vue commits the update).
   *
   * @param {import('@playwright/test').Locator} toggleLocator - the OSwitch wrapper
   * @param {boolean} [desired=true]
   */
  async setConfigToggle(toggleLocator, desired = true) {
    const button = toggleLocator.locator('[data-test$="-btn"]');
    const want = desired ? "true" : "false";

    await expect(async () => {
      await this.scrollSidebarToElement(toggleLocator);
      await button.waitFor({ state: "visible", timeout: 10000 });
      if ((await button.getAttribute("aria-checked")) !== want) {
        await button.click();
      }
      await expect(button).toHaveAttribute("aria-checked", want, { timeout: 5000 });
    }).toPass({ timeout: 30000, intervals: [300, 700, 1500] });
  }

  /**
   * Assert a config toggle's persisted state, retrying while the reopened panel
   * hydrates. The raw `getAttribute` this replaces resolved on the FIRST poll,
   * so a config sidebar that had not yet applied the saved value read as the
   * component default and failed a correct panel.
   *
   * @param {import('@playwright/test').Locator} toggleLocator - the OSwitch wrapper
   * @param {boolean} [expected=true]
   */
  async expectConfigToggle(toggleLocator, expected = true) {
    await this.scrollSidebarToElement(toggleLocator);
    await expect(toggleLocator.locator('[data-test$="-btn"]')).toHaveAttribute(
      "aria-checked",
      expected ? "true" : "false",
      { timeout: 15000 }
    );
  }

  /**
   * Open an OSelect in the config sidebar and wait until its popover is really open.
   *
   * Two failure modes this closes over a bare `wrapper.click()`:
   *  - `disabled` lives on the inner trigger <button>, never on the `data-test`
   *    wrapper <div>, so clicking the wrapper skips Playwright's enabled check
   *    and can fire at a disabled control, which the browser silently drops;
   *  - the sidebar's collapsible animations move the trigger, and OSelect closes
   *    its popover when an ancestor scrolls — so a click that did open the list
   *    can have it dismissed again before the option is clicked.
   *
   * @param {string} baseTestId - e.g. "dashboard-config-aggregation"
   */
  async openConfigSelect(baseTestId) {
    const trigger = this.page.locator(`[data-test="${baseTestId}-trigger"]`);
    await this.scrollSidebarToElement(trigger);
    await expect(trigger).toBeEnabled({ timeout: 15000 });

    await expect(async () => {
      if ((await trigger.getAttribute("data-state")) !== "open") {
        await trigger.click();
      }
      await expect(trigger).toHaveAttribute("data-state", "open", { timeout: 2000 });
    }).toPass({ timeout: 20000, intervals: [200, 500, 1000] });
  }

  /**
   * Open a config OSelect and pick an option by its label, confirming the popover
   * closed so the caller can click Apply without the list intercepting the click.
   *
   * @param {string} baseTestId - e.g. "dashboard-config-aggregation"
   * @param {string} label - full option label, e.g. "Max (maximum value)"
   */
  async selectConfigOption(baseTestId, label) {
    const trigger = this.page.locator(`[data-test="${baseTestId}-trigger"]`);
    const option = this.page.locator(
      `[data-test="${baseTestId}-option"][data-test-label="${label}"]`
    );

    await expect(async () => {
      await this.openConfigSelect(baseTestId);
      await option.waitFor({ state: "visible", timeout: 5000 });
      await option.click();
      await expect(trigger).not.toHaveAttribute("data-state", "open", { timeout: 5000 });
    }).toPass({ timeout: 30000, intervals: [300, 700, 1500] });
  }

  // ========== Time Shift (Compare Against / Multi-Window) ==========

  /**
   * Scroll sidebar until target element is visible and centered in the sidebar viewport.
   * Centering ensures OSelect popups have enough space to open without being clipped.
   * @param {import('@playwright/test').Locator} targetLocator - Element to scroll to
   */
  async scrollSidebarToElement(targetLocator) {
    const sidebar = this.sidebarScrollContainer;
    await sidebar.waitFor({ state: "visible" });

    // Always use scrollIntoView with block:'center' so the element is in the middle
    // of the sidebar viewport, not at the edge — critical for OSelect popups.
    await targetLocator.evaluate(el => {
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
    }).catch(() => {
      // If scrollIntoView fails (element detached), fall back to wheel scroll
    });

    // Wheel-scroll fallback if element is still not visible
    const sidebar2 = this.sidebarScrollContainer;
    await sidebar2.hover();
    for (let i = 0; i < 15; i++) {
      if (await targetLocator.isVisible().catch(() => false)) break;
      await this.page.mouse.wheel(0, 300);
    }

    await targetLocator.waitFor({ state: "visible", timeout: 15000 });
  }

  /**
   * Add a time shift entry (Compare Against) with default 15m offset
   * Opens config sidebar first if needed
   */
  async addTimeShift() {
    await this.scrollSidebarToElement(this.timeShiftAddBtn);
    await this.timeShiftAddBtn.click();
  }

  /**
   * Remove a time shift entry at the given index
   * @param {number} index - Index of the time shift to remove (0-based)
   */
  async removeTimeShift(index = 0) {
    const removeBtn = this.page.locator(
      `[data-test="dashboard-addpanel-config-time-shift-remove-${index}"]`
    );
    await removeBtn.waitFor({ state: "visible" });
    await removeBtn.click();
  }

  /** The offset picker trigger of added time-shift row `index` (the 0m reference row has none). */
  timeShiftPickerTrigger(index = 0) {
    return this.page
      .locator(`[data-test="dashboard-addpanel-config-time-shift-remove-${index}"]`)
      .locator("xpath=..")
      .locator('[data-test="date-time-btn"]');
  }

  async openTimeShiftPicker(index = 0) {
    await this.timeShiftPickerTrigger(index).click();
  }

  /** A relative-offset cell in the open picker, e.g. (1, "d") for "1 day". */
  timeShiftOffsetOption(amount, unit) {
    return this.page.locator(`[data-test="date-time-relative-${amount}-${unit}-btn"]:visible`);
  }

  /** Set time-shift row `index` to a relative offset such as (1, "d"), then close the picker. */
  async setTimeShiftOffset(index, amount, unit) {
    await this.openTimeShiftPicker(index);
    const option = this.timeShiftOffsetOption(amount, unit);
    await option.click();
    // The picker stays open after a pick.
    await this.page.keyboard.press("Escape");
    await option.waitFor({ state: "hidden" });
    await expect(this.timeShiftPickerTrigger(index)).toContainText(new RegExp(`\\b${amount}\\b`));
  }

  // ========== Color By Series ==========

  /**
   * Open the Color By Series popup dialog
   */
  async openColorBySeries() {
    await this.scrollSidebarToElement(this.colorBySeriesBtn);
    await this.colorBySeriesBtn.click();
    await this.colorBySeriesPopup.waitFor({ state: "visible", timeout: 10000 });
  }

  /**
   * Returns the option locators for a color-by-series row's combobox.
   * OCombobox uses ComboboxPortal — options render at document root, outside the
   * popup — so this must be a page-level locator, not a colorBySeriesPopup-scoped one.
   * @param {number} rowIndex - Row index in the color-by-series popup (0-based)
   */
  colorBySeriesOptions(rowIndex = 0) {
    return this.page.locator(
      `[data-test="dashboard-addpanel-config-color-by-series-series-select-${rowIndex}-option"]`
    );
  }

  /** Returns the combobox input locator for a color-by-series row. */
  colorBySeriesSeriesInput(rowIndex = 0) {
    return this.colorBySeriesPopup.locator(
      `[data-test="dashboard-addpanel-config-color-by-series-series-select-${rowIndex}-input"]`
    );
  }

  /**
   * Open a row's series dropdown and return every option label, then close it again.
   * Lets a test assert on which series the chart is actually offering (e.g. that a
   * time-shift comparison series exists) without reaching for raw locators.
   * @param {number} rowIndex - Row index (0-based)
   * @returns {Promise<string[]>} The option labels
   */
  async getColorBySeriesOptionLabels(rowIndex = 0) {
    const comboboxInput = this.colorBySeriesSeriesInput(rowIndex);
    await comboboxInput.waitFor({ state: "visible", timeout: 10000 });
    await comboboxInput.click();

    const optionLocators = this.colorBySeriesOptions(rowIndex);
    await optionLocators
      .first()
      .waitFor({ state: "visible", timeout: 10000 })
      .catch(() => {});

    const labels = await optionLocators.evaluateAll((els) =>
      els.map((el) => (el.getAttribute("data-test-label") || el.textContent || "").trim())
    );
    // Close the portal without picking anything, so the caller can re-open it.
    await this.page.keyboard.press("Escape");
    return labels;
  }

  /** Returns the currently committed series name for a color-by-series row. */
  async getColorBySeriesRowValue(rowIndex = 0) {
    return this.colorBySeriesSeriesInput(rowIndex).inputValue();
  }

  /** Returns the currently committed colour (hex string) for a color-by-series row. */
  async getColorBySeriesRowColor(rowIndex = 0) {
    const colorSection = this.colorBySeriesPopup.locator(
      `[data-test="dashboard-addpanel-config-color-by-series-color-section-${rowIndex}"]`
    );
    await colorSection.waitFor({ state: "visible", timeout: 5000 });
    return colorSection.locator("input").first().inputValue();
  }

  /**
   * Select a series from the autocomplete dropdown at the given row index.
   * Can select by index or by matching text (e.g., "ago" to find comparison series).
   *
   * `matchText` is strict: if no option contains it, this throws and lists what was
   * on offer. It used to fall back to the first/last option, which silently turned
   * "colour the comparison series" into "colour whatever series happened to exist"
   * — a test that passed without exercising the behaviour it named.
   *
   * @param {number} rowIndex - Row index in the color-by-series popup (0-based)
   * @param {Object} options - Selection options
   * @param {number} [options.optionIndex] - Which option to select by index (0-based)
   * @param {string} [options.matchText] - Text the option must contain (e.g. "15 Minutes ago")
   * @returns {string} The selected series name
   */
  async selectColorBySeriesOption(rowIndex = 0, { optionIndex, matchText } = {}) {
    const comboboxInput = this.colorBySeriesSeriesInput(rowIndex);
    await comboboxInput.waitFor({ state: "visible", timeout: 10000 });
    await comboboxInput.click();

    const optionLocators = this.colorBySeriesOptions(rowIndex);
    await optionLocators.first().waitFor({ state: "visible", timeout: 10000 });

    let targetOption;

    if (matchText) {
      const labels = await optionLocators.evaluateAll((els) =>
        els.map((el) => (el.getAttribute("data-test-label") || el.textContent || "").trim())
      );
      const index = labels.findIndex((label) => label.includes(matchText));
      if (index === -1) {
        throw new Error(
          `No color-by-series option matching "${matchText}" in row ${rowIndex}. ` +
            `Available options: ${JSON.stringify(labels)}`
        );
      }
      targetOption = optionLocators.nth(index);
    } else {
      targetOption = optionLocators.nth(optionIndex ?? 0);
    }

    const seriesName = await targetOption.getAttribute("data-test-label");
    await targetOption.click();

    return seriesName?.trim() || "";
  }

  /**
   * Set a color for a series row in the Color By Series popup
   * @param {number} rowIndex - Row index (0-based)
   * @param {string} color - Hex color value (e.g., "#FF0000")
   */
  async setColorForSeriesRow(rowIndex = 0, color = "#5960b2") {
    // Click "Set color" button if the color picker is not yet initialized
    const setColorBtn = this.colorBySeriesPopup.locator(`[data-test="dashboard-addpanel-config-color-by-series-set-color-btn-${rowIndex}"]`);
    if (await setColorBtn.isVisible().catch(() => false)) {
      await setColorBtn.click();
      await setColorBtn.waitFor({ state: "hidden", timeout: 5000 });
    }

    // Strategy 1: Set color via Vue's reactive data (setupState).
    // __vueParentComponent is only available in Vue dev builds; in production builds
    // this property is stripped. We try this first and fall back to native input events.
    const result = await this.page.evaluate(
      ({ color, rowIndex }) => {
        const popup = document.querySelector(
          '[data-test="dashboard-color-by-series-popup"]'
        );
        if (!popup) return { success: false, reason: "popup not found" };

        // Strategy 1: Vue setupState (dev builds only)
        if (popup.__vueParentComponent) {
          console.warn("[test] setColorForSeriesRow: using __vueParentComponent (dev build detected)");
          const vpc = popup.__vueParentComponent;
          const series = vpc.setupState?.editColorBySeries;
          if (Array.isArray(series) && series.length > rowIndex) {
            series[rowIndex].color = color;
            return { success: true, method: "vue-setupState", color: series[rowIndex].color };
          }
        } else {
          console.warn("[test] setColorForSeriesRow: __vueParentComponent not found (prod build), using native input fallback");
        }

        // Strategy 2: Native input events fallback (works in prod builds)
        // Find the color input scoped to the specific row's color section
        const colorSection = popup.querySelector(`[data-test="dashboard-addpanel-config-color-by-series-color-section-${rowIndex}"]`);
        const input = colorSection ? colorSection.querySelector('input') : null;
        if (input) {
          const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype, "value"
          ).set;
          nativeInputValueSetter.call(input, color);
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
          return { success: true, method: "native-input", color };
        }

        return { success: false, reason: "no vue component or input found" };
      },
      { color, rowIndex }
    );

    if (!result.success) {
      throw new Error(`Failed to set color: ${result.reason}`);
    }
  }

  /**
   * Add a new color row in the Color By Series popup
   */
  async addColorBySeriesRow() {
    await this.colorBySeriesAddColorBtn.click();
  }

  /**
   * Save the Color By Series configuration
   */
  async saveColorBySeries() {
    await this.colorBySeriesSaveBtn.click();
    await this.colorBySeriesPopup.waitFor({ state: "hidden", timeout: 10000 });
  }

  /**
   * Close the Color By Series popup without saving
   */
  async cancelColorBySeries() {
    await this.colorBySeriesCancelBtn.click();
    await this.colorBySeriesPopup.waitFor({ state: "hidden", timeout: 10000 });
  }

  // ========== Column Order Popup (PromQL Aggregate / Expanded Time series mode) ==========

  /** Returns the locator for the column row at the given index in the column order popup. */
  columnOrderRow(index) {
    return this.page.locator(`[data-test="column-order-row-${index}"]`);
  }

  /** Returns the locator for the move-up button for the column at the given index. */
  columnOrderMoveUpBtn(index) {
    return this.page.locator(`[data-test="column-order-move-up-${index}"]`);
  }

  /** Returns the locator for the move-down button for the column at the given index. */
  columnOrderMoveDownBtn(index) {
    return this.page.locator(`[data-test="column-order-move-down-${index}"]`);
  }

  /** Returns the locator for the drag handle at the given index. */
  columnOrderDragHandle(index) {
    return this.page.locator(`[data-test="column-order-drag-handle-${index}"]`);
  }

  /** Returns the locator for the column-name element inside the row at the given index. */
  columnOrderColumnNameEl(index) {
    return this.columnOrderRow(index).locator('[data-test="dashboard-column-order-column-name"]');
  }

  /** Returns the locator for the column-number element inside the row at the given index. */
  columnOrderColumnNumberEl(index) {
    return this.columnOrderRow(index).locator('[data-test="dashboard-column-order-column-number"]');
  }

  /** Opens the column order dialog via the "Configure Column Order" button in the config sidebar. */
  async openColumnOrderDialog() {
    await this.scrollSidebarToElement(this.columnOrderBtn);
    await this.columnOrderBtn.click();
    await this.columnOrderDialog.waitFor({ state: 'visible', timeout: 5000 });
  }

  /**
   * Returns the column NAME text (not row number or icons) of the row at the given index.
   * Targets the `dashboard-column-order-column-name` data-test div inside the row.
   */
  async getColumnName(index) {
    const nameEl = this.columnOrderColumnNameEl(index);
    await nameEl.waitFor({ state: 'visible', timeout: 5000 });
    return (await nameEl.textContent() || '').trim();
  }

  /** Returns the column number text (e.g. "1.") for the row at the given index. */
  async getColumnNumber(index) {
    const numEl = this.columnOrderColumnNumberEl(index);
    await numEl.waitFor({ state: 'visible', timeout: 5000 });
    return (await numEl.textContent() || '').trim();
  }

  /** Returns the number of column-order rows currently in the popup. */
  async getColumnOrderRowCount() {
    return await this.columnOrderRows.count();
  }

  /**
   * Dispatch a click via native DOM event so the OTooltip's hover-on-trigger
   * subtree (which intercepts pointer events after a prior click) cannot block
   * the action. Works because OButton listens to @click, not pointerdown.
   */
  async _dispatchClickOnLocator(locator) {
    await locator.evaluate((el) => {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
  }

  /** Clicks the move-down button for the column at the given index. */
  async moveColumnDown(index) {
    const btn = this.columnOrderMoveDownBtn(index);
    await btn.waitFor({ state: 'visible', timeout: 5000 });
    await this._dispatchClickOnLocator(btn);
  }

  /** Clicks the move-up button for the column at the given index. */
  async moveColumnUp(index) {
    const btn = this.columnOrderMoveUpBtn(index);
    await btn.waitFor({ state: 'visible', timeout: 5000 });
    await this._dispatchClickOnLocator(btn);
  }

  /** Saves the column order and waits for the dialog to close. */
  async saveColumnOrder() {
    await this.columnOrderDialogPrimaryBtn.click();
    await this.columnOrderDialog.waitFor({ state: 'hidden', timeout: 5000 });
  }

  /** Cancels the column order dialog without saving. */
  async cancelColumnOrder() {
    await this.columnOrderDialogSecondaryBtn.click();
    await this.columnOrderDialog.waitFor({ state: 'hidden', timeout: 5000 });
  }

  /** Closes the column order dialog via the × close button (treated as cancel). */
  async closeColumnOrderViaCloseIcon() {
    await this.columnOrderDialogCloseBtn.click();
    await this.columnOrderDialog.waitFor({ state: 'hidden', timeout: 5000 });
  }

  /**
   * Delete a color-by-series row at the given index
   * @param {number} index - Row index (0-based)
   */
  async deleteColorBySeriesRow(index = 0) {
    const deleteBtn = this.page.locator(
      `[data-test="dashboard-addpanel-config-color-by-series-delete-btn-${index}"]`
    );
    await deleteBtn.waitFor({ state: "visible" });
    await deleteBtn.click();
  }

  /**
   * Configure a complete color-by-series entry: select series and set color.
   * Can select by index or by matching text.
   * @param {Object} options - Configuration options
   * @param {number} [options.rowIndex=0] - Row index (0-based)
   * @param {number} [options.optionIndex] - Which series option to select by index (0-based)
   * @param {string} [options.matchText] - Text to match in the series option (e.g., "ago")
   * @param {string} [options.color="#FF0000"] - Hex color value
   * @returns {string} The selected series name
   */
  async configureColorBySeries({ rowIndex = 0, optionIndex, matchText, color = "#FF0000" } = {}) {
    const seriesName = await this.selectColorBySeriesOption(rowIndex, { optionIndex, matchText });
    await this.setColorForSeriesRow(rowIndex, color);
    return seriesName;
  }

  // ========== Pivot Table Configs ==========

  /**
   * Toggle show row totals for pivot table
   */
  async togglePivotRowTotals() {
    // Click the inner toggle button directly — the label slot contains an OButton
    // with @click.stop that would block propagation if the wrapper center lands on it.
    const innerBtn = this.pivotRowTotals.locator('[data-test$="-btn"]');
    await innerBtn.waitFor({ state: "visible" });
    await innerBtn.click();
  }

  /**
   * Toggle show column totals for pivot table
   */
  async togglePivotColTotals() {
    // Click the inner toggle button directly — same @click.stop concern as row totals.
    const innerBtn = this.pivotColTotals.locator('[data-test$="-btn"]');
    await innerBtn.waitFor({ state: "visible" });
    await innerBtn.click();
  }

  /**
   * Toggle sticky column totals for pivot table
   * (only visible when row totals is enabled)
   */
  async togglePivotStickyColTotals() {
    const innerBtn = this.pivotStickyColTotals.locator('[data-test$="-btn"]');
    await innerBtn.waitFor({ state: "visible" });
    await innerBtn.click();
  }

  /**
   * Toggle sticky row totals for pivot table
   * (only visible when column totals is enabled)
   */
  async togglePivotStickyRowTotals() {
    const innerBtn = this.pivotStickyRowTotals.locator('[data-test$="-btn"]');
    await innerBtn.waitFor({ state: "visible" });
    await innerBtn.click();
  }

  /**
   * Get the checked state of an OSwitch toggle.
   * OSwitch renders aria-checked on the inner <button role="switch">, NOT on the
   * wrapper div that carries the data-test attribute. Query the inner [data-state]
   * button to determine the current state.
   * @param {import('@playwright/test').Locator} toggleLocator - locator for the OSwitch wrapper
   * @returns {Promise<boolean>}
   */
  async getToggleState(toggleLocator) {
    await toggleLocator.waitFor({ state: "visible", timeout: 10000 });
    // OSwitch inner <button> carries data-test="{parentDataTest}-btn" and data-state="checked|unchecked"
    const innerBtn = toggleLocator.locator('[data-test$="-btn"]');
    const dataState = await innerBtn.getAttribute('data-state');
    return dataState === 'checked';
  }

  // ========== Pagination Configs ==========

  /**
   * Toggle the pagination switch in the config panel.
   */
  async togglePagination() {
    await this.paginationToggle.waitFor({ state: "visible", timeout: 30000 });
    // The toggle lives near the bottom of the collapsible "Table" config section,
    // so on a short viewport it can sit outside the scrolled config pane right
    // after the panel opens. Bring it into view before clicking — a bare click on
    // an off-screen target burns the whole action timeout waiting for stability.
    await this.paginationToggle.scrollIntoViewIfNeeded().catch(() => {});
    await this.paginationToggle.click();
  }

  /**
   * Returns true if pagination is currently enabled.
   * @returns {Promise<boolean>}
   */
  async isPaginationEnabled() {
    return this.getToggleState(this.paginationToggle);
  }

  /**
   * Turn pagination on, tolerating a default that already has it enabled.
   * @returns {Promise<void>}
   */
  async enablePagination() {
    if (await this.isPaginationEnabled()) return;
    await this.togglePagination();
    await this.rowsPerPageWrapper.waitFor({ state: "visible", timeout: 10000 });
  }

  /**
   * Returns the rows-per-page minimum, or null when the control declares none.
   * @returns {Promise<string|null>}
   */
  async getRowsPerPageMin() {
    // OInput only puts `min` on the inner field when it declares it as a prop;
    // otherwise the attribute falls through to the wrapper div. Check both.
    const fieldMin = await this.rowsPerPageField.getAttribute("min");
    return fieldMin ?? (await this.rowsPerPageWrapper.getAttribute("min"));
  }

  /**
   * Set the rows-per-page value.
   * Targets the inner OInput field (not the wrapper div).
   * @param {string|number} value
   */
  async setRowsPerPage(value) {
    await this.rowsPerPageWrapper.waitFor({ state: "visible" });
    await this.rowsPerPageField.click();
    await this.rowsPerPageField.fill(String(value));
  }

  /**
   * Waits for the table footer to read "{start}-{end} of {total}" and returns the parsed numbers.
   * @returns {Promise<{start: number, end: number, total: number, text: string}>}
   */
  async expectRowCountRange({ timeout = 15000 } = {}) {
    await expect(this.tableRowCount).toHaveText(ROW_COUNT_RANGE, { timeout });
    const text = (await this.tableRowCount.textContent()).trim();
    const [, start, end, total] = text.match(ROW_COUNT_RANGE);
    return { start: Number(start), end: Number(end), total: Number(total), text };
  }

  /**
   * Turns to the next table page and waits until the footer starts at `expectedStart`.
   * @param {number} expectedStart
   */
  async goToNextTablePage(expectedStart) {
    await expect(this.tablePaginationNextPage).toBeVisible();
    await this.tablePaginationNextPage.click();
    await expect(this.tableRowCount).toHaveText(new RegExp(`^\\s*${expectedStart}-`));
  }

  /**
   * Returns the current value in the rows-per-page input.
   * @returns {Promise<string>}
   */
  async getRowsPerPageValue() {
    return await this.rowsPerPageField.inputValue();
  }

  /**
   * Returns true if the transpose toggle inner button is disabled.
   * @returns {Promise<boolean>}
   */
  async isTransposeDisabled() {
    const innerBtn = this.transpose.locator('[data-test$="-btn"]');
    return await innerBtn.isDisabled();
  }

  /**
   * Returns true if the dynamic columns toggle inner button is disabled.
   * @returns {Promise<boolean>}
   */
  async isDynamicColumnsDisabled() {
    const innerBtn = this.dynamicColumn.locator('[data-test$="-btn"]');
    return await innerBtn.isDisabled();
  }

  /**
   * Returns true if pivot row totals is currently enabled.
   * @returns {Promise<boolean>}
   */
  async isPivotRowTotalsEnabled() {
    return this.getToggleState(this.pivotRowTotals);
  }

  /**
   * Returns true if pivot column totals is currently enabled.
   * @returns {Promise<boolean>}
   */
  async isPivotColTotalsEnabled() {
    return this.getToggleState(this.pivotColTotals);
  }

  // ========== Parameterized locator getters for the config-* spec suite ==========

  /** Legend type (Scroll/Plain) OSelect option by label. */
  getLegendsScrollableOption(label) {
    return this.page.locator(
      `[data-test="dashboard-config-legends-scrollable-option"][data-test-label="${label}"]`
    );
  }

  /** Map type OSelect option by label (shared: geomap-maps + PromQL maps). */
  getMapTypeOption(label) {
    return this.page.locator(
      `[data-test="dashboard-config-map-type-option"][data-test-label="${label}"]`
    );
  }

  /** PromQL aggregation OSelect option by full label (e.g. "Max (maximum value)"). */
  getAggregationOption(label) {
    return this.page.locator(
      `[data-test="dashboard-config-aggregation-option"][data-test-label="${label}"]`
    );
  }

  /** PromQL table-mode OSelect option by label (e.g. "Aggregate"). */
  getPromqlTableModeOption(label) {
    return this.page.locator(
      `[data-test="dashboard-config-promql-table-mode-option"][data-test-label="${label}"]`
    );
  }

  /** PromQL table-aggregations OSelect option by label. */
  getTableAggregationsOption(label) {
    return this.page.locator(
      `[data-test="dashboard-config-table-aggregations-option"][data-test-label="${label}"]`
    );
  }

  /** Config-panel per-query tab by index (multi-query PromQL). */
  getConfigQueryTab(index) {
    return this.page.locator(`[data-test="dashboard-config-query-tab-${index}"]`);
  }

  // ---- Mark line rows (index-based) ----

  /** Mark line type OSelect wrapper for row `index`. */
  getMarklineTypeSelect(index) {
    return this.page.locator(`[data-test="dashboard-config-markline-type-${index}"]`);
  }

  /** Mark line type OSelect trigger for row `index` (carries data-test-selected-value). */
  getMarklineTypeTrigger(index) {
    return this.page.locator(`[data-test="dashboard-config-markline-type-${index}-trigger"]`);
  }

  /** Mark line type OSelect option by label for row `index`. */
  getMarklineTypeOption(index, label) {
    return this.page.locator(
      `[data-test="dashboard-config-markline-type-${index}-option"][data-test-label="${label}"]`
    );
  }

  /**
   * Set the mark line type for row `index` and prove the row actually changed.
   *
   * Each row's OSelect follows the standard `-trigger` / `-option` shape, so this
   * is selectConfigOption plus a per-row confirmation. Asserting on the trigger's
   * `data-test-selected-label` replaces the old
   * `getMarklineTypeOption(...).waitFor({state:"hidden"}).catch(() => {})`, which
   * swallowed its own failure: a dropdown that never closed left the next fill()
   * landing on the open option list, and the value-input visibility assertion that
   * follows a type change could resolve before the v-if had been re-evaluated.
   *
   * @param {number} index - mark line row
   * @param {string} label - option label, e.g. "Average" / "Y-Axis" / "Max"
   */
  async selectMarklineType(index, label) {
    await this.selectConfigOption(`dashboard-config-markline-type-${index}`, label);
    await expect(this.getMarklineTypeTrigger(index)).toHaveAttribute(
      "data-test-selected-label",
      label,
      { timeout: 10000 }
    );
  }

  /**
   * Fill a mark line row's name field and confirm the value stuck, so a fill that
   * raced a re-render fails here rather than at a much later persistence check.
   */
  async setMarklineName(index, value) {
    const field = this.getMarklineName(index).locator('[data-test$="-field"]');
    await this.scrollSidebarToElement(field);
    await field.fill(value);
    await expect(field).toHaveValue(value, { timeout: 5000 });
  }

  /** Mark line value input wrapper for row `index`. */
  getMarklineValue(index) {
    return this.page.locator(`[data-test="dashboard-config-markline-value-${index}"]`);
  }

  /** Mark line name input wrapper for row `index`. */
  getMarklineName(index) {
    return this.page.locator(`[data-test="dashboard-config-markline-name-${index}"]`);
  }

  /** Mark line per-row remove button for row `index`. */
  getMarklineRemoveBtn(index) {
    return this.page.locator(`[data-test="dashboard-addpanel-config-markline-remove-${index}"]`);
  }

  /**
   * Hover the Drilldown section's info icon and return its tooltip.
   *
   * PanelEditor.vue mounts ConfigPanel in two layout branches, so the icon matches
   * 2 nodes and the dormant one is parked OFF-VIEWPORT rather than hidden — it
   * satisfies `visible=true` yet hover never reaches it ("element is outside of the
   * viewport", retried to timeout). Probing each copy and keeping the one that
   * actually opens the bubble is the only reliable discriminator.
   */
  async hoverDrilldownInfoForTooltip() {
    const candidates = this.page.locator(SELECTORS.CONFIG_DRILLDOWN_INFO);
    const total = await candidates.count();

    for (let i = 0; i < total; i++) {
      try {
        // hover() scrolls the trigger into view and Reka closes a tooltip on ancestor scroll,
        // so scroll first; a tooltip still fading out keeps data-state="closed" and is skipped.
        await candidates.nth(i).scrollIntoViewIfNeeded({ timeout: 5000 });
        await candidates.nth(i).hover({ timeout: 5000 });
        const tooltip = this.page
          .locator(visibleOnly(`${SELECTORS.TOOLTIP_CONTENT}:not([data-state="closed"])`))
          .first();
        await tooltip.waitFor({ state: "visible", timeout: 5000 });
        return tooltip;
      } catch {
        // Dormant layout branch — try the next copy.
      }
    }

    throw new Error(
      `hoverDrilldownInfoForTooltip: none of the ${total} drilldown info icons opened a tooltip`
    );
  }

  // ========== Heatmap ==========

  /** Fill the colour scale min/max inputs; pass "" to clear a bound back to Auto. */
  async setHeatmapColorRange(min, max) {
    await this.scrollSidebarToElement(this.heatmapColorMin);
    await this.heatmapColorMinField.fill(min);
    await this.heatmapColorMaxField.fill(max);
    await expect(this.heatmapColorMinField).toHaveValue(min);
    await expect(this.heatmapColorMaxField).toHaveValue(max);
  }

  getHeatmapYSortOption(label) {
    return this.heatmapYSortOptions.and(this.page.locator(`[data-test-label="${label}"]`));
  }

  async selectHeatmapPalette(label) {
    await this.selectConfigOption("dashboard-config-heatmap_palette", label);
  }

  async toggleHeatmapPaletteReverse() {
    const before = await this.heatmapPaletteReverseBtn.getAttribute("aria-checked");
    await this.scrollSidebarToElement(this.heatmapPaletteReverse);
    await this.heatmapPaletteReverseBtn.click();
    await expect(this.heatmapPaletteReverseBtn).toHaveAttribute(
      "aria-checked",
      before === "true" ? "false" : "true"
    );
  }

  /** Pick an option of a heatmap OToggleGroup and wait for the group to report it. */
  async _selectHeatmapToggle(group, baseTestId, label, value) {
    await this.scrollSidebarToElement(group);
    await this._clickVirtualOption(baseTestId, label);
    await expect(group).toHaveAttribute("data-test-selected-value", value);
  }

  async selectHeatmapColorScale(label, value) {
    await this._selectHeatmapToggle(
      this.heatmapColorScale,
      "dashboard-config-heatmap_color_scale",
      label,
      value
    );
  }

  async selectHeatmapYSort(label, value) {
    await this._selectHeatmapToggle(this.heatmapYSort, "dashboard-config-heatmap_y_sort", label, value);
  }

  async selectHeatmapYBucketMode(label, value) {
    await this._selectHeatmapToggle(this.heatmapYBucket, "dashboard-config-heatmap_y_bucket", label, value);
  }

  async selectHeatmapYBucketBase(base) {
    await this._selectHeatmapToggle(
      this.heatmapYBucketBase,
      "dashboard-config-heatmap_y_bucket_base",
      base,
      base
    );
  }

  async setHeatmapYBucketSize(size) {
    await this.scrollSidebarToElement(this.heatmapYBucketSize);
    await this.heatmapYBucketSizeField.fill(size);
    await expect(this.heatmapYBucketSizeField).toHaveValue(size);
  }

  async setHeatmapYRange(min, max) {
    await this.scrollSidebarToElement(this.heatmapYMin);
    await this.heatmapYMinField.fill(min);
    await this.heatmapYMaxField.fill(max);
    await expect(this.heatmapYMinField).toHaveValue(min);
    await expect(this.heatmapYMaxField).toHaveValue(max);
  }

  /**
   * Fill a distribution number input and confirm the value stuck. An empty string clears it,
   * which drops the key from the panel config so the chart falls back to its default.
   */
  async _setDistributionNumber(field, value) {
    await this.scrollSidebarToElement(field);
    await field.fill(value);
    await expect(field).toHaveValue(value, { timeout: 5000 });
  }

  async setDistributionBucketCount(value) {
    await this._setDistributionNumber(this.distributionBucketCountField, value);
  }

  async setDistributionBucketSize(value) {
    await this._setDistributionNumber(this.distributionBucketSizeField, value);
  }

  async setDistributionBucketOffset(value) {
    await this._setDistributionNumber(this.distributionBucketOffsetField, value);
  }

  /** Assert the three bucket inputs hold the given values ("" = unset, showing the default placeholder). */
  async expectDistributionBuckets({ count = "", size = "", offset = "" } = {}) {
    await this.scrollSidebarToElement(this.distributionBucketCount);
    await expect(this.distributionBucketCountField).toHaveValue(count);
    await expect(this.distributionBucketSizeField).toHaveValue(size);
    await expect(this.distributionBucketOffsetField).toHaveValue(offset);
  }

  /** Assert the sunburst "Show labels" switch is on (true) or off (false). */
  async expectSunburstShowLabels(on) {
    await this.scrollSidebarToElement(this.sunburstShowLabels);
    await expect(this.sunburstShowLabelsBtn).toHaveAttribute("aria-checked", on ? "true" : "false");
  }

  /** Turn the sunburst "Show labels" switch on or off; a no-op when it is already in that state. */
  async setSunburstShowLabels(on) {
    await this.scrollSidebarToElement(this.sunburstShowLabels);
    const current = (await this.sunburstShowLabelsBtn.getAttribute("aria-checked")) === "true";
    if (current !== on) await this.sunburstShowLabelsBtn.click();
    await this.expectSunburstShowLabels(on);
  }

  // ========== Alert list ==========

  // The folder list is virtualised, so search first: on a busy org the folder may not be rendered.
  async selectAlertListFolder(label) {
    await this.scrollSidebarToElement(this.alertListFolderTrigger);
    const { search } = await this._openSelectDropdown(this.alertListFolderId);
    await search.fill(label);
    await this._clickVirtualOption(this.alertListFolderId, label);
    await expect(this.alertListFolderTrigger).not.toHaveAttribute("data-state", "open", { timeout: 5000 });
  }

  async selectAlertListSort(label) {
    await this.selectConfigOption(this.alertListSortId, label);
  }

  async getAlertListSortOptionLabels() {
    return this.getConfigSelectOptionLabels(this.alertListSortId);
  }

  // Options toggle, so only those whose selection differs are clicked; [] means All states.
  async setAlertListStates(values) {
    await this.openConfigSelect(this.alertListStateId);
    await this.alertListStateOptions.first().waitFor({ state: "visible", timeout: 5000 });
    for (const value of ["firing", "error", "pending", "ok", "paused"]) {
      const option = this.alertListStateOption(value);
      const selected = (await option.getAttribute("aria-selected")) === "true";
      if (selected !== values.includes(value)) {
        await option.click();
        await expect(option).toHaveAttribute("aria-selected", String(!selected), { timeout: 5000 });
      }
    }
    await this.page.keyboard.press("Escape");
    await expect(this.alertListStateTrigger).not.toHaveAttribute("data-state", "open", { timeout: 5000 });
  }

  async expectAlertListFolderLabel(label) {
    await this.scrollSidebarToElement(this.alertListFolderTrigger);
    await expect(this.alertListFolderTrigger).toHaveAttribute("data-test-selected-label", label, { timeout: 15000 });
  }

  async expectAlertListMax(value, placeholder) {
    await this.scrollSidebarToElement(this.alertListMax);
    await expect(this.alertListMaxField).toHaveValue(String(value), { timeout: 15000 });
    if (placeholder !== undefined) await expect(this.alertListMaxField).toHaveAttribute("placeholder", placeholder);
  }

  // An empty string drops the key, so the panel falls back to the default of 20.
  async setAlertListMax(value) {
    await this.scrollSidebarToElement(this.alertListMax);
    await this.alertListMaxField.fill(String(value));
    await this.alertListMaxField.press("Tab");
  }

  async expectAlertListOptionsVisible(visible = true) {
    for (const option of [this.alertListFolder, this.alertListState, this.alertListSort, this.alertListMax]) {
      if (visible) {
        await this.scrollSidebarToElement(option);
        await expect(option).toBeVisible();
      } else {
        await expect(option).toHaveCount(0);
      }
    }
  }

  // ========== Funnel ==========

  /** Pick a funnel Stage order option by its label, e.g. "Smallest first" or "Default (Largest first)". */
  async selectFunnelSort(label) {
    await this.selectConfigOption(this.funnelSortId, label);
  }

  /** Labels of the funnel Stage order options, the Default entry first. */
  async getFunnelSortOptionLabels() {
    return this.getConfigSelectOptionLabels(this.funnelSortId);
  }

  /** Pick a box plot Whiskers option by its label, e.g. "1.5 × IQR" or "Default (Min to max)". */
  async selectBoxplotWhisker(label) {
    await this.scrollSidebarToElement(this.boxplotWhisker);
    await this.selectConfigOption(this.boxplotWhiskerId, label);
  }

  /** Labels of the box plot Whiskers options, the Default entry first. */
  async getBoxplotWhiskerOptionLabels() {
    await this.scrollSidebarToElement(this.boxplotWhisker);
    return this.getConfigSelectOptionLabels(this.boxplotWhiskerId);
  }

  /** Input of a Logs panel field picker; `field` is "message", "level" or "time". */
  logsFieldInput(field) {
    return this.page.locator(`[data-test="${this.logsFieldIds[field]}-input"]`);
  }

  // Set a Logs field picker ("message" | "level" | "time") to `column`; "" clears it back to Default.
  // A name the list does not offer is committed as typed.
  async setLogsField(field, column) {
    const id = this.logsFieldIds[field];
    const input = this.logsFieldInput(field);
    await this.scrollSidebarToElement(input);
    await input.click();
    // Select-all then type replaces the whole value; fill() can append to a value the combobox re-renders.
    await input.press("ControlOrMeta+a");
    await input.press("Backspace");
    if (column) {
      await input.pressSequentially(column, { delay: 20 });
      const option = this.page.locator(`[data-test="${id}-option"][data-test-value="${column}"]`);
      if (await option.first().isVisible({ timeout: 3000 }).catch(() => false)) {
        await option.first().click();
      } else {
        await input.press("Enter");
      }
    }
    await input.press("Tab");
    await expect(input).toHaveValue(column ?? "", { timeout: 5000 });
  }

  /** Assert a Logs panel field picker's value; "" means it is left on Default. */
  async expectLogsField(field, column) {
    const input = this.logsFieldInput(field);
    await this.scrollSidebarToElement(input);
    await expect(input).toHaveValue(column, { timeout: 15000 });
  }

  /** Pick a Logs panel Order option by its label, e.g. "Oldest first" or "Default (Newest first)". */
  async selectLogsOrder(label) {
    await this.scrollSidebarToElement(this.logsOrder);
    await this.selectConfigOption(this.logsOrderId, label);
  }

  /** Labels of the Logs panel Order options, the Default entry first. */
  async getLogsOrderOptionLabels() {
    await this.scrollSidebarToElement(this.logsOrder);
    return this.getConfigSelectOptionLabels(this.logsOrderId);
  }

  /** Pick a funnel Orientation item by its label; `value` is what the group then reports ("__auto__" for Default). */
  async selectFunnelOrient(label, value) {
    await this.scrollSidebarToElement(this.funnelOrient);
    await this._clickVirtualOption(this.funnelOrientId, label);
    await expect(this.funnelOrient).toHaveAttribute("data-test-selected-value", value);
  }

  /** Assert the funnel Orientation's committed value, retrying while a reopened panel hydrates. */
  async expectFunnelOrient(value) {
    await this.scrollSidebarToElement(this.funnelOrient);
    await expect(this.funnelOrient).toHaveAttribute("data-test-selected-value", value, { timeout: 15000 });
  }

  /** Labels of the funnel Orientation items, the Default item first. */
  async getFunnelOrientOptionLabels() {
    await this.scrollSidebarToElement(this.funnelOrient);
    await this.funnelOrientOptions.first().waitFor({ state: "visible", timeout: 10000 });
    return this.funnelOrientOptions.evaluateAll((els) => els.map((el) => el.getAttribute("data-test-label")));
  }

  async toggleHeatmapHistogramMode() {
    const before = await this.heatmapHistogramModeBtn.getAttribute("aria-checked");
    await this.scrollSidebarToElement(this.heatmapHistogramMode);
    await this.heatmapHistogramModeBtn.click();
    await expect(this.heatmapHistogramModeBtn).toHaveAttribute(
      "aria-checked",
      before === "true" ? "false" : "true"
    );
  }
}
