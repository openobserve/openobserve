// Seeds spans and drives the Traces explorer, saved views, catalog and trace graph for traces-4313-explorer-details-fixes.spec.js.

import crypto from "crypto";
import { expect } from "@playwright/test";
const {
  orgId,
  stringAttr,
  ingestOtlpTraces,
  waitForStreamRows,
  deleteStream,
  createSavedView,
  deleteSavedView,
} = require("../../playwright-tests/utils/traces-api.js");
const {
  getAuthHeaders,
} = require("../../playwright-tests/utils/cloud-auth.js");

const MINUTE_US = 60 * 1000 * 1000;
const RED_ERROR_BORDER = "#dc2626";

export const randomHex = (bytes) => crypto.randomBytes(bytes).toString("hex");
export const uniqueStream = (tag) => `e2e_${tag}_${randomHex(4)}`;
const b64Url = (text) =>
  Buffer.from(text, "utf8")
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, ".");
const apiBase = () => (process.env.ZO_BASE_URL || "").replace(/\/+$/, "");

/** One OTLP span; `endAgoMs` is how long before now it ends. */
export function span({
  service,
  name,
  traceId = randomHex(16),
  spanId = randomHex(8),
  parentSpanId = "",
  kind = 2,
  durationMs = 5,
  endAgoMs = 60000,
  error = false,
  attrs = {},
}) {
  const endNs = BigInt(Date.now() - endAgoMs) * 1000000n;
  return {
    service,
    otlp: {
      traceId,
      spanId,
      parentSpanId,
      name,
      kind,
      startTimeUnixNano: String(endNs - BigInt(durationMs) * 1000000n),
      endTimeUnixNano: String(endNs),
      attributes: Object.entries(attrs).map(([key, value]) =>
        stringAttr(key, String(value)),
      ),
      status: error ? { code: 2, message: "e2e failure" } : {},
    },
  };
}

/** Ingests `spans` (from span()) into `stream`, grouped by service, and waits until all are searchable. */
export async function seedSpans(request, stream, spans) {
  const byService = new Map();
  for (const s of spans)
    byService.set(s.service, [...(byService.get(s.service) || []), s.otlp]);
  const resourceSpans = [...byService].map(([service, list]) => ({
    resource: { attributes: [stringAttr("service.name", service)] },
    scopeSpans: [{ scope: { name: "e2e" }, spans: list }],
  }));
  await ingestOtlpTraces(request, stream, { resourceSpans });
  await waitForStreamRows(request, stream, spans.length);
}

export async function dropStream(request, stream) {
  await deleteStream(request, stream);
}

/** Creates a traces saved view over the last 15 minutes of `stream` and resolves to its id. */
export async function createTracesView(
  request,
  name,
  stream,
  editorValue = "",
) {
  const nowUs = Date.now() * 1000;
  return await createSavedView(request, {
    view_name: name,
    view_type: "traces",
    data: {
      version: 1,
      stream: { label: stream, value: stream },
      editorValue,
      datetime: {
        type: "relative",
        relativeTimePeriod: "15m",
        startTime: nowUs - 15 * MINUTE_US,
        endTime: nowUs,
      },
      searchMode: "spans",
      sortBy: "",
      sortOrder: "",
      selectedFields: [],
    },
  });
}

export async function removeView(request, viewId) {
  await deleteSavedView(request, viewId);
}

/** The stored view, or null when the server no longer has it. */
export async function fetchView(request, viewId) {
  const response = await request.get(
    `${apiBase()}/api/${orgId()}/savedviews/${viewId}`,
    {
      headers: getAuthHeaders(),
    },
  );
  return response.ok() ? await response.json() : null;
}

export async function findViewIdByName(request, name) {
  const response = await request.get(`${apiBase()}/api/${orgId()}/savedviews`, {
    headers: getAuthHeaders(),
  });
  expect(response.status(), "the saved views list must load").toBe(200);
  const views = (await response.json()).views || [];
  return views.find((v) => v.view_name === name)?.view_id ?? null;
}

export class TracesExplorerFixesPage {
  constructor(page) {
    this.page = page;
    this.queryEditor = "#traces-query-editor";
    this.countBadge = '[data-test="traces-count-badge"]';
    this.runButton = '[data-test="logs-search-bar-refresh-btn"]';
    this.moreMenuButton = '[data-test="traces-search-bar-more-menu-btn"]';
    this.savedViewsButton = '[data-test="traces-search-bar-saved-views-btn"]';
    this.pinSavedViewsItem =
      '[data-test="traces-search-bar-menu-pin-saved-views-btn"]';
    this.dialogPrimary = '[data-test="o-dialog-primary-btn"]';
    this.dialogSecondary = '[data-test="o-dialog-secondary-btn"]';
    this.groupsError = '[data-test="traces-groups-error"]';
    this.noEventsQueryError = '[data-test="traces-no-events-query-error"]';
    this.redSqlPanels = '[data-test="traces-red-sql-panels"]';
    this.redFrame = '[data-test="traces-red-frame"]';
    this.metricsDashboard = '[data-test="traces-metrics-dashboard"]';
    this.searchError = '[data-test="traces-search-error-message"]';
    this.queryErrorState = '[data-test="query-error-state"]';
    this.traceGraphChart = '[data-test="trace-details-service-map-chart"]';
  }

