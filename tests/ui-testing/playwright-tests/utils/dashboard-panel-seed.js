// Copyright 2026 OpenObserve Inc.
/** REST seeding for dashboard regression specs that need their own streams and a hand-built panel. */
const crypto = require("crypto");
const { getAuthHeaders, getOrgIdentifier, sessionFetch } = require("./cloud-auth.js");
const testLogger = require("./test-logger.js");
const {
  ingestLogRowsAndWaitForCount,
  deleteDashboardQuietly,
  deleteStreamQuietly,
} = require("./regression-seed-api.js");
const { generateHexId } = require("./trace-ingestion.js");
const { stringAttr } = require("./traces-api.js");
const { decodeUrlSafeBase64 } = require("./dashboard-auto-run-fixtures.js");

const BASE = () =>
  (
    process.env.INGESTION_URL ||
    process.env.ZO_BASE_URL ||
    "http://localhost:5080"
  ).replace(/\/$/, "");
const ORG = () => getOrgIdentifier() || process.env.ORGNAME || "default";

const emptyFilter = () => ({
  filterType: "group",
  logicalOperator: "AND",
  conditions: [],
});

/** A run id unique to one spec run, so parallel runs and reruns never share streams or dashboards. */
function newRunId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;
}

const minuteStartMs = (minutesAgo) =>
  (Math.floor(Date.now() / 60000) - minutesAgo) * 60000;

function builderField(alias, column, functionName = null) {
  return {
    label: column,
    alias,
    column,
    color: null,
    functionName,
    args: [{ type: "field", value: { field: column, streamAlias: null } }],
    isDerived: false,
    sortBy: null,
  };
}

function customField(alias) {
  return {
    label: "",
    alias,
    column: alias,
    type: "custom",
    color: null,
    functionName: null,
    args: [],
  };
}

/** A builder-mode SQL query; `query` must be the SQL the builder would write for `x`/`y`/`breakdown`. */
function builderQuery(stream, streamType, query, { x, y, breakdown = [] }) {
  return {
    query,
    vrlFunctionQuery: "",
    customQuery: false,
    fields: {
      stream,
      stream_type: streamType,
      x,
      y,
      z: [],
      breakdown,
      filter: emptyFilter(),
    },
    config: { promql_legend: "" },
  };
}

/** A custom-SQL query whose result columns are the `x` aliases, then `y`, then `breakdown`. */
function customQuery(
  stream,
  streamType,
  query,
  { x = [], y = [], breakdown = [] },
) {
  return {
    query,
    vrlFunctionQuery: "",
    customQuery: true,
    fields: {
      stream,
      stream_type: streamType,
      x: x.map(customField),
      y: y.map(customField),
      z: [],
      breakdown: breakdown.map(customField),
      filter: emptyFilter(),
    },
    config: { promql_legend: "" },
  };
}

function countPerMinuteQuery(stream, streamType) {
  return builderQuery(
    stream,
    streamType,
    `SELECT histogram(_timestamp, '1 minute') as "x_axis_1", count(_timestamp) as "y_axis_1" FROM "${stream}" GROUP BY x_axis_1 ORDER BY x_axis_1 ASC`,
    {
      x: [builderField("x_axis_1", "_timestamp", "histogram")],
      y: [builderField("y_axis_1", "_timestamp", "count")],
    },
  );
}

/** max(`column`) per minute, one series per `breakdown` value. */
function maxPerMinuteByQuery(stream, streamType, column, breakdown) {
  return builderQuery(
    stream,
    streamType,
    `SELECT histogram(_timestamp, '1 minute') as "x_axis_1", max(${column}) as "y_axis_1", ${breakdown} as "breakdown_1" FROM "${stream}" GROUP BY x_axis_1, breakdown_1 ORDER BY x_axis_1 ASC`,
    {
      x: [builderField("x_axis_1", "_timestamp", "histogram")],
      y: [builderField("y_axis_1", column, "max")],
      breakdown: [builderField("breakdown_1", breakdown)],
    },
  );
}

function dailyCountQuery(stream, streamType) {
  const x = builderField("x_axis_1", "_timestamp", "histogram");
  x.args.push({ type: "histogramInterval", value: "1 day" });
  return builderQuery(
    stream,
    streamType,
    `SELECT histogram(_timestamp, '1 day') as "x_axis_1", count(_timestamp) as "y_axis_1" FROM "${stream}" GROUP BY x_axis_1 ORDER BY x_axis_1 ASC`,
    { x: [x], y: [builderField("y_axis_1", "_timestamp", "count")] },
  );
}

