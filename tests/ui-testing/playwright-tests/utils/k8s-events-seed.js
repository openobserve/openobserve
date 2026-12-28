const { expect } = require('@playwright/test');
const { getAuthHeaders } = require('./cloud-auth.js');
const { ingestBase } = require('./ingest-url.js');
const { waitForSearch } = require('./traces-api.js');

const baseUrl = () => (process.env.INGESTION_URL || process.env.ZO_BASE_URL).replace(/\/$/, '');

/** One Warning event; body_object is a JSON string, which every flatten level stores as a single column. */
function k8sEventRow({ id, note, cluster, ageMs = 60 * 1000 }) {
  const object = {
    kind: 'Event',
    type: 'Warning',
    reason: 'BackOff',
    note,
    metadata: { name: `checkout-7f9c.${id}`, namespace: 'shop', uid: `uid-${id}` },
    regarding: { kind: 'Pod', name: 'checkout-7f9c', namespace: 'shop', uid: `pod-${id}` },
    reportingController: 'kubelet',
  };
  return {
    _timestamp: (Date.now() - ageMs) * 1000,
    event_name: `checkout-7f9c.${id}`,
    k8s_namespace_name: 'shop',
    ...(cluster ? { k8s_cluster: cluster } : {}),
    body_object: JSON.stringify(object),
  };
}

async function ingestK8sEvents(request, org, rows, stream = 'k8s_events') {
  const res = await request.post(`${ingestBase(baseUrl())}/api/${org}/${stream}/_json`, {
    headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
    data: rows,
  });
  expect(res.ok(), `Precondition: k8s events must ingest (HTTP ${res.status()})`).toBe(true);
  const names = rows.map((r) => `'${r.event_name}'`).join(', ');
  await waitForSearch(request, `SELECT event_name FROM "${stream}" WHERE event_name IN (${names})`, {
    org,
    type: 'logs',
    // The search window must reach back to the oldest row, which may be older than the default hour.
    startUs: Math.min(...rows.map((r) => r._timestamp)) - 60 * 1000 * 1000,
    expected: rows.length,
    message: 'Precondition: k8s events must become searchable',
  });
}

/** One node-usage gauge per cluster, so the explorer lists each cluster as reporting; without it an events-only cluster reads as offline. */
async function ingestK8sClusterMetrics(request, org, clusters) {
  const points = [4, 3, 2, 1, 0].map((minutesAgo) => String(BigInt(Date.now() - minutesAgo * 60 * 1000) * 1_000_000n));
  const metrics = [{
    name: 'k8s_node_cpu_usage',
    gauge: {
      dataPoints: clusters.flatMap((cluster) => points.map((timeUnixNano) => ({
        timeUnixNano,
        asDouble: 0.5,
        attributes: [
          { key: 'k8s_cluster', value: { stringValue: cluster } },
          { key: 'k8s_node_name', value: { stringValue: `${cluster}-node` } },
        ],
      }))),
    },
  }];
  const res = await request.post(`${ingestBase(baseUrl())}/api/${org}/v1/metrics`, {
    headers: { ...getAuthHeaders(), 'Content-Type': 'application/json' },
    data: { resourceMetrics: [{ resource: { attributes: [] }, scopeMetrics: [{ scope: { name: 'e2e' }, metrics }] }] },
  });
  expect(res.ok(), `Precondition: cluster metrics must ingest (HTTP ${res.status()})`).toBe(true);
}

module.exports = { k8sEventRow, ingestK8sEvents, ingestK8sClusterMetrics };
