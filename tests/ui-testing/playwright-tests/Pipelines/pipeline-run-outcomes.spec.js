// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const PipelineSeedApi = require('../../pages/pipelinesPages/pipelineSeedApi.js');

const uniq = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

test.describe('Pipeline run outcomes', { tag: ['@pipelines', '@pipelineRunOutcomes', '@P1'] }, () => {
  let pm;
  let seed;
  let made;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    seed = new PipelineSeedApi(pm.apiCleanup);
    made = { pipelines: [], functions: [], streams: [] };
  });

  test.afterEach(async () => {
    if (seed) await seed.cleanup(made);
  });

  test('a function failing at runtime marks the pipeline Errored and View Error shows the node error', async () => {
    test.setTimeout(240000);
    const name = `lpf2p_err_${uniq()}`;
    const fn = `${name}_fn`;
    const source = `${name}_src`;
    made.streams.push(source, `${name}_dest`);

    await pm.apiCleanup.createFunction(fn, '.parsed = parse_json!(.msg)\n.');
    made.functions.push(fn);
    const id = await pm.apiCleanup.createPipelineUsingFunction(name, fn, source);
    made.pipelines.push(id);

    // The pipeline joins the ingest path shortly after create, so a bad row is resent until one is caught.
    const lastError = await seed.waitForLastError(id, () => seed.ingest(source, [{ msg: 'not json' }]));
    expect(JSON.stringify(lastError.node_errors)).toContain('unable to parse json');

    await pm.pipelinesPage.openListFilteredTo(name);
    await expect(pm.pipelinesPage.pipelineStateBadge(name)).toContainText('Errored', { timeout: 15000 });

    await pm.pipelinesPage.openViewErrorDialog(name);
    const dialog = pm.pipelinesPage.pipelineErrorDialog;
    await expect(dialog).toContainText(name);
    await expect(dialog).toContainText('function');
    await expect(dialog).toContainText('unable to parse json');
  });

  test('a real scheduled run appears in History as Succeeded and opens Execution Details (#16006)', async ({ page }) => {
    test.setTimeout(360000);
    const name = `lpf2p_hist_${uniq()}`;
    const source = `${name}_src`;
    const destination = `${name}_dst`;
    made.streams.push(source, destination);

    // Saving a scheduled pipeline test-runs its query, which fails until the source stream exists.
    await seed.ingest(source, [{ msg: 'history seed' }]);
    await pm.apiCleanup.waitForStreamSchema(source);
    const id = await seed.createScheduledPipeline(name, source, destination);
    made.pipelines.push(id);

    // A row per poll keeps every 1-minute run window non-empty; 4 periods allows for the first run's scheduling delay.
    const run = await seed.waitForSucceededRun(id, () => seed.ingest(source, [{ msg: 'history tick' }]), 240000);
    expect(run.pipeline_name).toBe(name);

    await pm.pipelinesPage.navigateToHistoryPage(pm.apiCleanup.org);
    await pm.pipelinesPage.filterHistoryToPipeline(name);
    const statusBadge = `[data-test="pipeline-history-status-badge"][data-test-status="${run.status.toLowerCase()}"]`;
    const row = pm.pipelinesPage.historyRowsFor(name).filter({ has: page.locator(statusBadge) }).first();
    await expect(row).toBeVisible({ timeout: 30000 });

    const badge = row.locator('[data-test="pipeline-history-status-badge"]');
    await expect(badge).not.toContainText('Firing');
    await expect(badge).toContainText('Succeeded');

    await row.click();
    const details = pm.pipelinesPage.historyDetailsDialog;
    await expect(details).toBeVisible({ timeout: 10000 });
    await expect(details).toContainText(name);
    await expect(details).toContainText('Succeeded');
    await page.keyboard.press('Escape');
  });
});
