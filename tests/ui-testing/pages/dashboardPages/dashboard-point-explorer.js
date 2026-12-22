// Page object for the dashboard chart-point explorers (PR #16428).
//
// Right-clicking a data point opens one menu: the Create alert items, then
// View logs / View traces / View metrics (`point-menu-item-<id>`, each with a
// `-detail` line naming the clicked slice and series). Each row opens the
// panel's `dashboard-cell-explorer-drawer` in logs, traces or metrics mode.

import DashboardactionPage from "./dashboard-panel-actions";

const { expect } = require("@playwright/test");
const MonacoEditorHelper = require("../../playwright-tests/utils/MonacoEditorHelper.js");

const MENU_ITEMS = ["view-logs", "view-traces", "view-metrics"];
const DRAWER_TITLES = {
  logs: "Logs Explorer",
  traces: "Traces Explorer",
  metrics: "Metrics Explorer",
};
// Shared by the three explorers (utils/dashboard/pointExplorers.ts EXPLORER_FILTER_MODE_KEY).
const FILTER_MODE_KEY = "o2.dashboard.explorer.queryInput";

// Horizontal probe order across the plot: centre first, then outwards, so a gap between bars is skipped.
const PROBE_X = [0.5, 0.56, 0.44, 0.62, 0.38, 0.68, 0.32, 0.74, 0.26];

const SEL = {
  panelContainer: '[data-test="dashboard-panel-container"]',
  chartRenderer: '[data-test="chart-renderer"]',
  viewPanelChart: '[data-test="view-panel-screen"] [data-test="chart-renderer"]',
  echartsInstance: "[_echarts_instance_]",
  noData: '[data-test="no-data"]',
  // Monaco is third-party and exposes no data-test; MonacoEditorHelper uses the same class.
  monacoEditor: ".monaco-editor",
  monacoLines: ".monaco-editor .view-lines",
};

export default class DashboardPointExplorerPage {
  constructor(page) {
    this.page = page;
    this.monaco = new MonacoEditorHelper(page);
    this.panelActions = new DashboardactionPage(page);
    this.panelContainers = page.locator(SEL.panelContainer);
    this.viewPanelScreen = page.locator('[data-test="view-panel-screen"]');

    // Right-click menu (AlertContextMenu, teleported to body)
    this.menu = page.locator('[data-test="alert-context-menu"]');
    this.alertAbove = page.locator('[data-test="alert-context-menu-above"]');
    this.alertBelow = page.locator('[data-test="alert-context-menu-below"]');

    // Explorer drawer: one per panel, only the open one is rendered visible.
    this.drawer = page.locator('[data-test="dashboard-cell-explorer-drawer"]').filter({ visible: true });
    this.drawerCloseBtn = this.drawer.locator('[data-test="o-drawer-close-btn"]').first();
    this.anyDrawer = page.locator('[data-test="dashboard-cell-explorer-drawer"]');

    // Logs Explorer (DashboardLogDrawer)
    this.logResults = page.locator('[data-test="log-explorer-results-table"]');
    this.logRecords = this.logResults.locator('[data-test="explorer-result-record"]');
    this.logRowOpen = page.locator('[data-test="log-explorer-row-open"]');
    this.logQueryToggle = page.locator('[data-test="log-explorer-sql-toggle"]');
    this.logRun = page.locator('[data-test="log-explorer-run"]');
    this.logError = page.locator('[data-test="log-explorer-error"]');
    this.logDetailBack = page.locator('[data-test="log-explorer-detail-back"]');
    this.logDetailNext = page.locator('[data-test="log-explorer-detail-next"]');
    this.logDetailPosition = page.locator('[data-test="log-explorer-detail-position"]');
    this.logErrorTitle = this.logError.locator('[data-test="explorer-error-title"]');

    // Traces Explorer (DashboardTraceExplorer)
    this.traceResults = page.locator('[data-test="trace-explorer-results"]');
    this.traceRows = this.traceResults.locator('[data-test^="o2-table-row-"]');
    this.traceDetail = page.locator('[data-test="trace-explorer-detail"]');
    this.traceDetailBack = page.locator('[data-test="trace-explorer-detail-back"]');
    this.traceQueryToggle = page.locator('[data-test="trace-explorer-query-toggle"]');

    // Metrics Explorer (DashboardMetricsExplorer)
    this.metricsResults = page.locator('[data-test="metrics-explorer-results"]');
    this.metricsRows = page.locator('[data-test="metrics-explorer-row"]');
    this.metricsRowOpen = page.locator('[data-test="metrics-explorer-row-open"]');
    this.metricsDetail = page.locator('[data-test="metrics-explorer-detail"]');
    this.metricsDetailPosition = page.locator('[data-test="metrics-explorer-detail-position"]');
  }

