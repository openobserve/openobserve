// REST seeding for the chart-point explorer spec (PR #16428): one logs, one traces and one metrics
// stream of its own, and one dashboard whose four panels each open a different explorer.
const path = require('path');
const { getAuthHeaders, getOrgIdentifier, isCloudEnvironment, sessionFetch } = require('../../utils/cloud-auth.js');
const testLogger = require('../../utils/test-logger.js');
const { ingestLogRowsAndWaitForCount, deleteDashboardQuietly, deleteStreamQuietly } = require('../../utils/regression-seed-api.js');
const { ingestOtlpTraces, waitForSearch, stringAttr } = require('../../utils/traces-api.js');
const { postRows, waitForInstantQuery } = require('../../utils/metrics-explore-seed.js');
const { generateHexId } = require('../../utils/trace-ingestion.js');

const BASE = () => (process.env.INGESTION_URL || process.env.ZO_BASE_URL || 'http://localhost:5080').replace(/\/$/, '');
const ORG = () => getOrgIdentifier() || process.env.ORGNAME || 'default';

const LEVELS = ['error', 'info', 'warn'];
// Every whole minute in [FIRST_MIN, LAST_MIN] ago holds data, inside the dashboard's 30m window.
const FIRST_MIN = 3;
const LAST_MIN = 22;
const MINUTES = LAST_MIN - FIRST_MIN + 1;
const ROWS_PER_LEVEL_PER_MIN = 2;
const METRIC_HOST = 'pe-host-a';

const PANELS = {
  logsBar: 'pe logs by level',
  logsPie: 'pe logs pie',
  tracesBar: 'pe traces per minute',
  metricsBar: 'pe gauge',
};

/** Stream and metric names unique to one spec run, so parallel runs and reruns never share rows. */
function newRun() {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  return {
    id,
    logsStream: `e2e_pe_logs_${id}`,
    tracesStream: `e2e_pe_traces_${id}`,
    metric: `e2e_pe_gauge_${id}`,
    dashboardTitle: `e2e_point_explorer_${id}`,
    dashboardId: null,
  };
}

const minuteStartMs = (minutesAgo) => (Math.floor(Date.now() / 60000) - minutesAgo) * 60000;

/** ROWS_PER_LEVEL_PER_MIN rows of each level in every minute, at :10 and :40 so none sits on a bucket edge. */
function logRows(run) {
  const rows = [];
  for (let m = FIRST_MIN; m <= LAST_MIN; m++) {
    const start = minuteStartMs(m);
    LEVELS.forEach((level) => {
      for (let k = 0; k < ROWS_PER_LEVEL_PER_MIN; k++) {
        rows.push({
          _timestamp: (start + 10000 + k * 30000) * 1000,
          level,
          service: 'pe-svc',
          message: `pe-${run.id} ${level} minute ${m} row ${k}`,
        });
      }
    });
  }
  return rows;
}

/** One single-span trace in every minute, so each bar of the traces panel holds exactly one trace. */
function tracePayload() {
  const spans = [];
  for (let m = FIRST_MIN; m <= LAST_MIN; m++) {
    const startNs = BigInt(minuteStartMs(m) + 20000) * 1000000n;
    spans.push({
      traceId: generateHexId(16),
      spanId: generateHexId(8),
      name: `pe-op-${String(m).padStart(2, '0')}`,
      kind: 2,
      startTimeUnixNano: String(startNs),
      endTimeUnixNano: String(startNs + 5000000n),
      attributes: [],
      status: { code: 1 },
    });
  }
  return {
    resourceSpans: [{
      resource: { attributes: [stringAttr('service.name', 'pe-trace-svc')] },
      scopeSpans: [{ scope: { name: 'e2e' }, spans }],
    }],
  };
}

/** A flat gauge every 30 s, so every PromQL bar has the same full height. */
function metricRows(run) {
  const rows = [];
  for (let s = FIRST_MIN * 60; s <= LAST_MIN * 60 + 120; s += 30) {
    rows.push({ __name__: run.metric, __type__: 'gauge', host: METRIC_HOST, _timestamp: Date.now() - s * 1000, value: 50 });
  }
  return rows;
}

const field = (alias, column, functionName = null) => ({
  label: column,
  alias,
  column,
  color: null,
  functionName,
  args: [{ type: 'field', value: { field: column, streamAlias: null } }],
  isDerived: false,
  sortBy: null,
});

const emptyFilter = { filterType: 'group', logicalOperator: 'AND', conditions: [] };

function sqlQuery(stream, streamType, query, { x, y, breakdown = [] }) {
  return {
    query,
    vrlFunctionQuery: '',
    customQuery: false,
    fields: { stream, stream_type: streamType, x, y, z: [], breakdown, filter: emptyFilter },
    config: { promql_legend: '' },
  };
}

