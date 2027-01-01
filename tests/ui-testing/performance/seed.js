// The same rows and dashboards for both builds, so any difference comes from the UI alone.
const { createDashboard, deleteDashboard, deleteLogStream, ingestLogRows } = require('../playwright-tests/utils/dashboard-seed-api.js');

const TABLE_ROWS = 5000;
const CHART_PANELS = 24;
const REFRESH_PANELS = 6;
const MINUTE_MS = 60_000;
const SERVICES = ['auth', 'cart', 'checkout', 'ingress', 'payments', 'search'];
const LEVELS = ['info', 'info', 'info', 'warn', 'error'];

function logRows(startMs, endMs) {
  const stepUs = ((endMs - startMs) * 1000) / TABLE_ROWS;
  return Array.from({ length: TABLE_ROWS }, (_, i) => ({
    _timestamp: Math.round(startMs * 1000 + i * stepUs),
    level: LEVELS[i % LEVELS.length],
    service: SERVICES[i % SERVICES.length],
    pod: `${SERVICES[i % SERVICES.length]}-${i % 10}`,
    status: [200, 201, 304, 404, 500][i % 5],
    duration_ms: 5 + ((i * 37) % 900),
    region: ['ap-south-1', 'eu-west-1', 'us-east-1'][i % 3],
    trace_id: i.toString(16).padStart(32, '0'),
    message: `request ${i} handled by ${SERVICES[i % SERVICES.length]} for user ${(i * 7) % 5000}`,
  }));
}

const field = (alias, column, functionName = null) => ({ label: column, alias, column, color: null, type: 'build', functionName, args: [], isDerived: false, havingConditions: [] });

function panel(i, type, query, axes, layout) {
  return {
    id: `Panel_${i}`,
    type,
    title: `panel ${i}`,
    description: '',
    queryType: 'sql',
    config: { show_legends: true },
    queries: [{ query, vrlFunctionQuery: '', customQuery: true, fields: { stream_type: 'logs', z: [], breakdown: [], filter: { filterType: 'group', logicalOperator: 'AND', conditions: [] }, ...axes }, config: { promql_legend: '' } }],
    layout: { i, ...layout },
  };
}

function chartPanel(stream, i) {
  const layout = { x: ((i - 1) % 3) * 64, y: Math.floor((i - 1) / 3) * 18, w: 64, h: 18 };
  if (i % 3 === 0) {
    const sql = `SELECT service as "x_axis_1", count(_timestamp) as "y_axis_1" FROM "${stream}" GROUP BY x_axis_1 ORDER BY x_axis_1`;
    return panel(i, 'bar', sql, { stream, x: [field('x_axis_1', 'service')], y: [field('y_axis_1', '_timestamp', 'count')] }, layout);
  }
  const sql = `SELECT histogram(_timestamp, '1 minute') as "x_axis_1", avg(duration_ms) as "y_axis_1", pod as "breakdown_1" FROM "${stream}" GROUP BY x_axis_1, breakdown_1 ORDER BY x_axis_1`;
  const axes = { stream, x: [field('x_axis_1', '_timestamp', 'histogram')], y: [field('y_axis_1', 'duration_ms', 'avg')], breakdown: [field('breakdown_1', 'pod')] };
  return panel(i, 'line', sql, axes, layout);
}

function tablePanel(stream) {
  const columns = ['level', 'service', 'pod', 'status', 'duration_ms', 'region', 'trace_id', 'message'];
  const sql = `SELECT _timestamp as "x_axis_1", ${columns.map((c, i) => `${c} as "y_axis_${i + 1}"`).join(', ')} FROM "${stream}" ORDER BY _timestamp LIMIT ${TABLE_ROWS}`;
  const axes = { stream, x: [field('x_axis_1', '_timestamp')], y: columns.map((c, i) => field(`y_axis_${i + 1}`, c)) };
  return panel(1, 'table', sql, axes, { x: 0, y: 0, w: 192, h: 30 });
}

const dashboard = (title, panels) => ({
  version: 8,
  title,
  description: '',
  tabs: [{ tabId: 'default', name: 'Default', panels }],
  variables: { list: [], showDynamicFilters: false },
  defaultDatetimeDuration: { type: 'relative', relativeTimePeriod: '1h' },
});

/** Returns the page URLs the checks open, and a cleanup that removes everything created here. */
async function seed(page) {
  const stamp = Date.now().toString(36);
  const stream = `ui_perf_${stamp}`;
  const endMs = Date.now() - MINUTE_MS;
  const startMs = endMs - 30 * MINUTE_MS;
  const ids = [];
  const cleanup = async () => {
    for (const id of ids) await deleteDashboard(page, id);
    await deleteLogStream(page, stream);
  };
  try {
    await ingestLogRows(page, stream, logRows(startMs, endMs));
    const charts = Array.from({ length: CHART_PANELS }, (_, i) => chartPanel(stream, i + 1));
    ids.push(await createDashboard(page, dashboard(`ui perf charts ${stamp}`, charts)));
    ids.push(await createDashboard(page, dashboard(`ui perf table ${stamp}`, [tablePanel(stream)])));
    ids.push(await createDashboard(page, dashboard(`ui perf refresh ${stamp}`, charts.slice(0, REFRESH_PANELS))));
  } catch (error) {
    await cleanup();
    throw error;
  }
  const org = `org_identifier=${process.env.ORGNAME || 'default'}`;
  const range = `from=${startMs * 1000}&to=${endMs * 1000}`;
  const view = (id, time) => `/web/dashboards/view?${org}&dashboard=${id}&folder=default&tab=default&${time}`;
  const urls = {
    login: '/web/login',
    home: `/web/?${org}`,
    logs: `/web/logs?${org}&stream_type=logs&stream=${stream}&${range}&refresh=0&sql_mode=false&type=stream_explorer`,
    traces: `/web/traces?${org}`,
    alerts: `/web/alerts?${org}`,
    streams: `/web/streams?${org}`,
    charts: view(ids[0], range),
    table: view(ids[1], range),
    refresh: view(ids[2], 'period=1h&refresh=5s'),
  };
  return { urls, cleanup };
}

module.exports = { REFRESH_PANELS, TABLE_ROWS, seed };
