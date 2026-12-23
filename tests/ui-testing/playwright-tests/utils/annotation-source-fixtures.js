// Seed rows, dashboard payloads and request tracking for the annotation source regression spec (o2-enterprise#4183).

const DEFAULT_TAB = 'default';
const SECOND_TAB = 't2';
const PANEL_A = 'p4183_a';
const PANEL_B = 'p4183_b';
const PANEL_T2 = 'p4183_t2';
const ROW_COUNT = 520;
const HIGH_LATENCY_ROWS = 5;

// More rows than the 500-marker limit, all inside the dashboard's one-hour range.
function annotationRows() {
  const nowUs = Date.now() * 1000;
  return Array.from({ length: ROW_COUNT }, (_, i) => ({
    _timestamp: nowUs - (i + 15) * 4e6,
    service: i % 2 ? 'web' : 'api',
    latency: i < HIGH_LATENCY_ROWS ? 150 + i : 100,
    seq: i,
  }));
}

function linePanel(id, stream, i) {
  return {
    id,
    type: 'line',
    title: id,
    description: '',
    queryType: 'sql',
    config: { show_legends: false },
    queries: [{
      query: `SELECT histogram(_timestamp) as "x_axis_1", count(_timestamp) as "y_axis_1" FROM "${stream}" GROUP BY x_axis_1 ORDER BY x_axis_1 ASC`,
      vrlFunctionQuery: '',
      customQuery: true,
      fields: {
        stream,
        stream_type: 'logs',
        x: [{ label: 'Timestamp', alias: 'x_axis_1', column: '_timestamp', type: 'build', functionName: 'histogram', args: [], color: null }],
        y: [{ label: 'Count', alias: 'y_axis_1', column: '_timestamp', type: 'build', functionName: 'count', args: [], color: null }],
        z: [],
        filter: { filterType: 'group', logicalOperator: 'AND', conditions: [] },
      },
      config: { promql_legend: '' },
    }],
    layout: { x: 0, y: (i - 1) * 12, w: 96, h: 12, i },
  };
}

const emptyFilters = () => ({ filterType: 'group', logicalOperator: 'AND', conditions: [] });

function source(id, overrides) {
  return {
    id,
    name: id,
    color: '#b91c1c',
    enabled: true,
    mode: 'sql',
    streamType: 'logs',
    stream: '',
    filters: emptyFilters(),
    query: '',
    title: 'marker',
    ...overrides,
  };
}

// Each custom SQL carries its source id as an alias, so a captured request maps back to its source.
const taggedSql = (stream, id, tail = '') => `SELECT _timestamp, seq as ${id} FROM "${stream}"${tail}`;

function annotationDashboard(title, stream, annotationSources) {
  return {
    version: 8,
    title,
    description: '',
    variables: { list: [], showDynamicFilters: false },
    tabs: [
      { tabId: DEFAULT_TAB, name: 'Default', panels: [linePanel(PANEL_A, stream, 1), linePanel(PANEL_B, stream, 2)] },
      { tabId: SECOND_TAB, name: 'T2', panels: [linePanel(PANEL_T2, stream, 3)] },
    ],
    annotationSources,
  };
}

// A builder source with a number filter, a source for the second tab only, and one whose panels are all gone.
function tabAwareSources(stream) {
  return [
    source('src_builder', {
      mode: 'builder',
      stream,
      filters: {
        filterType: 'group',
        logicalOperator: 'AND',
        conditions: [{ filterType: 'condition', column: 'latency', operator: '>', value: '140', logicalOperator: 'AND' }],
      },
      title: '{service}',
      panels: [PANEL_A],
    }),
    source('src_t2', { query: taggedSql(stream, 'src_t2'), panels: [PANEL_T2] }),
    source('src_orphan', { query: taggedSql(stream, 'src_orphan'), panels: [] }),
  ];
}

// Oldest first, so the 500 rows kept are not "the latest" ones.
const overLimitSources = (stream) => [
  source('src_dense', { query: taggedSql(stream, 'src_dense', ' ORDER BY _timestamp ASC'), panels: [PANEL_A] }),
];

function decodeSql(body) {
  const sql = body?.query?.sql ?? '';
  if (body?.encoding !== 'base64') return sql;
  return Buffer.from(sql.replace(/\./g, '='), 'base64url').toString('utf8');
}

// Records every search the page sends: endpoint name, decoded SQL, whether it is a panel query, and when it ends.
function trackSearches(page) {
  const searches = [];
  const byRequest = new Map();
  page.on('request', (req) => {
    const url = new URL(req.url());
    const endpoint = url.pathname.split('/').pop();
    if (req.method() !== 'POST' || !endpoint.startsWith('_search')) return;
    let body = null;
    try { body = req.postDataJSON(); } catch { return; }
    const entry = { endpoint, sql: decodeSql(body), panelId: url.searchParams.get('panel_id'), finished: false };
    searches.push(entry);
    byRequest.set(req, entry);
  });
  page.on('requestfinished', (req) => {
    const entry = byRequest.get(req);
    if (entry) entry.finished = true;
  });
  const forSource = (marker) => searches.filter((s) => !s.panelId && s.sql.includes(marker));
  return {
    all: () => searches,
    forSource,
    finishedFor: (marker) => forSource(marker).filter((s) => s.finished),
  };
}

module.exports = {
  DEFAULT_TAB,
  SECOND_TAB,
  PANEL_A,
  PANEL_B,
  PANEL_T2,
  annotationRows,
  annotationDashboard,
  tabAwareSources,
  overLimitSources,
  trackSearches,
};