/** Raw (unaggregated) level/latency rows for a box plot, with an optional ` WHERE ...` suffix. */
function rawBoxQuery(stream, where = "") {
  return customQuery(
    stream,
    "logs",
    `SELECT level as "x_axis_1", latency as "y_axis_1" FROM "${stream}"${where}`,
    { x: ["x_axis_1"], y: ["y_axis_1"] },
  );
}

function flameGraphQuery(stream) {
  return customQuery(
    stream,
    "logs",
    `SELECT stack, sum(value) AS value FROM "${stream}" GROUP BY stack ORDER BY value DESC`,
    { x: ["stack"], y: ["value"] },
  );
}

let layoutSeq = 0;
function panel(
  id,
  title,
  type,
  queries,
  { config = {}, queryType = "sql", w = 96, h = 16 } = {},
) {
  layoutSeq += 1;
  return {
    id,
    type,
    title,
    description: "",
    queryType,
    config: { show_legends: true, unit: "default", decimals: 2, ...config },
    queries,
    layout: { x: 0, y: (layoutSeq - 1) * h, w, h, i: layoutSeq },
  };
}

/** A full-width (w 192) line panel split into custom trellis cells; `trellis` adds num_of_columns and y_axis_mode. */
function trellisLinePanel(id, query, trellis) {
  return panel(id, `trellis ${trellis.y_axis_mode}`, "line", [query], {
    config: { trellis: { layout: "custom", group_by_y_axis: false, ...trellis } },
    w: 192,
  });
}

function alertListPanel(id, title, config) {
  return {
    id,
    type: "alert-list",
    title,
    description: "",
    queryType: "sql",
    layout: { x: 0, y: 0, w: 96, h: 12, i: 1 },
    queries: [
      {
        query: "",
        customQuery: false,
        fields: {
          stream: "",
          stream_type: "logs",
          x: [],
          y: [],
          z: [],
          filter: {
            filterType: "group",
            logicalOperator: "AND",
            conditions: [],
          },
        },
        config: { promql_legend: "" },
      },
    ],
    config: { show_legends: true, ...config },
  };
}