  /** Open a dashboard by URL and wait for its panels to mount. */
  async openDashboard(url) {
    await this.page.goto(url);
    await this.panelContainers.first().waitFor({ state: "visible", timeout: 30000 });
  }

  // ── Menu ─────────────────────────────────────────────────────────────────

  menuItem(id) {
    return this.page.locator(`[data-test="point-menu-item-${id}"]`);
  }

  menuItemDetail(id) {
    return this.page.locator(`[data-test="point-menu-item-${id}-detail"]`);
  }

  panel(title) {
    return this.panelContainers.and(this.page.locator(`[data-test-panel-title="${title}"]`));
  }

  /** Open the panel in View Panel through its hover fullscreen button; resolves to View Panel's screen. */
  async openViewPanel(title) {
    const panel = this.panel(title);
    await panel.hover();
    await panel.locator('[data-test="dashboard-panel-fullscreen-btn"]').click();
    await expect(this.viewPanelScreen).toBeVisible({ timeout: 30000 });
    return this.viewPanelScreen;
  }

  /** Wait until the panel's chart has painted with data, so a right-click reaches ECharts. */
  async waitForPanelChart(title) {
    return this.waitForChartIn(this.panel(title));
  }

  /** waitForPanelChart for any chart host, such as View Panel's screen. */
  async waitForChartIn(panel) {
    await panel.scrollIntoViewIfNeeded();
    const chart = panel.locator(SEL.chartRenderer);
    await chart.waitFor({ state: "visible", timeout: 30000 });
    await expect(panel.locator(SEL.echartsInstance).first()).toBeAttached({ timeout: 30000 });
    // A no-data overlay covers the canvas until the first query lands and swallows the click.
    await expect(panel.locator(SEL.noData)).toHaveCount(0, { timeout: 30000 });
    return chart;
  }

  /**
   * Right-click the panel's chart until the menu offers `expectedItem`, probing
   * across the plot at `yFraction` of its height so a gap between bars is skipped.
   */
  async rightClickPoint(title, { expectedItem = "view-logs", yFraction = 0.6 } = {}) {
    const chart = await this.waitForPanelChart(title);
    const target = this.menuItem(expectedItem);
    for (const xFraction of PROBE_X) {
      const box = await chart.boundingBox();
      expect(box, `chart of panel "${title}" has no box`).not.toBeNull();
      await chart.click({
        button: "right",
        position: { x: Math.floor(box.width * xFraction), y: Math.floor(box.height * yFraction) },
      });
      const opened = await target
        .waitFor({ state: "visible", timeout: 4000 })
        .then(() => true)
        .catch(() => false);
      if (opened) return;
      await this.closeMenu();
    }
    throw new Error(`No "${expectedItem}" row after right-clicking panel "${title}" at ${PROBE_X.length} points`);
  }

  async rightClickViewPanelBar(expectedItem = "view-logs") {
    await this.waitForChartIn(this.viewPanelScreen);
    await this.rightClickBarIn(SEL.viewPanelChart, "View Panel", expectedItem);
  }