  /** Opens Traces on `stream` over `period` by URL; `query` is the filter or SQL to load. */
  async open(
    stream,
    { tab = "spans", query, period = "15m", extra = "" } = {},
  ) {
    const q = query === undefined ? "" : `&query=${b64Url(query)}`;
    await this.page.goto(
      `${apiBase()}/web/traces?org_identifier=${orgId()}&stream=${encodeURIComponent(stream)}&period=${period}&tab=${tab}${q}${extra}`,
    );
    await expect(this.page.locator(this.queryEditor)).toBeVisible({
      timeout: 30000,
    });
    await expect(
      this.page.locator(
        '[data-test="log-search-index-list-select-stream-trigger"]',
      ),
    ).toHaveAttribute("data-test-selected-value", stream, { timeout: 20000 });
  }

  getCountBadge() {
    return this.page.locator(this.countBadge).first();
  }

  async expectCount(text) {
    await expect(this.getCountBadge()).toContainText(text, { timeout: 60000 });
  }

  getRunButton() {
    return this.page.locator(this.runButton);
  }

  getQueryEditorBox() {
    return this.page.locator(this.queryEditor);
  }

  getVisibleEditorLines() {
    return this.page.locator(`${this.queryEditor} .view-line`);
  }

  async typeIntoEditorEnd(text) {
    await this.page
      .locator(`${this.queryEditor} .monaco-editor`)
      .first()
      .click();
    await this.page.keyboard.press("End");
    await this.page.keyboard.insertText(text);
  }

  getGroupsError() {
    return this.page.locator(this.groupsError);
  }

  getNoEventsQueryError() {
    return this.page.locator(this.noEventsQueryError);
  }

  getRedSqlPanels() {
    return this.page.locator(this.redSqlPanels);
  }

  getRedFrame() {
    return this.page.locator(this.redFrame);
  }

  getSearchError() {
    return this.page.locator(this.searchError);
  }

  getQueryErrorState() {
    return this.page.locator(this.queryErrorState);
  }

  /** Decoded SQL of every search POST from now on, with the RED panel name when there is one. */
  recordSearches() {
    const sent = [];
    this.page.on("request", (request) => {
      if (
        request.method() !== "POST" ||
        !/\/_search(_stream)?\b/.test(request.url())
      )
        return;
      let body = {};
      try {
        body = JSON.parse(request.postData() || "{}");
      } catch {
        return;
      }
      const query =
        body.query && typeof body.query === "object" ? body.query : body;
      const raw = String(query.sql ?? "");
      if (!raw) return;
      const encoded =
        body.encoding === "base64" ||
        query.encoding === "base64" ||
        /^[A-Za-z0-9+/=_.-]+$/.test(raw);
      const sql = encoded
        ? Buffer.from(
            raw.replace(/-/g, "+").replace(/_/g, "/").replace(/\./g, "="),
            "base64",
          ).toString("utf8")
        : raw;
      const panel = decodeURIComponent(
        (request.url().match(/panel_name=([^&]+)/) || [])[1] || "",
      );
      sent.push({ sql, panel, url: request.url() });
    });
    return sent;
  }

  /** Every traces/latest(_stream) request from now on, as its `filter` param. */
  recordTraceListFilters(stream) {
    const sent = [];
    this.page.on("request", (request) => {
      const url = new URL(request.url());
      if (
        /\/traces\/latest(_stream)?$/.test(url.pathname) &&
        url.pathname.includes(`/${stream}/`)
      ) {
        sent.push(url.searchParams.get("filter") ?? "");
      }
    });
    return sent;
  }

  async openSavedViewsList() {
    const trigger = this.page.locator(this.savedViewsButton);
    if (!(await trigger.isVisible())) {
      await this.page.locator(this.moreMenuButton).click();
      await this.page.locator(this.pinSavedViewsItem).click();
      await this.page.keyboard.press("Escape");
    }
    await expect(trigger).toBeVisible({ timeout: 15000 });
    await expect(async () => {
      if (
        !(await this.page
          .locator('[data-test="traces-saved-view-content"]')
          .isVisible())
      )
        await trigger.click();
      await expect(
        this.page.locator('[data-test="traces-saved-view-content"]'),
      ).toBeVisible({ timeout: 3000 });
    }).toPass({ timeout: 20000 });
  }

