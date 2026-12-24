// service-graph.spec.js
// E2E tests for the Service Graph feature in Traces module
// Tests topology visualization, node/edge detail panels, and telemetry correlation

const fs = require('fs');
const path = require('path');
const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const {
  generateFullTopology,
  generateAllEdgeCases,
  generateErrorFlow,
  ingestTraces,
  waitForServiceGraphData,
  countTopologyNodes,
  SERVICE_GRAPH_READY_FLOOR_MS,
} = require('../utils/service-graph-ingestion.js');
const { ingestOtlpTraces, deleteStream, stringAttr } = require('../utils/traces-api.js');

const SERVICE_GRAPH_WAIT_MS = SERVICE_GRAPH_READY_FLOOR_MS + 120000;

// Same scale as the node border, catalog row and side panel: Healthy < 1%, Degraded 1-5%, Warning >5-10%, Critical > 10%.
const expectedHealth = (errorRate) => {
  if (errorRate > 10) return 'critical';
  if (errorRate > 5) return 'warning';
  if (errorRate >= 1) return 'degraded';
  return 'healthy';
};

test.describe("Service Graph testcases", { tag: '@enterprise' }, () => {
  test.describe.configure({ mode: 'parallel' });

  let pm;
  let topologyEmpty = false;
  let topologyEmptyReason = 'the edge wait succeeded but the node check returned 0 (an API error also reads as 0)';

  test.beforeAll(async ({ browser }, testInfo) => {
    test.setTimeout(SERVICE_GRAPH_WAIT_MS + 180000);
    // Every failed test or retry starts a new worker; this marker stops each one from repeating the full wait for a graph that has not filled.
    const emptyTopologyMarker = path.join(testInfo.project.outputDir, 'service-graph-empty-topology.marker');
    const context = await browser.newContext({
      storageState: 'playwright-tests/utils/auth/user.json',
    });
    const page = await context.newPage();

    try {
      if (fs.existsSync(emptyTopologyMarker)) {
        testLogger.info('=== SERVICE GRAPH SETUP: an earlier wait timed out; checking once ===');
        topologyEmpty = (await countTopologyNodes(page)) === 0;
        topologyEmptyReason = `an earlier wait timed out: ${fs.readFileSync(emptyTopologyMarker, 'utf8')}; one more node check returned 0 (an API error also reads as 0)`;
        return;
      }

      testLogger.info('=== SERVICE GRAPH SETUP: Ingesting trace data ===');
      // Generate traces for full topology + edge cases
      const fullTraces = generateFullTopology({ tracesPerFlow: 3, errorRate: 0.2 });
      const edgeCaseTraces = generateAllEdgeCases();
      const allTraces = [...fullTraces, ...edgeCaseTraces];

      testLogger.info(`Generated ${allTraces.length} traces for ingestion`);

      // Ingest all traces
      await ingestTraces(page, allTraces, { delayMs: 50 });
      // The random error stage leaves user-service with no failed GetProfile in most ingestions;
      // this forced failure keeps its error rate at 25% or more, so it must be accepted.
      const [forced] = (await ingestTraces(page, [generateErrorFlow({ errorStage: 1 })], { delayMs: 0 })).results;
      if (forced.status !== 200 || forced.data?.partial_success?.rejected_spans > 0) {
        throw new Error(`The forced user-service error trace was not accepted: ${JSON.stringify(forced)}`);
      }
      testLogger.info('Trace ingestion complete');

      testLogger.info('Waiting for service graph daemon to process data...');
      const waitResult = await waitForServiceGraphData(page, {
        maxWaitMs: SERVICE_GRAPH_WAIT_MS,
        pollIntervalMs: 10000,
        expectedMinEdges: 10,
      });

      if (waitResult.success) {
        testLogger.info(`Service graph data ready: ${waitResult.edges.length} edges found after ${waitResult.waitedMs}ms`);
        // Additional wait to ensure all nodes are fully created after edges appear
        testLogger.info('Waiting additional 30s for node creation to complete...');
        await new Promise(resolve => setTimeout(resolve, 30000));
      } else {
        testLogger.warn(`Service graph data may be incomplete after ${waitResult.waitedMs}ms - continuing with available data`);
        topologyEmptyReason = waitResult.reason;
        fs.mkdirSync(testInfo.project.outputDir, { recursive: true });
        fs.writeFileSync(emptyTopologyMarker, waitResult.reason);
      }

      // Verify topology data is available
      topologyEmpty = (await countTopologyNodes(page)) === 0;
    } finally {
      await page.close();
      await context.close();
    }
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    // Failing here rather than in beforeAll keeps every test reported as failed instead of "did not run".
    expect(topologyEmpty, `Service graph topology is empty: ${topologyEmptyReason}`).toBe(false);
    pm = new PageManager(page);
    await navigateToBase(page);
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});

    // Set stream filter to 'default' — the test environment may have other streams in localStorage
    await page.evaluate(() => localStorage.setItem('serviceGraph_streamFilter', 'default'));

    testLogger.info('Test setup completed');
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  // ===== P0: SMOKE TESTS =====

  test("P0: Topology API returns expected nodes and edges after ingestion", {
    tag: ['@serviceGraph', '@traces', '@smoke', '@P0', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Verifying topology API data ===');

    const result = await pm.serviceGraphPage.getTopologyViaAPI();
    const data = result.data?.nodes ? result.data : result.data?.data;
    const nodes = data?.nodes || [];
    const edges = data?.edges || [];

    testLogger.info(`API returned: ${nodes.length} nodes, ${edges.length} edges`);

    // Verify minimum expected node count (15 production + edge case services)
    expect(nodes.length).toBeGreaterThanOrEqual(10);
    testLogger.info(`Node count check passed: ${nodes.length} >= 10`);

    // Verify minimum expected edge count
    expect(edges.length).toBeGreaterThanOrEqual(10);
    testLogger.info(`Edge count check passed: ${edges.length} >= 10`);

    // Verify key services exist as nodes
    const nodeLabels = nodes.map(n => n.label || n.id);
    const expectedServices = ['frontend-app', 'api-gateway', 'order-service', 'search-service', 'database'];
    for (const svc of expectedServices) {
      expect(nodeLabels).toContain(svc);
      testLogger.info(`Service '${svc}' found in topology`);
    }
  });

  test("P0: Navigate to service graph and verify chart renders", {
    tag: ['@serviceGraph', '@traces', '@smoke', '@P0', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Navigating to service graph ===');

    // Navigate directly via URL (reliable — avoids stale stream filter from traces page store)
    await pm.serviceGraphPage.navigateToServiceGraphUrl();
    testLogger.info('Navigated to service graph');

    // Service Graph is reachable via the legacy /traces/service-graph route, which now
    // redirects to the canonical /traces?tab=service-graph tab (OSS #13852). Accept either
    // form so this passes both against main (standalone route) and against the redirect PR.
    await expect(page).toHaveURL(/\/traces(\/service-graph|\?.*\btab=service-graph\b)/);
    testLogger.info('URL is the service graph route (standalone or ?tab=service-graph)');

    // Verify chart container is visible
    await pm.serviceGraphPage.expectServiceGraphPageVisible();
    testLogger.info('Service graph chart container is visible');

    // Take a screenshot for visual verification
    await pm.serviceGraphPage.takeGraphScreenshot('graph-view-default');
    testLogger.info('Screenshot captured');
  });

  test("P0: Click node and verify side panel opens with RED charts", {
    tag: ['@serviceGraph', '@traces', '@smoke', '@P0', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Testing node detail panel ===');

    // Step 1: API validation — confirm api-gateway exists in topology
    const node = await pm.serviceGraphPage.findNodeByLabel('api-gateway');
    expect(node).toBeTruthy();
    testLogger.info(`API confirmed api-gateway exists: requests=${node.requests}, error_rate=${node.error_rate}`);

    // Step 2: UI validation — navigate directly to service graph via URL
    await pm.serviceGraphPage.navigateToServiceGraphUrl();
    await pm.serviceGraphPage.expectServiceGraphPageVisible();

    await pm.serviceGraphPage.clickNodeByName('api-gateway');

    // Verify side panel opened
    await pm.serviceGraphPage.expectSidePanelVisible();
    testLogger.info('Side panel is visible');

    // Verify service name
    const serviceName = await pm.serviceGraphPage.getSidePanelServiceName();
    expect(serviceName).toContain('api-gateway');
    testLogger.info(`Service name: ${serviceName}`);

    // Verify RED charts section is visible (Rate/Errors/Duration dashboards)
    await pm.serviceGraphPage.expectRedChartsSectionVisible();
    testLogger.info('RED charts section is visible');
  });

  // ===== P1: FUNCTIONAL TESTS =====

  test("P1: Verify api-gateway node has correct upstream and downstream services", {
    tag: ['@serviceGraph', '@traces', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Verifying api-gateway connections ===');

    // API validation of connections
    const result = await pm.serviceGraphPage.getTopologyViaAPI();
    const data = result.data?.nodes ? result.data : result.data?.data;
    const edges = data?.edges || [];

    // api-gateway upstream: edges where to === 'api-gateway'
    const upstreamEdges = edges.filter(e => e.to === 'api-gateway');
    const upstreamServices = upstreamEdges.map(e => e.from);
    testLogger.info(`api-gateway upstream services: ${upstreamServices.join(', ')}`);
    expect(upstreamServices).toContain('frontend-app');

    // api-gateway downstream: edges where from === 'api-gateway'
    const downstreamEdges = edges.filter(e => e.from === 'api-gateway');
    const downstreamServices = downstreamEdges.map(e => e.to);
    testLogger.info(`api-gateway downstream services: ${downstreamServices.join(', ')}`);

    // Expect at least 4 downstream services
    expect(downstreamServices.length).toBeGreaterThanOrEqual(4);

    // Verify key downstream services
    const expectedDownstream = ['order-service', 'user-service', 'search-service', 'auth-service'];
    for (const svc of expectedDownstream) {
      expect(downstreamServices).toContain(svc);
      testLogger.info(`Downstream '${svc}' confirmed`);
    }
  });

  test("P1: Verify user-service shows the Warning or Critical status its high error rate maps to", {
    tag: ['@serviceGraph', '@traces', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Verifying user-service health status ===');

    // Step 1: API validation, on the rollup the UI reads: the default stream over the past 6 h.
    let node;
    await expect.poll(async () => {
      const endTime = Date.now() * 1000;
      node = await pm.serviceGraphPage.findNodeByLabel('user-service', { stream_name: 'default', start_time: endTime - 6 * 3600 * 1e6, end_time: endTime });
      return node?.error_rate || 0;
    }, { message: 'user-service error rate in the default stream', timeout: 60000, intervals: [5000] }).toBeGreaterThan(5);
    testLogger.info(`user-service node: ${JSON.stringify(node)}`);

    const apiErrorRate = node.error_rate;
    testLogger.info(`user-service error_rate: ${apiErrorRate}`);

    // Step 2: UI validation — click node and check health badge
    await pm.serviceGraphPage.navigateToServiceGraphUrl();
    await pm.serviceGraphPage.expectServiceGraphPageVisible();

    await pm.serviceGraphPage.clickNodeByName('user-service');
    await pm.serviceGraphPage.expectSidePanelVisible();

    const status = await pm.serviceGraphPage.getHealthStatus();
    testLogger.info(`user-service health status: ${status}`);
    expect(status).toBe(expectedHealth(apiErrorRate));

    await pm.serviceGraphPage.closeSidePanel();
  });

  test("P1: Verify search-service shows the Healthy or Degraded status its low error rate maps to", {
    tag: ['@serviceGraph', '@traces', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Verifying search-service health status ===');

    // Step 1: API validation
    const node = await pm.serviceGraphPage.findNodeByLabel('search-service');
    expect(node).toBeTruthy();
    testLogger.info(`search-service node: ${JSON.stringify(node)}`);

    const apiErrorRate = node.error_rate || 0;
    testLogger.info(`search-service error_rate: ${apiErrorRate}`);
    expect(apiErrorRate).toBeLessThanOrEqual(5);

    // Step 2: UI validation — click node and check health badge
    await pm.serviceGraphPage.navigateToServiceGraphUrl();
    await pm.serviceGraphPage.expectServiceGraphPageVisible();

    await pm.serviceGraphPage.clickNodeByName('search-service');
    await pm.serviceGraphPage.expectSidePanelVisible();

    const status = await pm.serviceGraphPage.getHealthStatus();
    testLogger.info(`search-service health status: ${status}`);
    expect(status).toBe(expectedHealth(apiErrorRate));

    await pm.serviceGraphPage.closeSidePanel();
  });

  test("P1: Verify edge connection stats via topology API", {
    tag: ['@serviceGraph', '@traces', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Verifying edge connection stats ===');

    // API validation — confirm edge data exists with expected metrics
    // NOTE: Edge stats are shown via ECharts canvas hover tooltips, not a dedicated
    // DOM panel, so UI interaction is not possible with standard selectors.
    const edge = await pm.serviceGraphPage.findEdge('api-gateway', 'order-service');
    expect(edge).toBeTruthy();
    testLogger.info(`Edge api-gateway → order-service: ${JSON.stringify(edge)}`);

    expect(edge.total_requests).toBeGreaterThan(0);
    testLogger.info(`Total requests: ${edge.total_requests}`);

    // Verify latency metrics exist
    expect(edge.p50_latency_ns).toBeDefined();
    expect(edge.p95_latency_ns).toBeDefined();
    expect(edge.p99_latency_ns).toBeDefined();
    testLogger.info(`P50: ${edge.p50_latency_ns}ns, P95: ${edge.p95_latency_ns}ns, P99: ${edge.p99_latency_ns}ns`);
  });

  test("P1: Switch between Tree View and Graph View", {
    tag: ['@serviceGraph', '@traces', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Testing view mode switching ===');

    await pm.serviceGraphPage.navigateToServiceGraphUrl();
    await pm.serviceGraphPage.expectServiceGraphPageVisible();

    // Default should be Graph View
    const defaultView = await pm.serviceGraphPage.getActiveViewTab();
    testLogger.info(`Default view: ${defaultView}`);
    expect(defaultView).toContain('Graph');

    // Switch to Tree View
    await pm.serviceGraphPage.switchToTreeView();
    const treeView = await pm.serviceGraphPage.getActiveViewTab();
    testLogger.info(`After switch: ${treeView}`);
    expect(treeView).toContain('Tree');

    // Verify tree still renders
    await pm.serviceGraphPage.expectServiceGraphPageVisible();
    await pm.serviceGraphPage.takeGraphScreenshot('tree-view-horizontal');
    testLogger.info('Tree View rendered successfully');

    // Switch back to Graph View
    await pm.serviceGraphPage.switchToGraphView();
    const graphView = await pm.serviceGraphPage.getActiveViewTab();
    expect(graphView).toContain('Graph');
    testLogger.info('Switched back to Graph View successfully');
  });

  test("P1: Show telemetry correlation from node panel via Metrics tab", {
    tag: ['@enterprise', '@serviceGraph', '@traces', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Testing telemetry correlation via Metrics tab ===');

    // Step 1: API validation — confirm api-gateway exists in topology
    const node = await pm.serviceGraphPage.findNodeByLabel('api-gateway');
    expect(node).toBeTruthy();
    testLogger.info('API confirmed api-gateway exists for telemetry test');

    // Step 2: UI — open side panel and click Metrics tab
    await pm.serviceGraphPage.navigateToServiceGraphUrl();
    await pm.serviceGraphPage.expectServiceGraphPageVisible();

    await pm.serviceGraphPage.clickNodeByName('api-gateway');
    await pm.serviceGraphPage.expectSidePanelVisible();
    testLogger.info('Side panel opened for api-gateway');

    // Click Metrics tab and wait for the correlation view to RESOLVE. clickMetricsTabAndWait throws
    // if the metrics panel never renders (a broken tab); it returns whether real metric-stream rows
    // appeared. Distinguishing dashboard-with-data vs zero-stream vs empty vs error is
    // data-dependent (this env seeds only traces, so correlation often yields zero metric streams)
    // and NOT asserted — the smoke check is that the Metrics tab loads and resolves without hanging.
    const streamsPresent = await pm.serviceGraphPage.clickMetricsTabAndWait();
    testLogger.info(`Metrics tab resolved: streamsPresent=${streamsPresent}`);

    if (streamsPresent) {
      // Happy path: correlated metric streams rendered — assert they're visible.
      await pm.serviceGraphPage.expectMetricsStreamsVisible();
      testLogger.info('Metrics correlation streams visible in side panel');
    } else {
      // Resolved to a streamless view (zero-stream dashboard / empty / error) — acceptable.
      testLogger.info('Metrics tab resolved with no correlated streams (acceptable for this data set)');
    }

    await pm.serviceGraphPage.closeSidePanel();
    testLogger.info('Side panel closed');
  });

  test("P1: Refresh button reloads graph data", {
    tag: ['@serviceGraph', '@traces', '@functional', '@P1', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Testing refresh functionality ===');

    await pm.serviceGraphPage.navigateToServiceGraphUrl();
    await pm.serviceGraphPage.expectServiceGraphPageVisible();

    // Click refresh
    await pm.serviceGraphPage.clickRefresh();
    testLogger.info('Clicked refresh button');

    // Wait for graph to reload
    await pm.serviceGraphPage.waitForGraphReload();

    // Verify graph is still visible after refresh
    await pm.serviceGraphPage.expectServiceGraphPageVisible();
    testLogger.info('Graph is visible after refresh');
  });

  // ===== P2: EDGE CASE TESTS =====

  test("P2: Search filter narrows displayed services", {
    tag: ['@serviceGraph', '@traces', '@edge', '@P2', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Testing search filter ===');

    // API validation — confirm api-gateway exists in topology
    const node = await pm.serviceGraphPage.findNodeByLabel('api-gateway');
    expect(node).toBeTruthy();
    testLogger.info('API confirmed api-gateway exists for search filter test');

    await pm.serviceGraphPage.navigateToServiceGraphUrl();
    await pm.serviceGraphPage.expectServiceGraphPageVisible();

    // Type in search box to filter
    await pm.serviceGraphPage.typeInSearchBox('api-gateway');
    testLogger.info('Typed "api-gateway" in search box');

    // Wait for filter to apply (300ms debounce + render)
    await page.waitForTimeout(1000);

    // The graph should still be visible (with filtered nodes)
    await pm.serviceGraphPage.expectServiceGraphPageVisible();

    // Verify the search input retains the filter text
    const inputValue = await pm.serviceGraphPage.getSearchInputValue();
    expect(inputValue).toBe('api-gateway');
    testLogger.info('Search input retains filter text');

    // Clear the filter
    await pm.serviceGraphPage.clearSearchBox();
    await page.waitForTimeout(1000);

    // Verify graph is still visible after clearing
    await pm.serviceGraphPage.expectServiceGraphPageVisible();

    // Verify search box is empty
    const clearedValue = await pm.serviceGraphPage.getSearchInputValue();
    expect(clearedValue).toBe('');
    testLogger.info('Search cleared and graph restored');
  });

  test("P2: Operations tab appears in side panel for a service", {
    tag: ['@serviceGraph', '@traces', '@edge', '@P2', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Testing operations tab in side panel ===');

    // Step 1: API validation — confirm api-gateway has requests
    const node = await pm.serviceGraphPage.findNodeByLabel('api-gateway');
    expect(node).toBeTruthy();
    expect(node.requests).toBeGreaterThan(0);
    testLogger.info(`API confirmed api-gateway has ${node.requests} requests`);

    // Step 2: UI validation — click node and check operations tab
    await pm.serviceGraphPage.navigateToServiceGraphUrl();
    await pm.serviceGraphPage.expectServiceGraphPageVisible();

    await pm.serviceGraphPage.clickNodeByName('api-gateway');
    await pm.serviceGraphPage.expectSidePanelVisible();

    // Verify operations section is visible (default active tab)
    await pm.serviceGraphPage.expectOperationsSectionVisible();
    testLogger.info('Operations section is visible');

    const rowCount = await pm.serviceGraphPage.getOperationsTableRowCount();
    testLogger.info(`Operations table row count: ${rowCount}`);
    expect(rowCount).toBeGreaterThan(0);

    await pm.serviceGraphPage.closeSidePanel();
  });

  test("P2: Close button dismisses side panel", {
    tag: ['@serviceGraph', '@traces', '@edge', '@P2', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Testing side panel close button ===');

    // Step 1: API validation — confirm api-gateway exists
    const node = await pm.serviceGraphPage.findNodeByLabel('api-gateway');
    expect(node).toBeTruthy();
    testLogger.info(`API confirmed api-gateway exists`);

    // Step 2: UI validation — open and close side panel
    await pm.serviceGraphPage.navigateToServiceGraphUrl();
    await pm.serviceGraphPage.expectServiceGraphPageVisible();

    await pm.serviceGraphPage.clickNodeByName('api-gateway');
    await pm.serviceGraphPage.expectSidePanelVisible();
    testLogger.info('Side panel opened');

    // Close the panel
    await pm.serviceGraphPage.closeSidePanel();

    // Verify panel is no longer visible
    await pm.serviceGraphPage.expectSidePanelNotVisible();
    testLogger.info('Side panel closed successfully');
  });

  test("P2: Circular dependency services exist in topology (service-a, service-b, service-c)", {
    tag: ['@serviceGraph', '@traces', '@edge', '@P2', '@all']
  }, async ({ page }) => {
    testLogger.info('=== Verifying edge case: circular dependencies ===');

    // The service graph daemon processes traces in batches. Circular dependency
    // services (service-a/b/c) may not appear in the first topology snapshot.
    // Poll the API until they appear or timeout.
    // NOTE: Edge case services may take longer to appear than production services.
    // Use a longer timeout to allow the daemon to process all ingested traces.
    const circularServices = ['service-a', 'service-b', 'service-c'];
    const maxWaitMs = 120000;
    const pollIntervalMs = 10000;
    const startTime = Date.now();
    let foundCircularNodes = [];
    let nodes = [];
    let edges = [];

    while (Date.now() - startTime < maxWaitMs) {
      const result = await pm.serviceGraphPage.getTopologyViaAPI();
      const data = result.data?.nodes ? result.data : result.data?.data;
      nodes = data?.nodes || [];
      edges = data?.edges || [];
      const nodeLabels = nodes.map(n => n.label || n.id);

      foundCircularNodes = circularServices.filter(svc => nodeLabels.includes(svc));
      testLogger.info(`Poll: ${nodes.length} nodes, ${edges.length} edges, circular services: ${foundCircularNodes.join(', ') || 'none'}`);

      if (foundCircularNodes.length >= 1) break;
      await page.waitForTimeout(pollIntervalMs);
    }

    testLogger.info(`Circular dependency services found: ${foundCircularNodes.join(', ') || 'none'} (after ${Date.now() - startTime}ms)`);
    expect(foundCircularNodes.length).toBeGreaterThanOrEqual(1);

    // Check edges for circular pattern (a→b, b→c, c→a)
    const circularEdges = [
      { from: 'service-a', to: 'service-b' },
      { from: 'service-b', to: 'service-c' },
      { from: 'service-c', to: 'service-a' },
    ];

    let circularEdgesFound = 0;
    for (const ce of circularEdges) {
      const found = edges.find(e => e.from === ce.from && e.to === ce.to);
      if (found) {
        circularEdgesFound++;
        testLogger.info(`Circular edge ${ce.from} → ${ce.to} found`);
      }
    }
    testLogger.info(`Circular edges found: ${circularEdgesFound}/3`);
    expect(circularEdgesFound).toBeGreaterThanOrEqual(1);
  });
});

test.describe('Service Graph stream switch refetches the topology (ENT#1282)', { tag: '@enterprise' }, () => {
  test.describe.configure({ mode: 'serial' });
  const secondStream = `ovn_b_sg_${Date.now().toString(36)}`;

  test.beforeAll(async ({ request }) => {
    const now = Date.now() * 1e6;
    const traceId = [...Array(32)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');
    await ingestOtlpTraces(request, secondStream, {
      resourceSpans: [{
        resource: { attributes: [stringAttr('service.name', 'ovn-b-sg-svc')] },
        scopeSpans: [{ scope: { name: 'ovn-b' }, spans: [{
          traceId, spanId: 'a1b2c3d4e5f60718', name: 'GET /ovn', kind: 2,
          startTimeUnixNano: String(now), endTimeUnixNano: String(now + 5e6),
        }] }],
      }],
    });
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, secondStream).catch(() => {});
  });

  test('switching the stream dropdown fetches that stream topology without re-clicking Graph View, and switching back refetches the first', {
    tag: ['@bug-ent1282', '@serviceGraph', '@P2'],
  }, async ({ page }) => {
    // The topology endpoint can take tens of seconds on a loaded runner.
    test.setTimeout(480000);
    await navigateToBase(page);
    const pm = new PageManager(page);
    const topology = pm.serviceGraphPage.trackTopologyStreams();
    await pm.serviceGraphPage.navigateToServiceGraphUrl('default');
    await pm.serviceGraphPage.expectStreamSelectorVisible();
    await expect.poll(() => topology.includes('default'), { timeout: 120000 }).toBe(true);

    // Pre-fix the topology was only refetched after clicking Graph View again.
    const before = topology.length;
    await pm.serviceGraphPage.selectStreamFromDropdown(secondStream);
    await expect.poll(() => topology.slice(before), { timeout: 120000 }).toContain(secondStream);

    const back = topology.length;
    await pm.serviceGraphPage.selectStreamFromDropdown('default');
    await expect.poll(() => topology.slice(back), { timeout: 120000 }).toContain('default');
  });
});
