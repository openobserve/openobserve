// Traces sidebar, trace-details and drill-down actions used by the merged-fix regression specs.

import { expect } from "@playwright/test";
import { decodedSqlOf } from "./tracesPage.js";
import { getOrgIdentifier } from "../../playwright-tests/utils/cloud-auth.js";
import {
  recordCanvasText,
  canvasTextBoxes,
} from "../../playwright-tests/utils/canvas-text-recorder.js";
import { LogsDrillDownPage } from "../logsPages/logsDrillDownPage.js";

const b64 = (s) => Buffer.from(s).toString("base64");

export class TracesRegressionPage {
  constructor(page) {
    this.page = page;
    this.countBadge = '[data-test="traces-count-badge"]';
    this.refreshButton = '[data-test="logs-search-bar-refresh-btn"]';
    this.errorBadge = '[data-test="traces-error-count-badge"]';
    this.searchError = '[data-test="traces-search-error-message"]';
    this.valuesList = '[data-test="field-values-panel-values-list"]';
    this.resultList = '[data-test="traces-search-result-list"]';
    this.resultTable = '[data-test="o2-table"]';
    this.tooltip = '[data-test="o-tooltip-content"]';
    this.drillDown = new LogsDrillDownPage(page);
  }

  baseUrl() {
    return (process.env.ZO_BASE_URL || "").replace(/\/+$/, "");
  }

  org() {
    return getOrgIdentifier() || "default";
  }

  /** Opens Spans view of `stream` over the last 6 hours with `query` in the editor. */
  async openSpans(stream, query = "") {
    const q = query ? `&query=${encodeURIComponent(b64(query))}` : "";
    await this.page.goto(
      `${this.baseUrl()}/web/traces?org_identifier=${this.org()}&stream=${encodeURIComponent(stream)}&period=6h&tab=spans${q}`,
    );
    await this.page
      .waitForLoadState("networkidle", { timeout: 30000 })
      .catch(() => {});
    await expect(this.page.locator(this.countBadge).first()).toBeVisible({
      timeout: 30000,
    });
  }

  async editorText() {
    return this.page.evaluate(() => {
      const editors = window.monaco?.editor?.getEditors?.() ?? [];
      const target =
        editors.find((e) =>
          e.getDomNode?.()?.closest("#traces-query-editor"),
        ) || editors[0];
      return (target?.getValue?.() ?? "").replace(/\s+/g, " ").trim();
    });
  }

  async spansFound() {
    const text =
      (await this.page
        .locator(this.countBadge)
        .first()
        .textContent()
        .catch(() => "")) || "";
    const m = text.match(/(\d+)\s+Spans?/i);
    return m ? Number(m[1]) : null;
  }

  /** Runs the editor's query and waits until every search request it started has finished. */
  async run() {
    await this.untilSearchesSettle(() =>
      this.page.locator(this.refreshButton).click(),
    );
  }

  /** Performs `action`, then waits until every search it started has finished and no result table is loading. */
  async untilSearchesSettle(action, timeout = 30000) {
    const inFlight = new Set();
    const isSearch = (r) => r.method() === "POST" && /\/_search/.test(r.url());
    const onStart = (r) => isSearch(r) && inFlight.add(r);
    const onEnd = (r) => inFlight.delete(r);
    const firstSearch = this.page
      .waitForRequest(isSearch, { timeout: 3000 })
      .catch(() => null);
    this.page.on("request", onStart);
    this.page.on("requestfinished", onEnd);
    this.page.on("requestfailed", onEnd);
    try {
      await action();
      // An action that changes nothing starts no search.
      if (!(await firstSearch)) return;
      await expect
        .poll(
          async () =>
            inFlight.size +
            (await this.page
              .locator(`${this.resultTable}[data-test-loading="true"]`)
              .count()),
          { timeout, message: "the searches the action started must finish" },
        )
        .toBe(0);
    } finally {
      this.page.off("request", onStart);
      this.page.off("requestfinished", onEnd);
      this.page.off("requestfailed", onEnd);
    }
  }

  async expectSpansFound(n, message) {
    await expect
      .poll(() => this.spansFound(), { timeout: 10000, message })
      .toBe(n);
  }

  async searchErrorText() {
    const el = this.page.locator(this.searchError);
    return (await el.isVisible().catch(() => false))
      ? (await el.innerText()).trim()
      : "";
  }

  async expandField(field) {
    await this.page
      .locator(`[data-test="log-search-expand-${field}-field-btn"]`)
      .click();
  }

  /** The `<=` (or `>=`) button on a duration percentile row such as Max or P25. */
  durationPercentileButton(label, op) {
    const kind = { "<=": "lte", ">=": "gte" }[op];
    return this.page.locator(
      `[data-test="field-panel-duration-${kind}-${label.toLowerCase()}"]`,
    );
  }

