// Copyright 2026 OpenObserve Inc.

/**
 * API fixtures for the sectioned Add Alert form specs (Alerts-Form shard): seeded streams,
 * saved-alert read-back, folders, a self-delivering sink destination and cleanup.
 * No expect() here; every helper that a test depends on throws on failure.
 */

const { getAuthHeaders, getOrgIdentifier } = require('./cloud-auth.js');
const { ingestBase } = require('./ingest-url.js');
const { uniqueSuffix } = require('./unique-suffix.js');
const { ingestRows, ingestMetricSamples, waitForSearchable } = require('./auto-run-helpers.js');
const { waitForStreamListed } = require('./data-ingestion.js');

const SECOND_US = 1_000_000;
const MINUTE_US = 60 * SECOND_US;
// Name prefixes cleanup.spec.js sweeps: alerts, folders and destinations under auto_, streams under e2e_afs_.
const ALERT_PREFIX = 'auto_afs_';
const STREAM_PREFIX = 'e2e_afs_';

const baseUrl = () => (process.env.ZO_BASE_URL || 'http://localhost:5080').replace(/\/$/, '');
const org = () => getOrgIdentifier() || 'default';
const v1 = () => `${baseUrl()}/api/${org()}`;
const v2 = () => `${baseUrl()}/api/v2/${org()}`;

const afsName = (kind) => `${ALERT_PREFIX}${kind}_${uniqueSuffix()}`;
const afsStream = (kind) => `${STREAM_PREFIX}${kind}_${uniqueSuffix()}`;

