// Backs dashboard-custom-chart-context.spec.js (openobserve#15825).
import { expect } from "@playwright/test";
import { ORG, createDashboard } from "../../playwright-tests/utils/dashboard-auto-run-fixtures.js";
import {
  VARIABLE,
  customChartPanel,
  rowLayout,
  namespaceVariable,
} from "../../playwright-tests/utils/custom-chart-fixtures.js";

const RENDER_TIMEOUT = 30000;
const SINGLE_PANEL_ID = "p_chart";

export default class DashboardCustomChart {
  // Shares PageManager's DashboardAutoRun, whose run tracking starts in openDashboardWith.
  constructor(page, autoRun) {
    this.page = page;
    this.autoRun = autoRun;
    this.sandboxFrame = '[data-test="dashboard-custom-chart-sandbox"] iframe';
    this.chartInFrame = "#chart[_echarts_instance_]";
    this.panelRefreshBtn = '[data-test="dashboard-panel-refresh-panel-btn"]';
    this.viewPanel = page.locator('[data-test="view-panel-screen"]');
    this.customChartItem = page.locator('[data-test="selected-chart-custom_chart-item"]');
    this.codeEditorLines = page.locator('[data-test="dashboard-markdown-editor-query-editor"] .view-lines');
    this.editorApplyBtn = page.locator('[data-test="dashboard-apply"]');
  }

  panelChart(panelId) {
    return this.chartIn(this.autoRun.panel(panelId));
  }

  fullscreenChart() {
    return this.chartIn(this.viewPanel);
  }

  editorChart() {
    return this.chartIn(this.page);
  }

  chartIn(scope) {
    return scope.locator(this.sandboxFrame).contentFrame().locator(this.chartInFrame);
  }

  /** Opens an API-created dashboard; the variable applies only on Refresh, so every run is caused by the test. */
  async openDashboardWith({ name, panels, variables, period = "1h" }) {
    await this.autoRun.pinAutoQuery(false);
    const id = await createDashboard(`${name}_${Date.now()}_${Math.floor(Math.random() * 1e4)}`, { panels, variables });
    this.autoRun.trackRuns();
    await this.autoRun.openDashboard(ORG(), id, panels.map((panel) => panel.id), period);
    return id;
  }

  /** Opens a dashboard with one custom chart, whose search key is "chart", and returns that chart. */
  async openDashboardWithOneChart(name) {
    await this.openDashboardWith({
      name,
      panels: [customChartPanel(SINGLE_PANEL_ID, "chart", { layout: rowLayout(0) })],
      variables: [namespaceVariable()],
    });
    return this.panelChart(SINGLE_PANEL_ID);
  }

  async selectNamespaceWithoutApplying(namespace) {
    await this.autoRun.scopedVariables.changeVariableValue(VARIABLE, { optionText: namespace });
    await this.autoRun.expectRefreshVariant("pending");
  }

  async setStoredTimezone(timezone) {
    await this.page.addInitScript((zone) => localStorage.setItem("timezone", zone), timezone);
  }

  async selectCustomChartType() {
    await this.customChartItem.click();
  }

  async refreshPanel(panelId) {
    const panel = this.autoRun.panel(panelId);
    await panel.hover();
    await panel.locator(this.panelRefreshBtn).click();
  }

  /** The option ECharts holds for a chart, or null until the chart has drawn. */
  async readOption(chart) {
    if (!(await chart.count())) return null;
    return chart.evaluate((el) => {
      const option = window.echarts.getInstanceByDom(el)?.getOption();
      const text = option?.title?.[0]?.text;
      if (!text) return null;
      return { backgroundColor: option.backgroundColor, bars: option.series[0].data.length, ...JSON.parse(text) };
    });
  }

  async readContext(chart) {
    return (await this.readOption(chart))?.before ?? null;
  }

  async expectContext(chart, expected) {
    await expect.poll(() => this.readContext(chart), { timeout: RENDER_TIMEOUT }).toMatchObject(expected);
  }

  async expectBackground(chart, color) {
    await expect
      .poll(async () => (await this.readOption(chart))?.backgroundColor, { timeout: RENDER_TIMEOUT })
      .toBe(color);
  }

  async expectHasData(chart) {
    await expect.poll(async () => (await this.readOption(chart))?.bars ?? 0, { timeout: RENDER_TIMEOUT }).toBeGreaterThan(0);
  }

  async expectContextUnchangedByChartCode(chart) {
    await expect.poll(() => this.readContext(chart), { timeout: RENDER_TIMEOUT }).not.toBeNull();
    const { before, after } = await this.readOption(chart);
    expect(after).toEqual(before);
  }

  async expectTimeRangeOfLastSearch(chart, key) {
    const window = this.autoRun.panelRuns.lastWindow(key);
    expect(window).toEqual({ start: expect.any(Number), end: expect.any(Number) });
    await expect
      .poll(async () => (await this.readContext(chart))?.timeRange, { timeout: RENDER_TIMEOUT })
      .toEqual(window);
  }

  async expectTemplateDocumentsContext() {
    await expect(this.codeEditorLines).toContainText("'context' is read-only");
  }

  async expectEditorIdle() {
    await expect(this.editorApplyBtn).toBeEnabled({ timeout: RENDER_TIMEOUT });
  }
}