function timeBarQuery(stream, streamType, withLevel) {
  const select = [
    `histogram(_timestamp, '1 minute') as "x_axis_1"`,
    'count(_timestamp) as "y_axis_1"',
    ...(withLevel ? ['level as "breakdown_1"'] : []),
  ].join(', ');
  const groupBy = withLevel ? 'x_axis_1, breakdown_1' : 'x_axis_1';
  return sqlQuery(
    stream,
    streamType,
    `SELECT ${select} FROM "${stream}" GROUP BY ${groupBy} ORDER BY x_axis_1 ASC`,
    {
      x: [field('x_axis_1', '_timestamp', 'histogram')],
      y: [field('y_axis_1', '_timestamp', 'count')],
      breakdown: withLevel ? [field('breakdown_1', 'level')] : [],
    },
  );
}

let layoutSeq = 0;
function panel(id, title, type, queryType, queries, x, y) {
  return {
    id,
    type,
    title,
    description: '',
    queryType,
    config: { show_legends: false, unit: 'default', decimals: 0 },
    queries,
    layout: { x, y, w: 96, h: 16, i: ++layoutSeq },
  };
}

function dashboardPayload(run) {
  return {
    version: 8,
    title: run.dashboardTitle,
    description: 'chart point explorers e2e (PR #16428)',
    variables: { list: [], showDynamicFilters: false },
    tabs: [{
      tabId: 'default',
      name: 'Default',
      panels: [
        panel('Panel_pe_logs', PANELS.logsBar, 'stacked', 'sql', [timeBarQuery(run.logsStream, 'logs', true)], 0, 0),
        panel('Panel_pe_pie', PANELS.logsPie, 'pie', 'sql', [
          sqlQuery(run.logsStream, 'logs', `SELECT level as "x_axis_1", count(_timestamp) as "y_axis_1" FROM "${run.logsStream}" GROUP BY x_axis_1`, {
            x: [field('x_axis_1', 'level')],
            y: [field('y_axis_1', '_timestamp', 'count')],
          }),
        ], 96, 0),
        panel('Panel_pe_traces', PANELS.tracesBar, 'bar', 'sql', [timeBarQuery(run.tracesStream, 'traces', false)], 0, 16),
        panel('Panel_pe_metrics', PANELS.metricsBar, 'bar', 'promql', [{
          query: run.metric,
          customQuery: true,
          fields: { stream: run.metric, stream_type: 'metrics', x: [], y: [], z: [], filter: emptyFilter },
          config: { promql_legend: '', query_type: 'range' },
        }], 96, 16),
      ],
    }],
  };
}

async function createDashboard(payload) {
  const res = await sessionFetch(`${BASE()}/api/${ORG()}/dashboards?folder=default`, {
    method: 'POST',
    headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`create dashboard ${res.status}: ${JSON.stringify(body)}`);
  const inner = body[`v${body.version}`] || body;
  return inner.dashboardId || inner.dashboard_id;
}

/** APIRequestContext for seeding; on cloud the ingest-only passcode cannot search, so it carries the saved login session. */
function newSeedRequestContext(playwright) {
  return playwright.request.newContext(isCloudEnvironment() ? { storageState: path.join(__dirname, '../../utils/auth/user.json') } : {});
}

/** Seed the three streams, wait until each is searchable, then create the dashboard. `request` is an APIRequestContext. */
async function seedPointExplorerData(request, run) {
  const rows = logRows(run);
  await ingestLogRowsAndWaitForCount(run.logsStream, rows);

  await ingestOtlpTraces(request, run.tracesStream, tracePayload(), { message: 'Precondition: point-explorer traces must ingest' });
  await waitForSearch(request, `SELECT trace_id FROM "${run.tracesStream}"`, {
    expected: MINUTES,
    message: `Precondition: ${MINUTES} seeded traces must be searchable`,
  });

  await postRows(request, metricRows(run));
  await waitForInstantQuery(request, run.metric);

  run.dashboardId = await createDashboard(dashboardPayload(run));
  testLogger.info('Point-explorer fixtures seeded', { dashboard: run.dashboardId, logs: rows.length });
  return run;
}

async function cleanupPointExplorerData(run) {
  if (run.dashboardId) await deleteDashboardQuietly(run.dashboardId);
  await deleteStreamQuietly(run.logsStream, 'logs');
  await deleteStreamQuietly(run.tracesStream, 'traces');
  await deleteStreamQuietly(run.metric, 'metrics');
}

const dashboardUrl = (run) =>
  `/web/dashboards/view?org_identifier=${ORG()}&dashboard=${run.dashboardId}&folder=default&period=30m`;

module.exports = {
  LEVELS,
  MINUTES,
  ROWS_PER_LEVEL_PER_MIN,
  METRIC_HOST,
  PANELS,
  newRun,
  newSeedRequestContext,
  seedPointExplorerData,
  cleanupPointExplorerData,
  dashboardUrl,
};