  getSavedViewButton(kind, viewId) {
    return this.page.locator(
      `[data-test="traces-saved-view-${kind}-${viewId}"]`,
    );
  }

  getDialogPrimary() {
    return this.page.locator(this.dialogPrimary).last();
  }

  getDialogSecondary() {
    return this.page.locator(this.dialogSecondary).last();
  }

  async activeElementTestId() {
    return await this.page.evaluate(
      () => document.activeElement?.getAttribute("data-test") ?? "",
    );
  }

  getOpenDialog() {
    return this.page.locator('[role="dialog"], [role="alertdialog"]');
  }

  async createSavedViewFromMoreMenu(name) {
    await this.page.locator(this.moreMenuButton).click();
    await this.page
      .locator('[data-test="traces-search-bar-menu-list-saved-views-btn"]')
      .click();
    await this.page
      .locator('[data-test="traces-search-bar-menu-create-saved-view-btn"]')
      .click();
    const input = this.page.locator(
      '[data-test="traces-saved-view-name-input"] input',
    );
    await expect(input).toBeVisible({ timeout: 10000 });
    await input.fill(name);
    await this.getDialogPrimary().click();
    await expect(input).toHaveCount(0, { timeout: 15000 });
  }

  async openRecentSearches() {
    await this.page
      .locator('[data-test="traces-search-bar-recent-searches-btn"]')
      .click();
  }

  getRecentSearchRow(queryText) {
    return this.page
      .locator('[data-test^="recent-searches-drawer-row-"]')
      .filter({
        has: this.page.locator('[data-test="recent-searches-drawer-query"]', {
          hasText: queryText,
        }),
      })
      .first();
  }

  getResultHeaderCells() {
    return this.page.locator('[data-test="traces-search-result-list"] th');
  }

  async openServicesCatalogTab() {
    await this.page
      .locator('[data-test="traces-search-mode-services-catalog-btn"]')
      .click();
  }

  getCatalogServiceLink(service) {
    return this.page.locator(
      `[data-test="services-catalog-service-link-${service}"]`,
    );
  }

  getCatalogError() {
    return this.page.locator('[data-test="services-catalog-error"]');
  }

  getCatalogEmpty() {
    return this.page.locator('[data-test="services-catalog-empty"]');
  }

  getSidePanelOperation(operation) {
    return this.page
      .locator(
        '[data-test="service-graph-side-panel-operations-table"] [data-test="o2-table-cell-operation"]',
      )
      .filter({ hasText: operation })
      .first();
  }

  getRedPanelCanvas(title) {
    return this.page
      .locator(
        `${this.metricsDashboard} [data-test-panel-title="${title}"] canvas`,
      )
      .first();
  }

  /** Moves onto the middle of a RED panel's chart, then off the dashboard. */
  async hoverRedPanelAndLeave(title) {
    const box = await this.getRedPanelCanvas(title).boundingBox();
    expect(box, `the ${title} chart must be drawn`).not.toBeNull();
    await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {
      steps: 5,
    });
    await this.page.mouse.move(
      box.x + box.width * 0.6,
      box.y + box.height * 0.6,
      { steps: 5 },
    );
    await this.page.mouse.move(
      box.x + box.width / 2,
      box.y + box.height + 200,
      { steps: 5 },
    );
  }

  /** Tree View nodes as { name, parent, value, border }, read from the ECharts instance, since canvas nodes have no DOM. */
  async readTraceGraphTreeNodes() {
    return await this.page.evaluate((selector) => {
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
        const children = [
          ...(Array.isArray(vnode.children) ? vnode.children : []),
          ...(vnode.dynamicChildren || []),
        ];
        for (const child of children) {
          if (child && typeof child === "object") {
            const found = findChart(child, depth + 1);
            if (found) return found;
          }
        }
        return null;
      };
      const chart = findChart(
        /** @type {any} */ (document.querySelector("#app"))?._vnode,
        0,
      );
      const series = chart?.getOption?.()?.series?.[0];
      if (!series || series.type !== "tree") return null;
      const nodes = [];
      const walk = (node, parent) => {
        if (node.name)
          nodes.push({
            name: node.name,
            parent,
            value: node.value,
            border: node.itemStyle?.borderColor ?? null,
          });
        for (const child of node.children || [])
          walk(child, node.name || parent);
      };
      for (const root of series.data || []) walk(root, "");
      return nodes;
    }, this.traceGraphChart);
  }

  isErrorBorder(color) {
    return String(color).toLowerCase() === RED_ERROR_BORDER;
  }

  /** Router push inside the running app, so the page does not reload. */
  async routerPush(path) {
    await this.page.evaluate(
      (to) =>
        /** @type {any} */ (
          document.querySelector("#app")
        )?.__vue_app__.config.globalProperties.$router.push(to),
      path,
    );
  }
}