  /** Page position of the largest drawn bar in the scope's chart (of `seriesName` when given), once ECharts has a shape under it. */
  async barCentreIn(scopeSelector, seriesName = null) {
    return this.panelActions._withLiveCharts(scopeSelector, (findCharts, { scopeSel, seriesName }) => {
      const found = findCharts(scopeSel);
      if (found.length !== 1) return { error: `${found.length} charts in scope` };
      const { chart } = found[0];
      const model = chart.getModel();
      let best = null;
      model.eachSeries((series) => {
        if (series.subType !== "bar" || (seriesName !== null && series.name !== seriesName)) return;
        const data = series.getData();
        for (let i = 0; i < data.count(); i++) {
          const rect = data.getItemLayout(i);
          const sized = rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite);
          if (!sized || Math.abs(rect.height) < 4 || rect.width < 1) continue;
          const area = rect.width * Math.abs(rect.height);
          if (!best || area > best.area) {
            best = { area, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
          }
        }
      });
      if (!best) return { error: "no drawn bar" };
      // Bars grow in on an animation; a hit-test proves a shape is painted under the point yet.
      if (!chart.getZr().findHover(best.x, best.y)?.target) return { error: "bar not painted yet" };
      const rect = chart.getDom().getBoundingClientRect();
      return { x: rect.left + best.x, y: rect.top + best.y };
    }, { seriesName });
  }

  /** Left-click the bar of one named series in a dashboard panel, which opens the panel's drilldown menu. */
  async clickBarOfSeries(title, seriesName) {
    const scope = `${SEL.panelContainer}[data-test-panel-title="${title}"] ${SEL.chartRenderer}`;
    let point = null;
    await expect
      .poll(
        async () => {
          point = await this.barCentreIn(scope, seriesName);
          return point.error ?? "ready";
        },
        { timeout: 30000, message: `no clickable bar for series "${seriesName}" in panel "${title}"` },
      )
      .toBe("ready");
    await this.page.mouse.move(point.x, point.y);
    await this.page.mouse.click(point.x, point.y);
  }

  /** Right-click the centre of one drawn bar in the scope's chart, read from the live ECharts layout. */
  async rightClickBarIn(scopeSelector, label, expectedItem = "view-logs") {
    let point = null;
    await expect
      .poll(
        async () => {
          point = await this.barCentreIn(scopeSelector);
          return point.error ?? "ready";
        },
        { timeout: 30000, message: `no clickable bar in ${label}` },
      )
      .toBe("ready");
    await this.page.mouse.move(point.x, point.y);
    await this.page.mouse.click(point.x, point.y, { button: "right" });
    const row = this.menuItem(expectedItem);
    await expect(row, `no "${expectedItem}" row after right-clicking a bar in ${label}`).toBeVisible({ timeout: 15000 });
  }

  /** Hover the centre of a panel's chart and return the ECharts tooltip text, header line first. */
  async chartTooltipText(title) {
    const chart = await this.waitForPanelChart(title);
    const box = await chart.boundingBox();
    expect(box, `chart of panel "${title}" has no box`).not.toBeNull();
    // ECharts renders its tooltip outside Vue, so its own className is the only hook (contextBuilder.ts).
    const tooltip = this.page.locator(".o2-echarts-tooltip").filter({ visible: true });
    await expect(async () => {
      await this.page.mouse.move(box.x + box.width / 2 - 3, box.y + box.height * 0.6);
      await this.page.mouse.move(box.x + box.width / 2, box.y + box.height * 0.6);
      await expect(tooltip.first()).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 20000 });
    return (await tooltip.first().innerText()).trim();
  }

  async closeMenu() {
    if (await this.menu.isVisible().catch(() => false)) {
      await this.page.keyboard.press("Escape");
      await expect(this.menu).toBeHidden({ timeout: 5000 });
    }
  }

  async leftClickChartCentre(title) {
    const chart = await this.waitForPanelChart(title);
    const box = await chart.boundingBox();
    await chart.click({ position: { x: Math.floor(box.width / 2), y: Math.floor(box.height * 0.6) } });
  }

  async expectMenuHidden() {
    await expect(this.menu).toBeHidden({ timeout: 5000 });
  }

  async expectMenuItemAbsent(id) {
    await expect(this.menuItem(id)).toHaveCount(0);
  }

  async expectAlertItemsAbsent() {
    await expect(this.alertAbove).toHaveCount(0);
    await expect(this.alertBelow).toHaveCount(0);
  }

  async expectAlertItemsVisible() {
    await expect(this.alertAbove).toBeVisible({ timeout: 10000 });
    await expect(this.alertBelow).toBeVisible({ timeout: 10000 });
  }

