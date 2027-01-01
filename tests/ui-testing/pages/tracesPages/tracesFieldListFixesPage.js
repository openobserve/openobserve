// Field list ticks, Include/Exclude, Scope and Group by actions for the ENT#3759 field-list regression spec.

import { expect } from "@playwright/test";
import { TracesPage } from "./tracesPage.js";
import { TracesRegressionPage } from "./tracesRegressionPage.js";
import {
  hexId,
  otlpAttr,
  ingestSpansAndWait,
  deleteTraceStream,
} from "./tracesFixtures.js";
import { getOrgIdentifier } from "../../playwright-tests/utils/cloud-auth.js";
import { decodeSearchSql } from "../../playwright-tests/utils/auto-run-helpers.js";

const b64 = (s) => Buffer.from(s).toString("base64");
const SEARCH_STREAM = /\/_search_stream\?/;

// [service, trace, root, http_status_code, error, customer (undefined = absent), duration us]
const SPAN_ROWS = [
  ["frontend", 0, true, "200", false, "acme", 120000],
  ["frontend", 1, true, "200", false, "acme", 130000],
  ["frontend", 2, true, "200", false, "acme", 140000],
  ["frontend", 0, false, "200", false, "acme", 50000],
  ["cart", 0, false, "200", false, "", 10010],
  ["cart", 1, false, "200", false, "", 11020],
  ["cart", 2, false, "404", true, "", 12030],
  ["cart", 0, false, "404", false, undefined, 13040],
  ["payment", 1, false, "404", true, undefined, 20050],
  ["payment", 2, false, "404", false, "acme", 21060],
  ["payment", 0, false, "200", false, "acme", 22070],
  ["mail", 1, false, "500", true, "acme", 30080],
  ["mail", 2, false, "500", true, undefined, 31090],
];

/** What the seeded spans hold, so specs assert counts without recounting rows. */
export const SEEDED = {
  total: SPAN_ROWS.length,
  byService: SPAN_ROWS.reduce((m, [s]) => ({ ...m, [s]: (m[s] || 0) + 1 }), {}),
  rootsByService: SPAN_ROWS.reduce(
    (m, [s, , root]) => (root ? { ...m, [s]: (m[s] || 0) + 1 } : m),
    {},
  ),
  emptyCustomer: SPAN_ROWS.filter((r) => r[5] === "").length,
  nullOrEmptyCustomer: SPAN_ROWS.filter((r) => !r[5]).length,
  services: [...new Set(SPAN_ROWS.map((r) => r[0]))],
};

/** OTLP spans keyed by service: three traces, each with one frontend root, ending a few minutes ago a second apart. */
export function fieldListSpans() {
  const nowMs = Date.now() - 120000;
  const traces = [0, 1, 2].map(() => ({ id: hexId(16), root: hexId(8) }));
  const byService = {};
  SPAN_ROWS.forEach(([service, t, root, code, error, customer, durUs], i) => {
    const endNs = BigInt(nowMs - i * 1000) * 1000000n;
    const attributes = [otlpAttr("http_status_code", code)];
    if (customer !== undefined) attributes.push(otlpAttr("customer", customer));
    (byService[service] ||= []).push({
      traceId: traces[t].id,
      spanId: root && service === "frontend" ? traces[t].root : hexId(8),
      parentSpanId: root ? "" : traces[t].root,
      name: `${service}-op-${i}`,
      kind: 2,
      startTimeUnixNano: String(endNs - BigInt(durUs) * 1000n),
      endTimeUnixNano: String(endNs),
      attributes,
      status: { code: error ? 2 : 0 },
    });
  });
  return byService;
}

/** Seeds fieldListSpans() into `stream` from a hook that has no page, so it opens its own request context. */
export async function seedFieldListStream(playwright, stream) {
  const request = await playwright.request.newContext();
  try {
    await ingestSpansAndWait(request, stream, fieldListSpans());
  } finally {
    await request.dispose();
  }
}

export async function dropFieldListStream(playwright, stream) {
  const request = await playwright.request.newContext();
  try {
    await deleteTraceStream(request, stream);
  } finally {
    await request.dispose();
  }
}

export class TracesFieldListFixesPage {
  constructor(page) {
    this.page = page;
    this.regression = new TracesRegressionPage(page);
    this.tracesPage = new TracesPage(page);
    this.countBadge = '[data-test="traces-count-badge"]';
    this.queryEditor = '[data-test="query-editor"]';
  }