  async clickDurationPercentile(label, op) {
    const btn = this.durationPercentileButton(label, op);
    await expect(
      btn,
      `duration panel must show a ${op} button on the ${label} row`,
    ).toBeVisible({ timeout: 15000 });
    await btn.click();
  }

  async clickFieldValue(field, value) {
    const box = this.page.locator(
      `[data-test="logs-search-subfield-add-${field}-${value}"]`,
    );
    await expect(box).toBeVisible({ timeout: 15000 });
    await box.click();
  }

  /** Ticks the row of spans missing `field`; the text "null" is an ordinary value with its own row. */
  async clickMissingFieldValue(field) {
    await this.clickFieldValue(field, "__null__");
  }

  /** Reads the badge's own tooltip, which offers to clear the filter only while errors-only is on. */
  async isErrorsOnlyOn() {
    const badge = this.page.locator(this.errorBadge);
    if (!(await badge.isVisible().catch(() => false))) return false;
    await badge.hover();
    const tip = this.page.locator(this.tooltip).filter({ visible: true });
    await expect(tip, "the errors-only badge must show its tooltip").toHaveText(
      /clear error filter|filter by errors/i,
      { timeout: 10000 },
    );
    const on = /clear error filter/i.test(await tip.innerText());
    await this.page.mouse.move(0, 0);
    return on;
  }

  async clickErrorsOnly() {
    await this.page.locator(this.errorBadge).click();
  }

  async valueListTexts() {
    return this.page
      .locator(`${this.valuesList} [data-test^="logs-search-subfield-add-"]`)
      .evaluateAll((els) => els.map((e) => e.getAttribute("data-test")));
  }

  async resultOperationNames() {
    return this.page
      .locator(`${this.resultList} [data-test="trace-row-operation-name"]`)
      .allInnerTexts();
  }

  durationHeader() {
    return this.page
      .locator(`${this.resultList} th[data-test="o2-table-th-duration"]`)
      .first();
  }

  async durationSortOrder() {
    return this.durationHeader()
      .getAttribute("aria-sort")
      .catch(() => null);
  }

  /** Waits until the result table has no search loading, since the list ignores sort and paging clicks while it loads. */
  async waitForResultsIdle() {
    await expect(
      this.page.locator(`${this.resultList} ${this.resultTable}`).first(),
    ).toHaveAttribute("data-test-loading", "false", { timeout: 30000 });
  }

  /** Clicks the Duration header until it sorts descending, waiting for each click to take effect. */
  async sortByDurationDescending() {
    for (let i = 0; i < 3; i++) {
      await this.waitForResultsIdle();
      const before = await this.durationSortOrder();
      if (before === "descending") return;
      await this.untilSearchesSettle(() =>
        this.durationHeader()
          .locator('[data-test="o2-table-th-sort-trigger"]')
          .click(),
      );
      await expect
        .poll(() => this.durationSortOrder(), { timeout: 10000 })
        .not.toBe(before);
    }
  }

  async setRecordsPerPage(size) {
    await this.waitForResultsIdle();
    await this.page
      .locator('[data-test="traces-search-result-records-per-page-trigger"]')
      .click();
    await this.page
      .getByRole("option", { name: String(size), exact: true })
      .click();
  }

  async goToPage(n) {
    await this.page
      .locator(`[data-test="traces-search-result-pagination-page-${n}"]`)
      .click();
  }

  async openTraceDetails(stream, traceId, fromUs, toUs) {
    await this.page.goto(
      `${this.baseUrl()}/web/traces/trace-details?stream=${encodeURIComponent(stream)}&trace_id=${traceId}&from=${fromUs}&to=${toUs}&org_identifier=${this.org()}`,
    );
    await this.page
      .waitForLoadState("networkidle", { timeout: 30000 })
      .catch(() => {});
  }

  async waterfallOperationNames() {
    return this.page
      .locator('[data-test^="trace-tree-span-operation-name-"]')
      .evaluateAll((els) =>
        [
          ...new Set(
            els
              .map((e) => e.innerText.trim().split("\n").pop().trim())
              .filter(Boolean),
          ),
        ].sort(),
      );
  }

  async headerTraceId() {
    return (
      (await this.page
        .locator('[data-test="trace-details-trace-id"]')
        .first()
        .innerText()
        .catch(() => "")) || ""
    ).trim();
  }

  async clickWaterfallSpan(operationName) {
    await this.page
      .locator('[data-test^="trace-tree-span-operation-name-"]')
      .filter({ hasText: operationName })
      .first()
      .click();
  }

  async openLinksTab() {
    await this.page
      .locator('[data-test="trace-details-sidebar-tabs-links"]')
      .click();
  }