async function call(page, method, url, data) {
    const options = { headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' } };
    if (data !== undefined) options.data = data;
    const response = await page.request[method](url, options);
    const text = await response.text();
    let body = null;
    try {
        body = JSON.parse(text);
    } catch {
        body = null;
    }
    return { status: response.status(), body, text };
}

/**
 * `errors` rows with level=error and latency 900, `infos` rows with level=info and latency 10-14, all `ageMinutes`
 * old and 10 ms apart, so the error rows never straddle a check boundary.
 */
function levelRows({ errors, infos, marker, ageMinutes = 2 }) {
    const base = Date.now() * 1000 - ageMinutes * MINUTE_US;
    const step = 10_000;
    const rows = [];
    for (let i = 0; i < errors; i += 1) {
        rows.push({ _timestamp: base - i * step, level: 'error', latency_ms: 900, marker });
    }
    for (let i = 0; i < infos; i += 1) {
        rows.push({ _timestamp: base - (errors + i) * step, level: 'info', latency_ms: 10 + (i % 5), marker });
    }
    return rows;
}

/** Ingests `rows`, then waits until search returns them all and the stream picker's list has the stream. */
async function seedLogStream(page, stream, rows) {
    await ingestRows(page.request, org(), stream, rows);
    await waitForSearchable(page.request, org(), stream, rows.length);
    if (!(await waitForStreamListed(page, stream, 'logs'))) {
        throw new Error(`seedLogStream: ${stream} never appeared in the logs stream list`);
    }
}

/** Ingests a few gauge samples of `metric` and waits until the metrics stream list has it. */
async function seedGaugeMetric(page, metric) {
    const now = Date.now() * 1000;
    const samples = Array.from({ length: 6 }, (_, i) => ({ ts: now - (i + 1) * MINUTE_US, value: 40 + i, host: 'afs' }));
    await ingestMetricSamples(page.request, metric, samples);
    if (!(await waitForStreamListed(page, metric, 'metrics'))) {
        throw new Error(`seedGaugeMetric: ${metric} never appeared in the metrics stream list`);
    }
}

/** GET /api/v2/{org}/alerts/{id}; `body` is the stored alert when status is 200. */
async function readAlert(page, id) {
    return call(page, 'get', `${v2()}/alerts/${encodeURIComponent(id)}`);
}

async function listAlertsInFolder(page, folder = 'default') {
    const r = await call(page, 'get', `${v2()}/alerts?folder=${encodeURIComponent(folder)}&page_size=1000`);
    if (r.status !== 200) throw new Error(`listAlertsInFolder ${folder}: ${r.status} ${r.text}`);
    return r.body?.list ?? [];
}

async function alertIdByName(page, name, folder = 'default') {
    return (await listAlertsInFolder(page, folder)).find((a) => a.name === name)?.alert_id ?? null;
}

/** POST /api/v2/{org}/alerts; returns the new alert's id or throws with the server's answer. */
async function createAlertViaApi(page, payload, folder = 'default') {
    const r = await call(page, 'post', `${v2()}/alerts?folder=${encodeURIComponent(folder)}`, payload);
    if (r.status !== 200) throw new Error(`createAlertViaApi ${payload.name}: ${r.status} ${r.text}`);
    const id = r.body?.id ?? (await alertIdByName(page, payload.name, folder));
    if (!id) throw new Error(`createAlertViaApi ${payload.name}: saved but no id in the answer or the list`);
    return id;
}

const scheduledTrigger = (threshold) => ({
    period: 10, operator: '>=', threshold, frequency: 10, cron: '',
    frequency_type: 'minutes', silence: 10, timezone: 'UTC', align_time: true,
});

/** A scheduled SQL alert as the form saves one: SQL mode, empty builder conditions. */
function sqlAlertPayload(name, stream, destination) {
    return {
        name, stream_type: 'logs', stream_name: stream, is_real_time: false,
        query_condition: {
            type: 'sql', sql: `SELECT level, count(*) AS cnt FROM "${stream}" WHERE level = 'error' GROUP BY level`,
            conditions: null, promql: null, promql_condition: null, aggregation: null,
            vrl_function: null, search_event_type: null, multi_time_range: [],
        },
        trigger_condition: scheduledTrigger(1),
        destinations: [destination], context_attributes: {}, row_template: '', enabled: false,
    };
}

function promqlAlertPayload(name, metric, destination) {
    return {
        name, stream_type: 'metrics', stream_name: metric, is_real_time: false,
        query_condition: {
            type: 'promql', sql: null, conditions: null, promql: metric,
            promql_condition: { column: 'value', operator: '>=', value: 1 },
            aggregation: null, vrl_function: null, search_event_type: null, multi_time_range: [],
        },
        trigger_condition: scheduledTrigger(1),
        destinations: [destination], context_attributes: {}, row_template: '', enabled: false,
    };
}

/** A real-time alert with one level=error condition. */
function realtimeAlertPayload(name, stream, destination) {
    return {
        name, stream_type: 'logs', stream_name: stream, is_real_time: true,
        query_condition: {
            type: 'custom',
            conditions: {
                version: 2,
                conditions: {
                    filterType: 'group', logicalOperator: 'AND',
                    conditions: [{ filterType: 'condition', column: 'level', operator: '=', value: 'error', logicalOperator: 'AND' }],
                },
            },
            sql: null, promql: null, promql_condition: null, aggregation: null,
            vrl_function: null, search_event_type: null, multi_time_range: [],
        },
        trigger_condition: { ...scheduledTrigger(1), period: 1, frequency: 1, silence: 1 },
        destinations: [destination], context_attributes: {}, row_template: '', enabled: false,
    };
}

/** The saved alert's filter conditions as flat {column, operator, value} rows, V1 list or V2 tree alike. */
function leafConditions(alert) {
    const root = alert?.query_condition?.conditions;
    const tree = root && root.version !== undefined ? root.conditions : root;
    const out = [];
    const walk = (node) => {
        if (!node) return;
        if (Array.isArray(node)) return node.forEach(walk);
        if (Array.isArray(node.conditions)) return node.conditions.forEach(walk);
        if (node.column !== undefined) out.push({ column: node.column, operator: node.operator, value: node.value });
        return undefined;
    };
    walk(tree);
    return out;
}

/** The user-set fields of a stored alert, so two reads compare without server bookkeeping (version, updated_at). */
function comparableAlert(alert) {
    const qc = alert?.query_condition ?? {};
    const tc = alert?.trigger_condition ?? {};
    return {
        name: alert?.name, stream_type: alert?.stream_type, stream_name: alert?.stream_name,
        is_real_time: alert?.is_real_time, enabled: alert?.enabled, destinations: alert?.destinations,
        description: alert?.description ?? '', row_template: alert?.row_template ?? '',
        query_condition: {
            type: qc.type, sql: qc.sql || null, promql: qc.promql || null,
            promql_condition: qc.promql_condition
                ? { column: qc.promql_condition.column, operator: qc.promql_condition.operator, value: qc.promql_condition.value }
                : null,
            aggregation: qc.aggregation ?? null,
            conditions: leafConditions(alert),
        },
        trigger_condition: {
            period: tc.period, frequency: tc.frequency, frequency_type: tc.frequency_type,
            threshold: tc.threshold, operator: tc.operator, silence: tc.silence,
        },
    };
}

/** Deletes alerts over a few passes, so a child refused while its composite stands goes next pass; returns ids left. */
async function deleteAlerts(page, entries) {
    const left = entries.filter((e) => e && e.id);
    for (let pass = 0; pass < 3 && left.length; pass += 1) {
        for (const entry of [...left]) {
            const r = await call(page, 'delete', `${v2()}/alerts/${encodeURIComponent(entry.id)}?folder=${encodeURIComponent(entry.folder || 'default')}`);
            if (r.status < 400 || r.status === 404) left.splice(left.indexOf(entry), 1);
        }
    }
    return left.map((e) => e.id);
}

async function createAlertFolder(page, name) {
    const r = await call(page, 'post', `${v2()}/folders/alerts`, { name, description: '' });
    const id = r.body?.folderId;
    if (r.status !== 200 || !id) throw new Error(`createAlertFolder ${name}: ${r.status} ${r.text}`);
    return id;
}

async function deleteAlertFolder(page, folderId) {
    const r = await call(page, 'delete', `${v2()}/folders/alerts/${encodeURIComponent(folderId)}`);
    return r.status;
}

/**
 * A template and an http destination that post the alert into `sink` on this same instance, so a
 * delivery is a searchable row. The body carries the alert name and the run marker.
 */
async function createSinkDestination(page, { destination, template, sink, marker }) {
    const t = await call(page, 'post', `${v1()}/alerts/templates`, {
        name: template, type: 'http', title: '',
        body: `{"alert_name":"{alert_name}","marker":"${marker}"}`,
    });
    if (t.status !== 200) throw new Error(`createSinkDestination template ${template}: ${t.status} ${t.text}`);
    const d = await call(page, 'post', `${v1()}/alerts/destinations`, {
        name: destination, url: `${ingestBase(baseUrl())}/api/${org()}/${sink}/_json`,
        method: 'post', template, type: 'http', headers: getAuthHeaders(),
    });
    if (d.status !== 200) throw new Error(`createSinkDestination ${destination}: ${d.status} ${d.text}`);
}

async function deleteSinkDestination(page, { destination, template }) {
    const d = await call(page, 'delete', `${v1()}/alerts/destinations/${encodeURIComponent(destination)}`);
    const t = await call(page, 'delete', `${v1()}/alerts/templates/${encodeURIComponent(template)}`);
    return [d.status, t.status];
}

/** Rows delivered into `sink` for `alertName`; 0 while the sink stream does not exist yet. */
async function deliveredRows(page, sink, alertName) {
    const now = Date.now() * 1000;
    const r = await call(page, 'post', `${v1()}/_search?type=logs`, {
        query: {
            sql: `SELECT * FROM "${sink}" WHERE alert_name = '${alertName.replace(/'/g, "''")}'`,
            start_time: now - 60 * MINUTE_US, end_time: now + MINUTE_US, from: 0, size: 100,
        },
    });
    if (r.status !== 200) return [];
    return r.body?.hits ?? [];
}

/** Best-effort stream delete for afterAll; returns the status so a caller can report a leak. */
async function deleteStream(page, stream, type = 'logs') {
    const r = await call(page, 'delete', `${v1()}/streams/${encodeURIComponent(stream)}?type=${type}`);
    return r.status;
}

module.exports = {
    ALERT_PREFIX, STREAM_PREFIX, MINUTE_US,
    afsName, afsStream, levelRows, seedLogStream, seedGaugeMetric,
    readAlert, listAlertsInFolder, alertIdByName, createAlertViaApi,
    sqlAlertPayload, promqlAlertPayload, realtimeAlertPayload, leafConditions, comparableAlert, deleteAlerts,
    createAlertFolder, deleteAlertFolder, createSinkDestination, deleteSinkDestination,
    deliveredRows, deleteStream,
};