  baseUrl() {
    return (process.env.ZO_BASE_URL || "").replace(/\/+$/, "");
  }

  /** The server's `build_type` from the unauthenticated `/config`. */
  async buildType() {
    const res = await this.page.request.get(`${this.baseUrl()}/config`);
    expect(res.ok(), `GET /config: ${res.status()}`).toBe(true);
    return (await res.json()).build_type;
  }

  /** Opens the Spans view of `stream` over the last 15 minutes with `query` in the editor, in SQL Mode when `sql`. */
  async openSpans(stream, query = "", { sql = false } = {}) {
    const q = query ? `&query=${encodeURIComponent(b64(query))}` : "";
    const mode = sql ? "&sql_mode=true" : "";
    await this.page.goto(
      `${this.baseUrl()}/web/traces?org_identifier=${getOrgIdentifier() || "default"}&stream=${encodeURIComponent(stream)}&period=15m&tab=spans${mode}${q}`,
    );
    await expect(this.page.locator(this.queryEditor)).toBeVisible({
      timeout: 30000,
    });
    await expect
      .poll(() => this.editorText(), { timeout: 15000 })
      .toBe(query.replace(/\s+/g, " ").trim());
  }

  async editorText() {
    return this.regression.editorText();
  }

  /** The editor text with the spacing around = and != dropped, so a condition compares by content. */
  async editorCondition() {
    return (await this.editorText()).replace(/\s*(!=|=)\s*/g, "$1");
  }

  async run() {
    await this.regression.run();
  }

  async expectSpansFound(n, message) {
    await expect(
      this.page.locator(this.countBadge).first(),
      message,
    ).toContainText(`${n} Spans Found`, { timeout: 30000 });
  }

  /** Opens the Spans view of `stream`, waits for every seeded span, and groups by `field`. */
  async groupBy(stream, field) {
    await this.openSpans(stream);
    await this.run();
    await this.expectSpansFound(
      SEEDED.total,
      "Precondition: the span list loaded",
    );
    await this.regression.untilSearchesSettle(() =>
      this.tracesPage.pickGroupBy(field),
    );
    await expect(this.tracesPage.getGroupsTable()).toBeVisible({
      timeout: 20000,
    });
  }

  async expectCondition(expected) {
    await expect
      .poll(() => this.editorCondition(), { timeout: 10000 })
      .toEqual(expected);
  }

  /** Picks `item` (include-term or exclude-term) from the row menu of the `value` group. */
  async includeOrExcludeGroup(value, item) {
    await this.tracesPage.openGroupsRowMenu(value);
    await this.tracesPage.getGroupsMenuItem(item).click();
  }

  getCountBadge() {
    return this.page.locator(this.countBadge);
  }

  getNotStartedState() {
    return this.page.locator('[data-test="traces-search-not-started-text"]');
  }

  getCancelledState() {
    return this.page.locator('[data-test="traces-search-cancelled-state"]');
  }

  getCancelButton() {
    return this.page.locator('[data-test="traces-search-bar-cancel-btn"]');
  }

  /** Samples for `ms` that the cancelled state stays up and no group row renders, so a late answer drawn after release fails. */
  async expectStaysCancelledWithoutGroups(ms) {
    const until = Date.now() + ms;
    do {
      expect(await this.getCancelledState().isVisible()).toBe(true);
      expect(await this.groupRows().count()).toBe(0);
      await this.page.waitForTimeout(200);
    } while (Date.now() < until);
  }

  async expandField(field) {
    await this.page
      .locator(`[data-test="log-search-expand-${field}-field-btn"]`)
      .click();
    // Older builds have no expansion test id, only the values panel inside it.
    await expect(
      this.page
        .locator(`[data-test="o-field-list-expansion-${field}"]`)
        .or(this.page.locator('[data-test="field-values-panel-container"]'))
        .first(),
    ).toBeVisible({ timeout: 15000 });
  }

  /** The field's label, present for every row; only expandable rows carry the expand test id. */
  fieldRow(field) {
    return this.page.locator(`[data-test="logs-field-list-item-${field}"]`);
  }

  /** The plus button that writes `field=''` into the filter. */
  addFilterButton(field) {
    return this.page.locator(
      `[data-test="log-search-index-list-filter-${field}-field-btn"]`,
    );
  }

