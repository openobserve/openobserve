// OSS#18523: a drilldown that opens a new tab must keep every selected value of a multi-select variable.
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { ingestion } = require('../../Dashboards/utils/dashIngestion.js');
const { deleteCreatedDashboards } = require('../../utils/dashboard-auto-run-fixtures.js');
const { HOSTS, DRILLDOWN_NAME, seedDrilldownDashboards } = require('../../utils/dashboard-drilldown-multiselect-fixtures.js');

test.describe('Drilldown new tab keeps multi-select values (OSS#18523)', { tag: ['@dashboards', '@regression', '@P2'] }, () => {
  test.afterAll(async () => {
    await deleteCreatedDashboards();
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    await ingestion(page);
  });

  test('both selected hosts are repeated under var-host in the new tab URL', async ({ page }, testInfo) => {
    const pm = new PageManager(page);
    const picked = HOSTS.slice(0, 2);
    const runId = `${Date.now()}_${testInfo.repeatEachIndex}`;
    const targetTitle = `e2e_18523_target_${runId}`;
    const sourceId = await seedDrilldownDashboards(runId, targetTitle);
    await pm.dashboardPanelActions.openDashboardById(sourceId);
    // Region first: host chips resize the row, and the region trigger never became stable after two chips in CI.
    await pm.dashboardVariables.selectCustomVariableValues('region', ['us']);
    await pm.dashboardVariables.selectCustomVariableValues('host', picked.slice(1));
    await pm.dashboardVariablesScoped.clickDashboardRefresh();
    await expect.poll(() => new URL(page.url()).searchParams.getAll('var-host'), { message: 'Precondition: the source URL holds the picked hosts' }).toEqual(picked);
    await expect(await pm.dashboardDrilldown.triggerDrilldownFromTable()).toBeVisible({ timeout: 10000 });
    const popup = await pm.dashboardDrilldown.openDrilldownInNewTab(DRILLDOWN_NAME, /\/dashboards\/view/);
    const params = new URL(popup.url()).searchParams;

    expect(params.getAll('var-host'), 'each selected host keeps its own var-host entry').toEqual(picked);
    expect(params.getAll('var-region'), 'a single-value variable still passes as one value').toEqual(['us']);
    await popup.close();
  });

  test('the new tab shows every selected host in its variable selector', async ({ page }, testInfo) => {
    const pm = new PageManager(page);
    const picked = HOSTS;
    const runId = `${Date.now()}_${testInfo.repeatEachIndex}`;
    const targetTitle = `e2e_18523_target_${runId}`;
    const sourceId = await seedDrilldownDashboards(runId, targetTitle);
    await pm.dashboardPanelActions.openDashboardById(sourceId);
    await pm.dashboardVariables.selectCustomVariableValues('host', picked.slice(1));
    await pm.dashboardVariables.selectCustomVariableValues('region', ['us']);
    await pm.dashboardVariablesScoped.clickDashboardRefresh();
    await expect.poll(() => new URL(page.url()).searchParams.getAll('var-host'), { message: 'Precondition: the source URL holds the picked hosts' }).toEqual(picked);
    await expect(await pm.dashboardDrilldown.triggerDrilldownFromTable()).toBeVisible({ timeout: 10000 });
    const popup = await pm.dashboardDrilldown.openDrilldownInNewTab(DRILLDOWN_NAME, /\/dashboards\/view/);
    const popupPm = new PageManager(popup);

    expect(new URL(popup.url()).searchParams.getAll('var-host')).toEqual(picked);
    // The selector collapses a multi-select to its first value plus a count of the rest.
    await expect(popupPm.dashboardVariables.variableWrapper('host')).toContainText(`${picked[0]} +${picked.length - 1} more`, { timeout: 30000 });
    await popup.close();
  });
});
