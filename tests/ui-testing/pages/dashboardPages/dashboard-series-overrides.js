// Series Overrides: the Series Formatting dialog, and reads of the live chart its rules shape.
import { expect } from "@playwright/test";
import DashboardactionPage from "./dashboard-panel-actions";

const {
  getOrgIdentifier,
} = require("../../playwright-tests/utils/cloud-auth.js");

export default class DashboardSeriesOverrides {
  constructor(page) {
    this.page = page;
    this.panelActions = new DashboardactionPage(page);

    this.chartHost = page
      .locator('[data-test="chart-renderer"][_echarts_instance_]')
      .first();
    this.applyBtn = page.locator('[data-test="dashboard-apply"]');
    this.openDialogBtn = page.locator(
      '[data-test="dashboard-addpanel-config-series-overrides-add-btn"]:visible',
    );

    this.dialog = page.locator('[data-test="override-config-popup-dialog"]');
    this.saveBtn = page.locator('[data-test="override-config-popup-save"]');
    this.addTrigger = page
      .locator('[data-test="dashboard-series-format-add-trigger"]')
      .first();
    this.addRegexItem = page.locator(
      '[data-test="dashboard-series-format-add-regex"]',
    );
    this.addMenuEmpty = page.locator(
      '[data-test="dashboard-series-format-add-empty"]',
    );
    this.matchValueField = page.locator(
      '[data-test="dashboard-series-format-match-value-field"]',
    );
    this.matchLine = page.locator(
      '[data-test="dashboard-series-format-match-line"]',
    );
    this.lineWidthField = page.locator(
      '[data-test="dashboard-series-format-line-width-field"]',
    );
    this.lineWidthError = page.locator(
      '[data-test="dashboard-series-format-line-width-error"]',
    );
    this.fillOpacityField = page.locator(
      '[data-test="dashboard-series-format-fill-opacity-field"]',
    );
    this.fillOpacityError = page.locator(
      '[data-test="dashboard-series-format-fill-opacity-error"]',
    );
  }

  ruleRow(index) {
    return this.page.locator(`[data-test="series-override-row-${index}"]`);
  }

  ruleRowError(index) {
    return this.page.locator(
      `[data-test="series-override-row-${index}-error"]`,
    );
  }

  /** Opens the panel editor on `panelId` and waits until its query has finished. */
  async openPanelEditor(dashboardId, panelId) {
    const org = getOrgIdentifier() || process.env.ORGNAME || "default";
    await this.page.goto(
      `/web/dashboards/add_panel?org_identifier=${org}&dashboard=${dashboardId}&panelId=${panelId}&folder=default&tab=default&period=30m`,
      { waitUntil: "domcontentloaded" },
    );
    await expect(this.applyBtn).toBeEnabled({ timeout: 60000 });
  }

  async openDialog() {
    await this.openDialogBtn.click();
    await expect(this.dialog).toBeVisible();
  }

  async addRegexRule() {
    await this.addTrigger.click();
    await this.addRegexItem.click();
  }

  async saveDialog() {
    await this.saveBtn.click();
  }

  // Axes and series are canvas-painted; eachSeries skips the series a legend click filtered out.
  async readChart() {
    return this.panelActions._withLiveCharts(
      this.panelActions.chartRendererSelector,
      (findCharts, { scopeSel }) => {
        for (const { chart } of findCharts(scopeSel)) {
          let model;
          try {
            model = chart.getModel();
          } catch {
            continue; // A disposed instance throws.
          }
          const axes = [];
          model.eachComponent("yAxis", (axisModel) => {
            const [min, max] = axisModel.axis.scale.getExtent();
            axes.push({
              position: axisModel.get("position") ?? "left",
              min,
              max,
            });
          });
          const series = [];
          // ECharts auto-names the unnamed helper series, so only the option's own name counts.
          model.eachSeries((s) => {
            if (!s.option?.name) return;
            series.push({
              name: String(s.name),
              axis: axes[s.get("yAxisIndex") ?? 0]?.position ?? "left",
              stack: s.get("stack") ?? null,
            });
          });
          if (series.length) return { axes, series };
        }
        return null;
      },
    );
  }

  /** Polls until `check(chart)` holds and returns that read; the last read is in the failure message. */
  async waitForChart(check, message, timeout = 30000) {
    let chart = null;
    try {
      await expect
        .poll(
          async () => {
            chart = await this.readChart();
            return chart !== null && check(chart);
          },
          { timeout, message },
        )
        .toBe(true);
    } catch (error) {
      throw new Error(`${message}; last read: ${JSON.stringify(chart)}`, {
        cause: error,
      });
    }
    return chart;
  }

  async openDashboard(url, seriesCount) {
    await this.page.goto(url, { waitUntil: "domcontentloaded" });
    return this.waitForChart(
      (chart) => chart.series.length === seriesCount,
      `the panel never drew ${seriesCount} series`,
      60000,
    );
  }

  async expectDrawnSeries(names) {
    const wanted = [...names].sort();
    await expect
      .poll(
        async () =>
          ((await this.readChart())?.series ?? []).map((s) => s.name).sort(),
        { message: `the chart draws only ${wanted.join(", ")}`, timeout: 15000 },
      )
      .toEqual(wanted);
  }

  // The legend is canvas-painted, so the click goes to the painted label's own box.
  async clickLegend(name) {
    let label;
    await expect
      .poll(
        async () => {
          const texts = (await this.panelActions.getChartPaintedTexts()) ?? [];
          label = texts.find((t) => t.text === name);
          return Boolean(label);
        },
        { message: `legend entry "${name}" is painted`, timeout: 15000 },
      )
      .toBe(true);
    const host = await this.chartHost.boundingBox();
    await this.page.mouse.click(
      host.x + label.x + label.width / 2,
      host.y + label.y + label.height / 2,
    );
  }

  /** True when the field's placeholder is drawn whole inside the input. */
  async placeholderFits(field) {
    return field.evaluate((input) => {
      const style = getComputedStyle(input);
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.font = style.font;
      const room =
        input.clientWidth -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight);
      return ctx.measureText(input.placeholder).width <= room;
    });
  }
}