async function createDashboard(title, panels, { variables = [] } = {}) {
  const res = await sessionFetch(`${BASE()}/api/${ORG()}/dashboards?folder=default`, {
    method: "POST",
    headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({
      version: 8,
      title,
      description: "dashboard regression e2e",
      variables: { list: variables, showDynamicFilters: false },
      tabs: [{ tabId: "default", name: "Default", panels }],
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(`create dashboard ${res.status}: ${JSON.stringify(body)}`);
  const inner = body[`v${body.version}`] || body;
  return inner.dashboardId || inner.dashboard_id;
}

/** The server's `build_type` from the unauthenticated `/config`; throws when it cannot be read. */
async function readBuildType() {
  const res = await fetch(`${BASE()}/config`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.build_type)
    throw new Error(
      `GET /config -> ${res.status}, build_type ${body.build_type}`,
    );
  return body.build_type;
}

async function getDashboard(dashboardId) {
  const res = await sessionFetch(
    `${BASE()}/api/${ORG()}/dashboards/${dashboardId}?folder=default`,
    { headers: getAuthHeaders() },
  );
  const body = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(`get dashboard ${res.status}: ${JSON.stringify(body)}`);
  return body[`v${body.version}`] || body;
}

async function getPanelConfig(dashboardId, panelId) {
  const dashboard = await getDashboard(dashboardId);
  return dashboard.tabs[0].panels.find((p) => p.id === panelId).config;
}

/** The dashboard JSON text with `patch` merged into one panel's config, pretty-printed as the JSON editor shows it. */
function withPanelConfig(dashboardJson, panelId, patch) {
  const json = JSON.parse(dashboardJson);
  const target = json.tabs[0].panels.find((p) => p.id === panelId);
  target.config = { ...target.config, ...patch };
  return JSON.stringify(json, null, 2);
}

async function createAlertFolder(name) {
  const res = await sessionFetch(`${BASE()}/api/v2/${ORG()}/folders/alerts`, {
    method: "POST",
    headers: { ...getAuthHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({ name, description: "dashboard regression e2e" }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok)
    throw new Error(
      `create alert folder ${res.status}: ${JSON.stringify(body)}`,
    );
  return body.folderId || body.folder_id;
}

async function deleteAlertFolder(folderId) {
  if (!folderId) return;
  const res = await sessionFetch(
    `${BASE()}/api/v2/${ORG()}/folders/alerts/${folderId}`,
    { method: "DELETE", headers: getAuthHeaders() },
  );
  if (!res.ok && res.status !== 404)
    testLogger.warn(`cleanup alert folder ${folderId} -> ${res.status}`);
}

async function listDashboardTitles() {
  const res = await sessionFetch(`${BASE()}/api/${ORG()}/dashboards`, {
    headers: getAuthHeaders(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`list dashboards ${res.status}`);
  return (body.dashboards || body.list || []).map(
    (d) => (d[`v${d.version}`] || d).title || d.title,
  );
}

const dashboardUrl = (dashboardId, period = "30m") =>
  `/web/dashboards/view?org_identifier=${ORG()}&dashboard=${dashboardId}&folder=default&period=${period}`;

/** `count` log rows spread over minutes 3..22 ago, each built by `row(i)` on top of its timestamp. */
async function ingestSpreadLogRows(stream, count, row = () => ({})) {
  const rows = Array.from({ length: count }, (_, i) => ({
    _timestamp: (minuteStartMs(3 + (i % 20)) + 1000 + (i % 50) * 100) * 1000,
    ...row(i),
  }));
  await ingestLogRowsAndWaitForCount(stream, rows);
  return rows;
}

/** Log rows over `minutes` minutes where the older the minute, the more rows it holds. */
function rowsOlderMinutesHeavier(minutes) {
  const rows = [];
  for (let k = 0; k < minutes; k++) {
    const minuteAgo = 3 + k;
    for (let i = 0; i < 2 * (k + 1); i++) {
      rows.push({
        _timestamp: (minuteStartMs(minuteAgo) + 1000 + i * 100) * 1000,
        level: i % 2 ? "info" : "error",
        latency: i,
      });
    }
  }
  return rows;
}

/** Custom-SQL heatmap query with x, y and z axes bound to x_axis_1, y_axis_1, z_axis_1. */
function heatmapQuery(stream, sql) {
  const query = customQuery(stream, "logs", sql, {
    x: ["x_axis_1"],
    y: ["y_axis_1"],
  });
  query.fields.z = [{ label: "", alias: "z_axis_1", column: "z_axis_1", type: "custom", color: null, functionName: null, args: [] }];
  return query;
}

/** OTLP payload of one single-span trace per minute 3..22 ago, all from `service`. */
function spreadTracePayload(service) {
  const spans = [];
  for (let m = 3; m <= 22; m++) {
    const startNs = BigInt(minuteStartMs(m) + 20000) * 1000000n;
    spans.push({
      traceId: generateHexId(16),
      spanId: generateHexId(8),
      name: `op-${m}`,
      kind: 2,
      startTimeUnixNano: String(startNs),
      endTimeUnixNano: String(startNs + 5000000n),
      attributes: [],
      status: { code: 1 },
    });
  }
  return {
    resourceSpans: [
      {
        resource: { attributes: [stringAttr("service.name", service)] },
        scopeSpans: [{ scope: { name: "e2e" }, spans }],
      },
    ],
  };
}

function decodeSqlItem(sql, encoding) {
  return encoding === "base64" ? decodeUrlSafeBase64(sql) : sql;
}

/** Records every `_search_multi_stream` POST the page sends: its `type` and decoded SQL list. */
function trackMultiStreamSearches(context) {
  const searches = [];
  context.on("request", (req) => {
    if (req.method() !== "POST") return;
    const url = new URL(req.url());
    if (!url.pathname.endsWith("/_search_multi_stream")) return;
    let body = {};
    try {
      body = JSON.parse(req.postData() || "{}");
    } catch {
      body = {};
    }
    const query =
      body.query && typeof body.query === "object" ? body.query : body;
    const items = (Array.isArray(query.sql) ? query.sql : [query.sql]).filter(
      Boolean,
    );
    const sqls = items.map((item) =>
      decodeSqlItem(
        typeof item === "string" ? item : item.sql || "",
        body.encoding,
      ),
    );
    searches.push({ type: url.searchParams.get("type"), sqls });
  });
  return searches;
}

async function cleanupDashboardAndStreams(dashboardIds, streams) {
  for (const id of dashboardIds.filter(Boolean))
    await deleteDashboardQuietly(id);
  for (const [name, type] of streams) await deleteStreamQuietly(name, type);
  testLogger.info("Dashboard regression fixtures cleaned up", {
    dashboards: dashboardIds.length,
    streams: streams.length,
  });
}

module.exports = {
  ORG,
  newRunId,
  minuteStartMs,
  builderField,
  builderQuery,
  customQuery,
  countPerMinuteQuery,
  maxPerMinuteByQuery,
  dailyCountQuery,
  rawBoxQuery,
  flameGraphQuery,
  panel,
  trellisLinePanel,
  alertListPanel,
  createDashboard,
  getDashboard,
  getPanelConfig,
  withPanelConfig,
  readBuildType,
  dashboardUrl,
  createAlertFolder,
  deleteAlertFolder,
  listDashboardTitles,
  ingestSpreadLogRows,
  rowsOlderMinutesHeavier,
  heatmapQuery,
  spreadTracePayload,
  trackMultiStreamSearches,
  cleanupDashboardAndStreams,
};