  async clickSpanLink(index = 0) {
    const link = this.page.locator(
      `[data-test="trace-details-sidebar-links-table"] [data-test="trace-event-detail-link-${index}"]`,
    );
    await expect(link, "the Links tab must list the span link").toBeVisible({
      timeout: 15000,
    });
    await link.click();
  }

  async openLogs(stream, query = "") {
    const q = query ? `&query=${encodeURIComponent(b64(query))}` : "";
    await this.page.goto(
      `${this.baseUrl()}/web/logs?stream_type=logs&stream=${encodeURIComponent(stream)}&period=6h&sql_mode=false&org_identifier=${this.org()}${q}`,
    );
    await this.page
      .waitForLoadState("networkidle", { timeout: 30000 })
      .catch(() => {});
  }

  async runLogsSearch() {
    await this.untilSearchesSettle(() =>
      this.page.locator(this.refreshButton).click(),
    );
  }

  async openDrillDown() {
    await this.drillDown.openDrillDown();
  }

  async waitForDrillDownDashboard() {
    await this.drillDown.waitForDrillDownDashboard();
  }

  dimensionCheckbox(field) {
    return this.drillDown.dimensionCheckbox(field);
  }

  async isDimensionSelected(field) {
    return this.drillDown.isDimensionSelected(field);
  }

  async clickDimensionName(field) {
    await this.drillDown.clickDimensionName(field);
  }

  async selectedDimensionNames() {
    return this.drillDown.selectedDimensionNames();
  }

  async recordCanvasText() {
    await recordCanvasText(this.page);
  }

  async canvasTextBoxes() {
    return canvasTextBoxes(this.page);
  }

  /** Drags across the Logs histogram from one fraction of its width to another. */
  async brushLogsHistogram(startRatio, endRatio) {
    const box = await this.page
      .locator('[data-test="logs-search-result-bar-chart"]')
      .boundingBox();
    expect(box, "Precondition: the Logs histogram is drawn").toBeTruthy();
    const y = box.y + box.height * 0.5;
    const pinBackdrop = this.page.locator(".oo-pin-backdrop");
    // A drag before the chart arms its brush lands as a click and pins a bar tooltip, so close it and drag again.
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.page.mouse.move(box.x + box.width * startRatio, y);
      await this.page.mouse.down();
      await this.page.mouse.move(box.x + box.width * endRatio, y, {
        steps: 20,
      });
      await this.page.mouse.up();
      if (!(await pinBackdrop.isVisible())) return;
      await pinBackdrop.click();
      await expect(pinBackdrop).toBeHidden();
    }
    throw new Error("the Logs histogram never accepted a brush");
  }

  /** Resolves true once a search whose decoded SQL mentions `text` is sent, false if none within `timeout`. */
  waitForSearchMentioning(text, timeout = 30000) {
    return this.page
      .waitForRequest((r) => (decodedSqlOf(r)?.sql || "").includes(text), {
        timeout,
      })
      .then(
        () => true,
        (error) => {
          if (error.name !== "TimeoutError") throw error;
          return false;
        },
      );
  }

  /** Resolves to the status of the next values/search response that asks about `field`, or null if none within `timeout`. */
  waitForFieldValuesStatus(field, timeout = 20000) {
    return this.page
      .waitForResponse(
        (r) =>
          /_values|_search/.test(r.url()) &&
          new RegExp(field).test(r.request().postData() || r.url()),
        { timeout },
      )
      .then((r) => r.status())
      .catch(() => null);
  }

  /** The SQL/filter text the URL's `query` param carries, decoded; "" when absent. */
  urlQueryText() {
    const raw = new URL(this.page.url()).searchParams.get("query");
    return raw ? Buffer.from(raw, "base64").toString("utf8") : "";
  }

  /** Waits until the URL's query param holds `text`, which typing writes before any run. */
  async expectUrlQueryText(text) {
    await expect
      .poll(() => this.urlQueryText(), {
        timeout: 15000,
        message: `the URL must hold the typed text "${text}" before it is run`,
      })
      .toBe(text);
  }

  /** Opens the trace of the first result row. */
  async openFirstResultTrace() {
    await this.page
      .locator(`${this.resultTable} tbody tr`)
      .first()
      .locator("td")
      .nth(1)
      .click();
  }

  async flameGraphCanvasVisible() {
    await this.page.locator('[data-test="trace-details-flame-graph-tab"]').click();
    await expect(
      this.page.locator('[data-test="flame-graph-view-chart-wrapper"] canvas').first(),
    ).toBeVisible({ timeout: 30000 });
  }

  async expectResultRow(text) {
    await expect(
      this.page.locator(`${this.resultTable} tbody tr`).filter({ hasText: text }).first(),
    ).toBeVisible({ timeout: 30000 });
  }

  async expectResultTableVisible() {
    await expect(this.page.locator(this.resultTable).first()).toBeVisible({ timeout: 30000 });
  }
}
