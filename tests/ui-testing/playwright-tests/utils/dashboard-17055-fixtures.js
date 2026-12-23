// Copyright 2026 OpenObserve Inc.
/** Panels, dashboards and request tracking for the openobserve#17055 dashboard regression specs. */
const seed = require("./dashboard-panel-seed.js");
const { pinnedCountDashboard } = require("./dashboard-seed-api.js");

const DRILLDOWN_NAME = "to logs";

const histogramX = () => seed.builderField("x_axis_1", "_timestamp", "histogram");
const countY = () => seed.builderField("y_axis_1", "_timestamp", "count");

/** `ys` per minute, one series per value of `column`, in the shape the v8 builder saves. */
function perMinuteByQuery(stream, column, ys = [countY()]) {
  const measures = ys.map((y) => `${y.functionName}(${y.column}) as "${y.alias}"`).join(", ");
  return seed.builderQuery(
    stream,
    "logs",
    `SELECT histogram(_timestamp, '1 minute') as "x_axis_1", ${measures}, ${column} as "breakdown_1" FROM "${stream}" GROUP BY x_axis_1, breakdown_1 ORDER BY x_axis_1 ASC`,
    { x: [histogramX()], y: ys, breakdown: [seed.builderField("breakdown_1", column)] },
  );
}

/** A second y-axis, which halves the series the first one may draw. */
const maxY = (column) => seed.builderField("y_axis_2", column, "max");

/** Go To Logs in auto mode, opened in a new tab so the dashboard stays put. */
function logsDrilldown() {
  return {
    name: DRILLDOWN_NAME,
    type: "logs",
    targetBlank: true,
    findBy: "name",
    data: {
      logsMode: "auto",
      logsQuery: "",
      url: "",
      folder: "",
      dashboard: "",
      tab: "",
      passAllVariables: true,
      variables: [{ name: "", value: "" }],
    },
  };
}

/** `rows` log rows inside one minute bucket, so each breakdown value draws exactly one point. */
function oneBucketRows(count, row) {
  const start = seed.minuteStartMs(5) + 1000;
  return Array.from({ length: count }, (_, i) => ({ _timestamp: (start + i * 10) * 1000, ...row(i) }));
}

function rawTableQuery(stream) {
  return seed.customQuery(stream, "logs", `SELECT n as "n", msg as "msg" FROM "${stream}"`, {
    x: ["n"],
    y: ["msg"],
  });
}

function promqlPanel(id, title, promql, metric) {
  const query = {
    query: promql,
    customQuery: true,
    vrlFunctionQuery: "",
    fields: {
      stream: metric,
      stream_type: "metrics",
      x: [],
      y: [],
      z: [],
      filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
    },
    config: { promql_legend: "", query_type: "range" },
  };
  return seed.panel(id, title, "line", [query], { queryType: "promql" });
}

function customVariable(name, value) {
  return {
    type: "custom",
    name,
    label: name,
    value,
    options: [{ label: value, value, selected: true }],
    multiSelect: false,
    hideOnDashboard: false,
    escapeSingleQuotes: false,
    scope: "global",
    tabs: [],
    panels: [],
  };
}

/** Collects the PromQL each panel sends, keyed by panel id. */
function trackPanelPromql(page) {
  const queries = {};
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.pathname.endsWith("/prometheus/api/v1/query_range")) return;
    queries[url.searchParams.get("panel_id")] = url.searchParams.get("query");
  });
  return queries;
}

/** A dashboard whose saved default time range is the past hour. */
function hourDefaultDashboard(title) {
  return {
    ...pinnedCountDashboard(title),
    defaultDatetimeDuration: { type: "relative", relativeTimePeriod: "1h" },
  };
}

/** A v1 dashboard as old exports carry it: panels, but no `layouts` list. */
function layoutlessV1Dashboard(title) {
  return {
    version: 1,
    title,
    description: "",
    role: "",
    owner: "",
    created: new Date().toISOString(),
    panels: [
      {
        id: "Panel_v1_17055",
        type: "bar",
        fields: {
          stream: "e2e_automate",
          stream_type: "logs",
          x: [{ label: "Timestamp", alias: "x_axis_1", column: "_timestamp", color: null, aggregationFunction: "histogram" }],
          y: [{ label: "Count", alias: "y_axis_1", column: "_timestamp", color: "#5960b2", aggregationFunction: "count" }],
          filter: [],
        },
        config: { title: "v1 panel", description: "", show_legends: true, legends_position: null, promql_legend: "" },
        query: 'SELECT histogram(_timestamp) as "x_axis_1", count(_timestamp) as "y_axis_1" FROM "e2e_automate" GROUP BY x_axis_1',
        queryType: "sql",
        customQuery: false,
      },
    ],
  };
}

const emptyV8Dashboard = (title) => ({
  version: 8,
  title,
  description: "",
  tabs: [{ tabId: "default", name: "Default", panels: [] }],
});

module.exports = {
  DRILLDOWN_NAME,
  countY,
  maxY,
  perMinuteByQuery,
  logsDrilldown,
  oneBucketRows,
  rawTableQuery,
  promqlPanel,
  customVariable,
  trackPanelPromql,
  hourDefaultDashboard,
  layoutlessV1Dashboard,
  emptyV8Dashboard,
};