  /** The View rows sit after the Create alert items in the one menu. */
  async expectViewRowsAfterAlertItems() {
    const order = await this.menu.evaluate((menu) => {
      const tests = [...menu.querySelectorAll("[data-test]")].map((el) => el.getAttribute("data-test"));
      return {
        below: tests.indexOf("alert-context-menu-below"),
        firstView: tests.findIndex((t) => /^point-menu-item-view-[a-z]+$/.test(t)),
      };
    });
    expect(order.below, "Create alert items must render").toBeGreaterThanOrEqual(0);
    expect(order.firstView, "a View row must render").toBeGreaterThan(order.below);
  }

  /** The second line of a View row, whitespace-normalised. */
  async menuItemDetailText(id) {
    const detail = this.menuItemDetail(id);
    await expect(detail).toBeVisible({ timeout: 15000 });
    return (await detail.innerText()).replace(/\s+/g, " ").trim();
  }

  /** Every enabled View row currently in the menu, as ids. */
  async visibleMenuItemIds() {
    const ids = [];
    for (const id of MENU_ITEMS) {
      if (await this.menuItem(id).isVisible().catch(() => false)) ids.push(id);
    }
    return ids;
  }

  // The menu is teleported under overlays, so a pointer click can be intercepted; dispatch it on the row.
  async selectMenuItem(id) {
    const item = this.menuItem(id);
    await expect(item).toBeVisible({ timeout: 15000 });
    await expect(item).not.toHaveAttribute("aria-disabled", "true");
    await item.dispatchEvent("click");
    await this.expectMenuHidden();
  }

  // ── Drawer ───────────────────────────────────────────────────────────────

  async expectDrawerOpen(mode) {
    await expect(this.drawer).toBeVisible({ timeout: 15000 });
    await expect(this.drawer.getByText(DRAWER_TITLES[mode], { exact: true }).first()).toBeVisible({
      timeout: 15000,
    });
  }

  async expectDrawerClosed() {
    await expect(this.anyDrawer).toBeHidden({
      timeout: 15000,
    });
  }

  async pressEscape() {
    await this.page.keyboard.press("Escape");
  }

  async closeDrawer() {
    await this.drawerCloseBtn.click();
    await this.expectDrawerClosed();
  }

  // ── Logs Explorer ────────────────────────────────────────────────────────

  async waitForLogRows() {
    await expect(this.logResults).toBeVisible({ timeout: 30000 });
    await expect(this.logRecords.first()).toBeVisible({ timeout: 30000 });
  }

  async logRecordTexts() {
    await this.waitForLogRows();
    return this.logRecords.allInnerTexts();
  }

  async expectLogRowCount(count) {
    await expect(this.logRecords).toHaveCount(count, { timeout: 30000 });
  }

  async openFirstLogDetail() {
    await this.waitForLogRows();
    await this.logRowOpen.first().click();
    await expect(this.logDetailBack).toBeVisible({ timeout: 30000 });
    await expect(this.logResults).toBeHidden({ timeout: 15000 });
  }

  async logDetailPositionText() {
    await expect(this.logDetailPosition).toBeVisible({ timeout: 15000 });
    return (await this.logDetailPosition.innerText()).replace(/\s+/g, " ").trim();
  }

  async clickLogDetailNext() {
    await expect(this.logDetailNext).toBeEnabled({ timeout: 10000 });
    await this.logDetailNext.click();
  }

  async expectBackOnLogList() {
    await expect(this.logDetailBack).toBeHidden({ timeout: 15000 });
    await expect(this.logResults).toBeVisible({ timeout: 15000 });
    await expect(this.drawer).toBeVisible();
  }

  // ── Filter row (shared by the three explorers) ───────────────────────────

  filterBox(prefix) {
    return this.page.locator(`[data-test="${prefix}-filter-box"]`);
  }

  filterBuilder(prefix) {
    return this.page.locator(`[data-test="${prefix}-filter-builder"]`);
  }

  filterBuilderToggle(prefix) {
    return this.page.locator(`[data-test="${prefix}-filter-builder-toggle"]`);
  }

