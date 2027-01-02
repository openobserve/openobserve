// Gauge panel reads: dials are canvas-painted, so the live ECharts instance is the only source of what is drawn.
import DashboardactionPage from "./dashboard-panel-actions";

const { expect } = require("@playwright/test");

const POLL = { timeout: 30000, intervals: [500, 1000, 1000, 2000] };
// Canvas text boxes are measured, so they can pass the ring edge by a rounding pixel.
const TEXT_SLACK_PX = 1;

export default class DashboardGauge {
  constructor(page) {
    this.page = page;
    this.panelActions = new DashboardactionPage(page);
    this.editorChart = '[data-test="chart-renderer"]';
  }

  /** The chart scope of one dashboard panel, or of the panel editor when `title` is omitted. */
  chartScope(title) {
    return title ? this.panelActions.panelChartScope(title) : this.editorChart;
  }

  /** Every dial with its value, displayed text, range, colours and pixel geometry, sorted by name. */
  async getDials(title) {
    return this.panelActions._withLiveCharts(this.chartScope(title), (findCharts, { scopeSel }) => {
      const dials = [];
      for (const { chart } of findCharts(scopeSel)) {
        let option;
        try {
          option = chart.getOption() ?? {};
        } catch {
          continue; // A disposed instance throws.
        }
        const width = chart.getWidth();
        const height = chart.getHeight();
        for (const series of option.series ?? []) {
          // Silent gauges only overlay a dial (segment gaps, renamed titles).
          if (series?.type !== "gauge" || series.silent) continue;
          const item = series.data?.[0] ?? {};
          const format = item.detail?.formatter;
          // Colour stops are end fractions of the range; each band starts where the one before it ends.
          const valueAt = (fraction) => series.min + fraction * (series.max - series.min);
          dials.push({
            name: String(item.name ?? ""),
            value: item.value ?? null,
            text: typeof format === "function" ? String(format(item.value)) : null,
            min: series.min,
            max: series.max,
            color: item.itemStyle?.color ?? null,
            endLabels: series.axisLabel?.show === true,
            trackBands: (series.axisLine?.lineStyle?.color ?? []).map(([end, color], i, stops) => ({
              from: valueAt(i === 0 ? 0 : stops[i - 1][0]),
              to: valueAt(end),
              color,
            })),
            fontSize: series.detail?.fontSize,
            radius: parseFloat(series.radius),
            ringWidth: parseFloat(series.axisLine?.lineStyle?.width),
            cx: (parseFloat(series.center?.[0]) * width) / 100,
            cy: (parseFloat(series.center?.[1]) * height) / 100,
            canvasHeight: height,
          });
        }
      }
      return dials.sort((a, b) => a.name.localeCompare(b.name));
    }, {});
  }

  /** Waits until the drawn dials match `expected`, comparing only the keys each entry names. Order is by name. */
  async expectDials(expected, title) {
    const wanted = [...expected].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
    await expect
      .poll(async () => {
        const dials = await this.getDials(title);
        return dials.map((dial, i) =>
          Object.fromEntries(Object.keys(wanted[i] ?? { name: "" }).map((key) => [key, dial[key]])),
        );
      }, { ...POLL, message: `gauge dials of ${title ?? "the panel editor"}` })
      .toEqual(wanted);
    return this.getDials(title);
  }

  async getPaintedTexts(title) {
    return (await this.panelActions.getChartPaintedTexts(this.chartScope(title))) ?? [];
  }

  /** Waits until the canvas paints every text of `present` and none of `absent`. */
  async expectPaintedTexts({ present = [], absent = [] }, title) {
    await expect
      .poll(async () => {
        const painted = (await this.getPaintedTexts(title)).map((t) => t.text);
        return {
          missing: present.filter((text) => !painted.includes(text)),
          unexpected: absent.filter((text) => painted.includes(text)),
        };
      }, { ...POLL, message: `painted gauge texts of ${title ?? "the panel editor"}` })
      .toEqual({ missing: [], unexpected: [] });
  }

  /** Every line of each dial's value is painted whole, between the inner edges of its ring. */
  async expectValuesInsideRing(title) {
    await expect
      .poll(async () => {
        const dials = await this.getDials(title);
        const painted = await this.getPaintedTexts(title);
        if (!dials.length) return ["no dials drawn"];
        return dials.flatMap((dial) => this.valueTextProblems(dial, painted));
      }, { ...POLL, message: "gauge values must fit inside their rings" })
      .toEqual([]);
  }

  valueTextProblems(dial, painted) {
    const inner = dial.radius - dial.ringWidth;
    const lines = painted.filter((t) => {
      const inDial = Math.hypot(t.x + t.width / 2 - dial.cx, t.y + t.height / 2 - dial.cy) < inner;
      return inDial && t.text.trim() !== dial.name;
    });
    const shown = lines
      .sort((a, b) => a.y - b.y)
      .map((t) => t.text.trim())
      .join(" ");
    const problems = shown === dial.text ? [] : [`${dial.name}: painted "${shown}", expected "${dial.text}"`];
    for (const line of lines) {
      const reach = Math.max(dial.cx - line.x, line.x + line.width - dial.cx);
      if (reach > inner + TEXT_SLACK_PX) {
        problems.push(`${dial.name}: "${line.text}" reaches ${reach.toFixed(1)}px, the ring starts at ${inner.toFixed(1)}px`);
      }
    }
    return problems;
  }

  /** Every dial's name is painted whole below its ring, clear of the arc and inside the canvas. */
  async expectNamesBelowRing(title) {
    await expect
      .poll(async () => {
        const dials = await this.getDials(title);
        const painted = await this.getPaintedTexts(title);
        if (!dials.length) return ["no dials drawn"];
        return dials.flatMap((dial) => {
          const name = painted.find((t) => t.text === dial.name);
          if (!name) return [`${dial.name}: name not painted`];
          const ringEnd = dial.cy + dial.radius;
          const nameEnd = name.y + name.height;
          const problems = [];
          if (name.y < ringEnd) problems.push(`${dial.name}: name starts at ${name.y}, ring ends at ${ringEnd}`);
          if (nameEnd > dial.canvasHeight) {
            problems.push(`${dial.name}: name ends at ${nameEnd}, canvas ends at ${dial.canvasHeight}`);
          }
          return problems;
        });
      }, { ...POLL, message: "gauge names must sit below their rings" })
      .toEqual([]);
  }

  /** Right-clicks the middle of one dial, where its value is painted. */
  async rightClickDialCentre(name, title) {
    const chart = this.page.locator(this.chartScope(title)).first();
    await chart.scrollIntoViewIfNeeded();
    const dial = (await this.getDials(title)).find((d) => d.name === name);
    if (!dial) throw new Error(`No dial named "${name}" in ${title ?? "the panel editor"}`);
    await chart.click({ button: "right", position: { x: dial.cx, y: dial.cy } });
  }
}
