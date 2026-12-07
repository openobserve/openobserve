/**
 * Service Graph Side Panel Regression - Enterprise-Only Tests
 *
 * The service graph routes sit inside the #[cfg(feature = "enterprise")] block in
 * src/api/http/src/handler/http/router/mod.rs, so an OSS build 404s on them.
 * Excluded from the OSS regression workflow and appended via the enterprise overlay.
 */

const fs = require('fs');
const path = require('path');
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const {
  generateFullTopology,
  ingestTraces,
  waitForServiceGraphData,
  countTopologyNodes,
  SERVICE_GRAPH_READY_FLOOR_MS,
} = require('../../utils/service-graph-ingestion.js');

const SERVICE_GRAPH_WAIT_MS = SERVICE_GRAPH_READY_FLOOR_MS + 120000;
const EMPTY_TOPOLOGY_MESSAGE =
  `Service graph topology is still empty ${SERVICE_GRAPH_WAIT_MS / 60000} minutes after ingesting traces: the service-graph jobs are not producing data on this environment (check O2_SERVICE_GRAPH_ENABLED).`;
const TARGET_SERVICE = 'api-gateway';
const LATENCY_COLUMNS = ['p75', 'p95', 'p99'];

test.describe('Service Graph Side Panel Regression', () => {
  test.describe.configure({ mode: 'parallel' });
  let pm;
  let topologyEmpty = false;

  test.beforeAll(async ({ browser }, testInfo) => {
    // The rollup daemon wakes on an interval, so the wait dominates this setup.
    test.setTimeout(SERVICE_GRAPH_WAIT_MS + 180000);
    // Every retry starts a new worker; this marker stops each one from repeating the full wait for a graph that never fills.
    const emptyTopologyMarker = path.join(testInfo.project.outputDir, 'service-graph-side-panel-empty-topology.marker');
    const context = await browser.newContext({
      storageState: 'playwright-tests/utils/auth/user.json',
    });
    const page = await context.newPage();
    try {
      if (fs.existsSync(emptyTopologyMarker)) {
        topologyEmpty = (await countTopologyNodes(page)) === 0;
        return;
      }
      await ingestTraces(page, generateFullTopology({ tracesPerFlow: 3, errorRate: 0.2 }), { delayMs: 50 });
      const result = await waitForServiceGraphData(page, {
        maxWaitMs: SERVICE_GRAPH_WAIT_MS,
        pollIntervalMs: 10000,
        expectedMinEdges: 5,
      });
      testLogger.info(`Service graph setup: success=${result.success} edges=${(result.edges || []).length}`);
      topologyEmpty = (await countTopologyNodes(page)) === 0;
      if (topologyEmpty) {
        fs.mkdirSync(testInfo.project.outputDir, { recursive: true });
        fs.writeFileSync(emptyTopologyMarker, new Date().toISOString());
      }
    } finally {
      await page.close();
      await context.close();
    }
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    // Failing here rather than in beforeAll keeps every test reported as failed instead of "did not run".
    expect(topologyEmpty, EMPTY_TOPOLOGY_MESSAGE).toBe(false);
    await navigateToBase(page);
    pm = new PageManager(page);
    // The panel reads the stream filter from localStorage, which may carry another run's value.
    await page.evaluate(() => localStorage.setItem('serviceGraph_streamFilter', 'default'));
    await pm.serviceGraphPage.navigateToServiceGraphUrl();
    await pm.serviceGraphPage.expectServiceGraphPageVisible();
    await pm.serviceGraphPage.clickNodeByName(TARGET_SERVICE);
    await pm.serviceGraphPage.expectSidePanelVisible();
  });

  test('Operations table sorts on duration columns', {
    tag: ['@bug-11590', '@P1', '@regression', '@serviceGraph', '@tracesRegressionEnt', '@enterprise'],
  }, async () => {
    await pm.serviceGraphPage.expectOperationsSectionVisible();

    // Loading placeholders are rows too but carry no latency bar, so bars are what proves the data is in.
    await expect.poll(async () => (await pm.serviceGraphPage.getOperationsDurationRatios('p95')).length, {
      timeout: 30000,
      message: 'the seeded operations must show their p95 bars',
    }).toBeGreaterThan(1);

    await pm.serviceGraphPage.sortOperationsByColumn('p95');
    const ascOperations = await pm.serviceGraphPage.getOperationsColumnText('operation');
    const ascRatios = await pm.serviceGraphPage.getOperationsDurationRatios('p95');
    testLogger.info(`Ascending p95 ratios: ${ascRatios.join(', ')}`);
    expect(ascRatios, 'every operation must show its p95 bar').toHaveLength(ascOperations.length);
    expect(new Set(ascRatios).size, 'the latencies must differ, or any order would pass').toBeGreaterThan(1);

    // The defect was duration columns comparing as formatted strings, so assert
    // the latencies themselves rather than merely that the order changed.
    expect(ascRatios, 'p95 must order by latency ascending')
      .toEqual([...ascRatios].sort((a, b) => a - b));

    await pm.serviceGraphPage.sortOperationsByColumn('p95');
    const descOperations = await pm.serviceGraphPage.getOperationsColumnText('operation');
    const descRatios = await pm.serviceGraphPage.getOperationsDurationRatios('p95');
    testLogger.info(`Descending p95 ratios: ${descRatios.join(', ')}`);

    expect(descRatios, 'second click must reverse the latency order')
      .toEqual([...descRatios].sort((a, b) => b - a));
    // Rows with the same latency keep their order in both directions, so the rows are compared as pairs, not reversed.
    const pairs = (operations, ratios) => operations.map((operation, i) => `${ratios[i]} ${operation}`).sort();
    expect(pairs(descOperations, descRatios), 'each operation must keep its own latency when the order flips')
      .toEqual(pairs(ascOperations, ascRatios));
  });

  test('Operations table exposes request, error and latency columns', {
    tag: ['@bug-11169', '@P2', '@regression', '@serviceGraph', '@tracesRegressionEnt', '@enterprise'],
  }, async () => {
    await pm.serviceGraphPage.expectOperationsSectionVisible();

    const columnIds = await pm.serviceGraphPage.getOperationsColumnIds();
    testLogger.info(`Operations columns: ${columnIds.join(', ')}`);

    for (const expected of ['operation', 'requests', 'errors', ...LATENCY_COLUMNS]) {
      expect(columnIds, `operations table must expose the ${expected} column`).toContain(expected);
    }
  });

  test('A dependency chip opens the Dependencies tab with one row per edge', {
    tag: ['@P1', '@regression', '@serviceGraph', '@tracesRegressionEnt', '@enterprise'],
  }, async ({ page }) => {
    await pm.serviceGraphPage.clickDependencyChip('callees');
    await pm.serviceGraphPage.expectDependenciesTableVisible();

    const columnIds = await pm.serviceGraphPage.getResourceTableColumnIds(pm.serviceGraphPage.dependenciesTable);
    testLogger.info(`Dependencies columns: ${columnIds.join(', ')}`);
    for (const expected of ['peer', 'requests', 'errorRate', 'p95']) {
      expect(columnIds, `dependencies table must expose the ${expected} column`).toContain(expected);
    }
    // The gateway calls the seeded services, so its rows name it as the source.
    await expect(
      page.locator(`[data-test^="service-graph-node-panel-dependency-${TARGET_SERVICE}-"]`).first(),
    ).toBeVisible();
  });

  test('Resource tabs carry the operations table columns', {
    tag: ['@bug-11360', '@P2', '@regression', '@serviceGraph', '@tracesRegressionEnt', '@enterprise'],
  }, async () => {
    // Tab ids are derived from the OTEL fields present (k8s-pod-name, k8s-node-name, ...),
    // so the set is discovered rather than hardcoded.
    const resourceTabIds = await pm.serviceGraphPage.getResourceTabIds();
    testLogger.info(`Resource tabs: ${resourceTabIds.join(', ')}`);

    expect(resourceTabIds.length, 'seeded traces carry k8s pod and node identity, so resource tabs must render')
      .toBeGreaterThan(0);

    for (const tabId of resourceTabIds) {
      await pm.serviceGraphPage.switchToResourceTab(tabId);
      await pm.serviceGraphPage.expectResourceTableVisible(tabId);

      const columnIds = await pm.serviceGraphPage.getResourceTableColumnIds(
        pm.serviceGraphPage.resourceTable(tabId),
      );
      testLogger.info(`${tabId} table columns: ${columnIds.join(', ')}`);

      for (const expected of ['requests', 'errors', ...LATENCY_COLUMNS]) {
        expect(columnIds, `${tabId} table must expose the ${expected} column`).toContain(expected);
      }
    }
  });
});
