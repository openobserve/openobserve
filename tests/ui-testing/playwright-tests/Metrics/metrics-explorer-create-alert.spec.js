// Create alert from Explorer charts: a grid card's right-click, and the detail view header button.
const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { DETAIL_METRIC, seedDetailMetrics } = require('../utils/metrics-explore-seed.js');
const { DEST, seedAlertFixturesOnce } = require('../utils/alerts-api-helpers.js');
const fx = require('../utils/alert-form-fixtures.js');

const PREFIX_SEARCH = 'e2e_mef_http_';

test.describe('Metrics Explorer create alert', () => {
  test.describe.configure({ mode: 'parallel' });
  const created = [];

  test.beforeAll(async ({ request }) => {
    await seedDetailMetrics(request);
  });

  async function openGrid(page, testInfo) {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    const explorer = new PageManager(page).metricsExplorerPage;
    await explorer.gotoExplorer({ search: PREFIX_SEARCH });
    await explorer.expectCardCharted(DETAIL_METRIC);
    return explorer;
  }

  test.afterEach(async ({ page }, testInfo) => {
    const leaked = await fx.deleteAlerts(page, created.splice(0));
    expect(leaked, 'every alert a test saved is deleted').toEqual([]);
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test('Grid card: right-click → Alert when above opens the form on the card metric', {
    tag: ['@metrics', '@metrics-explorer', '@alerts', '@alertsForm', '@P1', '@all'],
  }, async ({ page }, testInfo) => {
    // The alert form loads its destination list once on mount, so DEST must exist before it opens.
    await seedAlertFixturesOnce(page);
    const explorer = await openGrid(page, testInfo);

    await explorer.createAlertAboveFromChart(explorer.cardChart(DETAIL_METRIC));

    await explorer.expectAlertFormStream(DETAIL_METRIC);

    // The prefilled form must also save: the explorer hands over a PromQL query on the card metric.
    const afs = new PageManager(page).alertFormSections;
    const name = fx.afsName('from_explorer');
    await afs.nameAlert(name);
    await afs.pickDestination(DEST);
    const saved = await afs.saveAndReadBack();
    created.push({ id: saved.id });
    expect(saved.alert.name).toBe(name);
    expect(saved.alert.stream_type).toBe('metrics');
    expect(saved.alert.stream_name).toBe(DETAIL_METRIC);
    expect(saved.alert.query_condition.type).toBe('promql');
    expect(saved.alert.query_condition.promql).toContain(DETAIL_METRIC);
    expect(saved.alert.destinations).toEqual([DEST]);
  });

  test('Detail view: overview right-click and the header button both open the form on the metric', {
    tag: ['@metrics', '@metrics-explorer', '@alerts', '@P1', '@all'],
  }, async ({ page }, testInfo) => {
    const explorer = await openGrid(page, testInfo);
    await explorer.openMetricDetails(DETAIL_METRIC);
    await explorer.expectDetailOpen(DETAIL_METRIC);

    const overview = page.locator(explorer.detailOverview).locator(explorer.cardChartCanvas).first();
    await expect(overview).toBeVisible({ timeout: 30000 });
    await explorer.createAlertAboveFromChart(overview);
    await explorer.expectAlertFormStream(DETAIL_METRIC);

    await page.goBack();
    await explorer.expectDetailOpen(DETAIL_METRIC);
    await explorer.createAlertFromDetailHeader();
    await explorer.expectAlertFormStream(DETAIL_METRIC);
  });
});