  async openLogFilterRow() {
    await expect(this.filterBox("log-explorer")).toHaveCount(0);
    await this.logQueryToggle.click();
    await expect(this.filterBox("log-explorer")).toBeVisible({ timeout: 10000 });
  }

  async openTraceFilterRow() {
    await expect(this.filterBox("trace-explorer")).toHaveCount(0);
    await this.traceQueryToggle.click();
    await expect(this.filterBox("trace-explorer")).toBeVisible({ timeout: 10000 });
  }

  /** Write-your-own mode: the SQL editor is shown and the chips builder is not. */
  async expectQueryEditorMode(prefix) {
    const box = this.filterBox(prefix);
    await expect(box.locator(SEL.monacoEditor).first()).toBeVisible({ timeout: 15000 });
    await expect(this.filterBuilder(prefix)).toHaveCount(0);
  }

  async expectBuilderMode(prefix) {
    await expect(this.filterBuilder(prefix)).toBeVisible({ timeout: 15000 });
    await expect(this.filterBox(prefix).locator(SEL.monacoEditor)).toHaveCount(0);
  }

  async toggleFilterBuilder(prefix) {
    await this.filterBuilderToggle(prefix).click();
  }

  /** The SQL shown in the filter row's editor, with Monaco's non-breaking spaces normalised. */
  async filterEditorText(prefix) {
    const lines = this.filterBox(prefix).locator(SEL.monacoLines).first();
    await expect(lines).toBeVisible({ timeout: 15000 });
    return (await lines.innerText()).replace(/[ \s]+/g, " ").trim();
  }

  async fillFilterEditor(prefix, text) {
    await this.monaco.fillInputArea(this.filterBox(prefix), text);
  }

  async runLogQuery() {
    await this.logRun.click();
  }

  async expectLogQueryError() {
    await expect(this.logError).toBeVisible({ timeout: 30000 });
    await expect(this.logErrorTitle).toHaveText(
      "The query could not run",
    );
  }

  async storedFilterMode() {
    return this.page.evaluate((key) => {
      try {
        return localStorage.getItem(key);
      } catch {
        return null;
      }
    }, FILTER_MODE_KEY);
  }

  async clearStoredFilterMode() {
    await this.page.evaluate((key) => {
      try {
        localStorage.removeItem(key);
      } catch {
        // storage blocked: nothing was stored
      }
    }, FILTER_MODE_KEY);
  }

  // ── Traces Explorer ──────────────────────────────────────────────────────

  async expectTraceRowCount(count) {
    await expect(this.traceResults).toBeVisible({ timeout: 30000 });
    await expect(this.traceRows).toHaveCount(count, { timeout: 30000 });
  }

  async traceRowTexts() {
    return this.traceRows.allInnerTexts();
  }

  async openFirstTrace() {
    await this.traceRows.first().click();
    await expect(this.traceDetail).toBeVisible({ timeout: 30000 });
    await expect(this.traceDetailBack).toBeVisible({ timeout: 15000 });
  }

  async expectBackOnTraceList() {
    await expect(this.traceDetail).toBeHidden({ timeout: 15000 });
    await expect(this.traceResults).toBeVisible({ timeout: 15000 });
    await expect(this.drawer).toBeVisible();
  }

  // ── Metrics Explorer ─────────────────────────────────────────────────────

  async waitForMetricRows() {
    await expect(this.metricsResults).toBeVisible({ timeout: 30000 });
    await expect(this.metricsRows.first()).toBeVisible({ timeout: 30000 });
  }

  async metricRowTexts() {
    await this.waitForMetricRows();
    return this.metricsRows.allInnerTexts();
  }

  async openFirstMetricSample() {
    await this.waitForMetricRows();
    await this.metricsRowOpen.first().click();
    await expect(this.metricsDetail).toBeVisible({ timeout: 30000 });
    await expect(this.metricsDetailPosition).toBeVisible({ timeout: 15000 });
  }

  async expectBackOnMetricList() {
    await expect(this.metricsDetail).toBeHidden({ timeout: 15000 });
    await expect(this.metricsResults).toBeVisible({ timeout: 15000 });
  }
}
