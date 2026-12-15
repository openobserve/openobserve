// The Logs histogram, read from the chart's own series because canvas bars have no DOM.

import { expect } from "@playwright/test";
import { getOrgIdentifier } from "../../playwright-tests/utils/cloud-auth.js";

export class LogsHistogramPage {
  constructor(page) {
    this.page = page;
    this.chart = '[data-test="logs-search-result-bar-chart"]';
  }

  async openAbsoluteRange(stream, fromMs, toMs) {
    const params = new URLSearchParams({
      org_identifier: getOrgIdentifier() || "default",
      stream_type: "logs",
      stream,
      from: String(fromMs * 1000),
      to: String(toMs * 1000),
      refresh: "0",
      timezone: "UTC",
      show_histogram: "true",
    });
    await this.page.goto(`${process.env.ZO_BASE_URL.replace(/\/$/, "")}/web/logs?${params}`);
    await this.page.locator(this.chart).waitFor({ state: "visible", timeout: 60000 });
  }

  /** The drawn buckets, oldest first, as `[time, count]`; null until the chart has its series. */
  readBars() {
    return this.page.evaluate((selector) => {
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
          if (child && typeof child === "object") {
            const found = findChart(child, depth + 1);
            if (found) return found;
          }
        }
        return null;
      };
      const chart = findChart(document.querySelector("#app")?._vnode, 0);
      const data = chart?.getOption?.()?.series?.[0]?.data;
      if (!data?.length) return null;
      return data.map((point) => [String(point[0]), Number(point[1])]).sort((a, b) => Date.parse(a[0]) - Date.parse(b[0]));
    }, this.chart);
  }

  async expectBarsOnceChartReady(shape) {
    await expect.poll(() => this.readBars(), { message: "the chart exposes its series via getOption() (readBars returned null)", timeout: 60000 }).not.toBeNull();
    await this.expectBars(shape);
  }

  async expectBars({ count, nonZeroAt }) {
    await expect
      .poll(async () => {
        const bars = await this.readBars();
        if (!bars || bars.length !== count) return null;
        return bars.flatMap((bar, i) => (bar[1] > 0 ? [i] : []));
      }, { message: `the histogram draws ${count} buckets holding rows at ${nonZeroAt}`, timeout: 60000 })
      .toEqual(nonZeroAt);
  }
}
