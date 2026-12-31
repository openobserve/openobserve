// Heatmap panel reads: cells and axes are canvas-painted, so the live ECharts option is the only source of what is drawn.
export default class DashboardHeatmap {
  constructor(page) {
    this.page = page;
  }

  panel(title) {
    return this.page.locator(
      `[data-test="dashboard-panel-container"][data-test-panel-title="${title}"]`,
    );
  }

  chartHost(title) {
    return this.panel(title)
      .locator('[data-test="chart-renderer"][_echarts_instance_]')
      .first();
  }

  /** The panel's notice chip, e.g. "duplicate-rows" or "series-cap". */
  noticeChip(title, id) {
    return this.panel(title).locator(`[data-test="panel-notice-chip-${id}"]`);
  }

  /** The first x-axis labels in drawn order, or [] until the chart has painted. */
  async xAxisLabels(title) {
    return this.chartHost(title).evaluate((host) => {
      let chart = null;
      const seen = new Set();
      // `__vueParentComponent` is dev-only, so the chart is found by walking the app's vnode tree.
      const walk = (node, depth) => {
        if (chart || !node || typeof node !== "object" || depth > 400 || seen.has(node)) return;
        seen.add(node);
        const comp = node.component;
        if (comp) {
          try {
            if (comp.setupState?.chartRef === host && comp.setupState.chart) {
              chart = comp.setupState.chart;
              return;
            }
          } catch {
            // A setup getter can throw on an unmounted component; it is not the chart we want.
          }
          walk(comp.subTree, depth + 1);
        }
        if (node.suspense) walk(node.suspense.activeBranch, depth + 1);
        if (Array.isArray(node.children)) for (const child of node.children) walk(child, depth + 1);
      };
      walk(document.querySelector("#app")?._vnode, 0);
      if (!chart) return [];
      const axis = [].concat(chart.getOption().xAxis || [])[0];
      return (axis?.data || []).map((d) => String(d?.value ?? d));
    });
  }
}
