// SQL Mode locators, seed data and search-request controls for the ENT#3759 SQL Mode fix regressions.

const { expect } = require("@playwright/test");
const { TracesPage } = require("./tracesPage.js");
const {
  hexId,
  otlpAttr,
  otlpSpan,
  ingestSpansAndWait,
} = require("./tracesFixtures.js");
const {
  decodeSearchSql,
} = require("../../playwright-tests/utils/auto-run-helpers.js");

const SEARCH_STREAM = /\/_search_stream/;
const SERVICES = ["svc-a", "svc-b", "svc-c"];

/** The decoded SQL and paging of a `_search_stream` POST, or null for any other request. */
function searchOf(request) {
  if (request.method() !== "POST" || !SEARCH_STREAM.test(request.url()))
    return null;
  let body = null;
  try {
    body = JSON.parse(request.postData() || "{}");
  } catch {
    return null;
  }
  if (typeof body?.query?.sql !== "string") return null;
  return { sql: decodeSearchSql(body), from: body.query.from ?? 0 };
}

class TracesSqlModeFixesPage {
  constructor(page) {
    this.page = page;
    this.tracesPage = new TracesPage(page);
    this.rowsCount = page.locator('[data-test="traces-sql-rows-count"]');
    this.rowsCountSkeleton = page.locator(
      '[data-test="traces-sql-rows-count-skeleton"]',
    );
    this.countBadge = page.locator('[data-test="traces-count-badge"]');
    this.countSkeleton = page.locator('[data-test="traces-count-skeleton"]');
    this.pagination = page.locator(
      '[data-test="traces-search-result-pagination"]',
    );
    this.resultTable = page.locator('[data-test="traces-sql-result-table"]');
    this.resultCap = page.locator('[data-test="traces-sql-result-cap"]');
    this.addTraceIdButton = page.locator(
      '[data-test="traces-sql-add-trace-id-btn"]',
    );
    this.rateCaptionInfo = page.locator(
      '[data-test="traces-red-caption-info-rate"]',
    );
    this.notTracesChartMessage = page.getByText("Charts need a traces stream");
    this.syntaxGuideMenu = page.locator('[data-test="syntax-guide-menu"]');
    this.paletteInput = page.locator('[data-test="command-palette-input"]');
    this.undoButton = page.locator('[data-test="o-toast-action-btn"]', {
      hasText: "Undo",
    });
    this.queryEditorInput = page.locator(
      '[data-test="query-editor"] .monaco-editor textarea',
    );
  }

  /** Seeds `traces` traces of one span per service (svc-a → svc-b → svc-c), http_status_code alternating 200/500 by trace; resolves to the span count. */
  static async seedTraces(request, stream, { traces = 20 } = {}) {
    const nowNs = BigInt(Date.now()) * 1000000n;
    const byService = Object.fromEntries(SERVICES.map((s) => [s, []]));
    for (let i = 0; i < traces; i++) {
      const traceId = hexId(16);
      let parentSpanId = "";
      SERVICES.forEach((service, depth) => {
        const spanId = hexId(8);
        byService[service].push(
          otlpSpan({
            traceId,
            spanId,
            parentSpanId,
            name: `${service}-op`,
            nowNs,
            agoMs: 60000 + i * 15000 - depth * 10,
            durationNs: 5000000 + depth * 1000000,
            attributes: [otlpAttr("http_status_code", i % 2 ? 500 : 200)],
          }),
        );
        parentSpanId = spanId;
      });
    }
    return await ingestSpansAndWait(request, stream, byService);
  }

  resultHeader(column) {
    return this.resultTable.locator(`th[data-test="o2-table-th-${column}"]`);
  }

  resultRows() {
    return this.resultTable.locator('[data-test^="o2-table-row-"]');
  }

  resultCell(row, column) {
    return this.resultRows()
      .nth(row)
      .locator(`td[data-test="o2-table-cell-${column}"]`);
  }