  /** The eye button that adds or removes the field as a result column. */
  columnToggleButton(field) {
    return this.page.locator(
      `[data-test="log-search-index-list-add-${field}-field-btn"]`,
    );
  }

  /** The info icon whose label is the scope note of the open values. */
  valuesCaption() {
    return this.page.locator('[data-test="traces-field-values-count-caption"]');
  }

  valuesLoadError() {
    return this.page.locator('[data-test="field-values-panel-load-error"]');
  }

  /** The refresh icon on a field row whose open values are from an earlier run. */
  staleRefreshButton(field) {
    return this.page.locator(
      `[data-test="field-panel-row-refresh-values-${field}"]`,
    );
  }

  /** The checkbox of one value; a missing value's token is `__null__`. */
  valueCheckbox(field, value) {
    return this.valueRow(field, value).getByRole("checkbox");
  }

  valueCount(field, value) {
    return this.page
      .locator(`[data-test="logs-search-subfield-add-${field}-${value}"]`)
      .locator('[data-test="field-values-panel-value-count"]');
  }

  valueRow(field, value) {
    return this.page.locator(
      `[data-test="logs-search-subfield-add-${field}-${value}"]`,
    );
  }

  async toggleValue(field, value) {
    const box = this.valueCheckbox(field, value);
    await expect(box).toBeVisible({ timeout: 20000 });
    await box.click();
  }

  /** Adds `field` as a result-table column from its field-list row. */
  async addColumn(field) {
    await this.fieldRow(field).hover();
    await this.page
      .locator(`[data-test="log-search-index-list-add-${field}-field-btn"]`)
      .click();
  }

  resultCells(column) {
    return this.page.locator(
      `[data-test="traces-search-result-list"] td[data-test="o2-table-cell-${column}"]`,
    );
  }

  /** Hovers a result cell and clicks its Include or Exclude action; `cellValue` is the text the cell holds. */
  async cellAction(column, cellValue, action) {
    const cell = this.resultCells(column).first();
    await expect(cell).toBeVisible({ timeout: 20000 });
    await cell.hover();
    const button = this.page.locator(
      `[data-test="log-details-${action}-field-${cellValue}"]`,
    );
    await expect(button).toBeVisible({ timeout: 10000 });
    await button.click();
  }

  groupRows() {
    return this.page.locator(
      '[data-test="traces-groups-table"] tr[data-test^="o2-table-row-"]',
    );
  }

  async groupValues() {
    return this.page
      .locator('[data-test="traces-groups"] [data-test="traces-groups-value"]')
      .allInnerTexts()
      .then((texts) => texts.map((t) => t.trim()));
  }

  groupRowValue(rowLocator) {
    return rowLocator.locator('[data-test="traces-groups-value"]');
  }

  groupRowCell(rowLocator, column) {
    return rowLocator.locator(`td[data-test="o2-table-cell-${column}"]`);
  }

  groupsSortTrigger(label) {
    return this.page
      .locator(
        '[data-test="traces-groups-table"] [data-test="o2-table-th-sort-trigger"]',
      )
      .filter({ hasText: label });
  }

  groupsHeader(columnId) {
    return this.page.locator(
      `[data-test="traces-groups-table"] th[data-test="o2-table-th-${columnId}"]`,
    );
  }

  /** Holds every Group by search (its SQL counts `AS spans`); `release()` lets them go and resolves once each has finished or failed. */
  async holdGroupBySearches() {
    let open;
    const gate = new Promise((resolve) => (open = resolve));
    const held = [];
    const settled = [];
    await this.page.route(SEARCH_STREAM, async (route) => {
      const request = route.request();
      const sql = String(decodeSearchSql(request.postDataJSON?.() ?? {}));
      if (!/\bAS spans\b/.test(sql)) return route.fallback();
      held.push(sql);
      const ended = { predicate: (r) => r === request, timeout: 60000 };
      // Caught so a test that fails before release leaves no unhandled rejection.
      const done = Promise.race([
        this.page.waitForEvent("requestfinished", ended),
        this.page.waitForEvent("requestfailed", ended),
      ]).catch(() => {});
      settled.push(done);
      await gate;
      // A cancelled request is already aborted, so continuing it throws.
      await route.continue().catch(() => {});
    });
    return {
      held,
      release: async () => {
        open();
        await Promise.all(settled);
      },
    };
  }
}
