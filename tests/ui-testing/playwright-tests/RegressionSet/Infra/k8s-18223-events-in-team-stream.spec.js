// The Kubernetes explorer reads a cluster's events from a team stream such as team_a_k8s_events, and says which stream it searched (#18223).

const { test, expect } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { generateHexId } = require('../../utils/trace-ingestion.js');
const { k8sEventRow, ingestK8sEvents, ingestK8sClusterMetrics } = require('../../utils/k8s-events-seed.js');

// An own org, so no k8s_events stream and no other spec's clusters exist beside the two team streams.
// Each cluster also reports a metric: a cluster seen only in events reads as offline and hides the Events view.
const K8S_ORG = 'e2e18223k8s';
const CLUSTER_A = 'e2e-18223-a';
const CLUSTER_B = 'e2e-18223-b';
const STREAM_A = 'team_a_k8s_events';
const STREAM_B = 'team_b_k8s_events';
// The page opens on the last hour, so a three-hour-old event is in the stream but outside the range.
const THREE_HOURS_MS = 3 * 60 * 60 * 1000;

test.describe('Kubernetes events in a team stream (#18223)', () => {
  test.describe.configure({ mode: 'default' });
  const id = generateHexId(6);
  const noteA = `Back-off restarting failed container e2e-18223-${id}`;

  test.beforeAll(async ({ request }) => {
    await ingestK8sClusterMetrics(request, K8S_ORG, [CLUSTER_A, CLUSTER_B]);
    await ingestK8sEvents(request, K8S_ORG, [k8sEventRow({ id: `a${id}`, note: noteA, cluster: CLUSTER_A })], STREAM_A);
    await ingestK8sEvents(request, K8S_ORG, [k8sEventRow({ id: `b${id}`, note: `old e2e-18223-${id}`, cluster: CLUSTER_B, ageMs: THREE_HOURS_MS })], STREAM_B);
  });

  test.beforeEach(async ({}, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test('a cluster whose events live in team_a_k8s_events lists them and shows the Source chip', {
    tag: ['@bug-18223', '@P1', '@regression', '@infraRegression'],
  }, async ({ page }) => {
    const pm = new PageManager(page);
    await pm.kubernetesPage.open({ org: K8S_ORG, query: { view: 'events', cluster: CLUSTER_A } });
    await pm.kubernetesPage.expectEventsTableContains(noteA);
    await pm.kubernetesPage.expectSourceChip(STREAM_A);
  });

  test('an empty range names the cluster and the stream searched, and Open in Logs pre-fills the cluster', {
    tag: ['@bug-18223', '@P1', '@regression', '@infraRegression'],
  }, async ({ page }) => {
    const pm = new PageManager(page);
    await pm.kubernetesPage.open({ org: K8S_ORG, query: { view: 'events', cluster: CLUSTER_B } });
    await pm.kubernetesPage.expectEventsEmptyNames(CLUSTER_B, STREAM_B);
    await pm.kubernetesPage.expectSourceChip(STREAM_B);

    const logs = await pm.kubernetesPage.openEventsInLogs();
    await logs.waitForLoadState('domcontentloaded');
    const url = new URL(logs.url());
    expect(url.pathname).toMatch(/\/logs$/);
    expect(url.searchParams.get('stream')).toBe(STREAM_B);
    expect(url.searchParams.get('org_identifier')).toBe(K8S_ORG);
    expect(Buffer.from(url.searchParams.get('query') || '', 'base64').toString('utf8')).toBe(`k8s_cluster = '${CLUSTER_B}'`);
  });

  test('an active search keeps the filtered No Events found state, not the stream state', {
    tag: ['@bug-18223', '@P2', '@regression', '@infraRegression'],
  }, async ({ page }) => {
    const pm = new PageManager(page);
    await pm.kubernetesPage.open({ org: K8S_ORG, query: { view: 'events', cluster: CLUSTER_B } });
    await pm.kubernetesPage.expectEventsEmptyNames(CLUSTER_B, STREAM_B);
    await pm.kubernetesPage.listSearch.fill('nothing-matches');
    await expect(pm.kubernetesPage.eventsEmptyFiltered).toContainText('No Events found', { timeout: 15000 });
    await expect(pm.kubernetesPage.eventsEmptyStream).toHaveCount(0);
  });
});