  async expectRowsCount(label) {
    await expect(this.rowsCount).toHaveText(new RegExp(`^\\s*${label}\\s*$`), {
      timeout: 30000,
    });
  }

  /** Waits until the RED charts settle on either their caption icon or the "needs a traces stream" reason. */
  async waitForRedChartsState() {
    await expect(
      this.rateCaptionInfo.or(this.notTracesChartMessage).first(),
    ).toBeVisible({ timeout: 30000 });
  }

  async openSyntaxGuide() {
    await this.page
      .locator('[data-test="traces-search-bar-more-menu-btn"]')
      .click();
    await this.page
      .getByRole("menu")
      .locator('[data-cy="syntax-guide-button"]')
      .click();
    await expect(this.syntaxGuideMenu).toBeVisible({ timeout: 10000 });
  }

  async pickStreamInCommandPalette(stream) {
    await this.page.locator('[data-test="header-command-palette"]').click();
    await expect(this.paletteInput).toBeVisible({ timeout: 10000 });
    // The palette focuses its own input when it opens.
    await this.page.keyboard.type(stream);
    const entry = this.page.locator(
      `[data-test="command-entry-stream:traces/${stream}"]`,
    );
    await expect(entry).toBeVisible({ timeout: 20000 });
    await entry.click();
  }

  /** Runs `sql` in the Traces view, opens its refused SELECT in Spans, and waits for the replaced-SQL toast. */
  async carrySelectFromTracesView(sql) {
    await this.tracesPage.switchToTracesMode();
    await this.tracesPage.setQueryEditorValue(sql);
    await this.tracesPage.clickRunQuery();
    await expect(this.tracesPage.getStatementInTracesCard()).toContainText(
      "The Traces view takes a filter, not a SELECT",
      { timeout: 15000 },
    );
    await this.tracesPage.openStatementInSpans();
    await expect(
      this.tracesPage.getToastMessage(
        "Replaced your SQL with the SELECT from the Traces view",
      ),
    ).toBeVisible({ timeout: 10000 });
  }

  async pressRunShortcut() {
    await this.queryEditorInput.focus();
    await this.page.keyboard.press("ControlOrMeta+Enter");
  }

  /** Live list of the decoded SQL of every results search sent from now on. */
  trackSearches() {
    const sent = [];
    this.page.on("request", (request) => {
      const q = searchOf(request);
      if (q) sent.push(q.sql);
    });
    return sent;
  }

  /** Live list of `{ sql, from, spanIds }` for every finished results search whose SQL `pick` accepts. */
  trackSearchResponses(pick) {
    const answered = [];
    this.page.on("response", async (response) => {
      const q = searchOf(response.request());
      if (!q || !pick(q.sql)) return;
      const text = await response.text().catch(() => "");
      const spanIds = [...text.matchAll(/"span_id":"([^"]+)"/g)].map(
        (m) => m[1],
      );
      answered.push({ ...q, spanIds });
    });
    return answered;
  }

  /** Holds every results search whose SQL `pick` accepts until `release()`; `held` lists the SQL of each one held. */
  async holdSearches(pick) {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const held = [];
    const handler = async (route) => {
      const q = searchOf(route.request());
      if (!q || !pick(q.sql)) return route.fallback();
      held.push(q.sql);
      await gate;
      // The page may have aborted the held request while it waited.
      await route.fallback().catch(() => {});
    };
    await this.page.route(SEARCH_STREAM, handler);
    return {
      held,
      release: () => release(),
      stop: () => this.page.unroute(SEARCH_STREAM, handler),
    };
  }

  /** Delays every results search by `ms` before it goes to the server. */
  async delaySearches(ms) {
    await this.page.route(SEARCH_STREAM, async (route) => {
      if (!searchOf(route.request())) return route.fallback();
      await new Promise((resolve) => setTimeout(resolve, ms));
      await route.fallback().catch(() => {});
    });
  }
}

module.exports = { TracesSqlModeFixesPage };
