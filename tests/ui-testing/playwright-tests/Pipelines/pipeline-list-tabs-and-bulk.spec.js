// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const PipelineSeedApi = require('../../pages/pipelinesPages/pipelineSeedApi.js');

const uniq = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

test.describe('Pipeline list: type tabs and bulk actions', { tag: ['@pipelines', '@pipelineListBulk', '@P1'] }, () => {
  let pm;
  let seed;
  let made;
  let prefix;
  let realtime;
  let scheduled;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    seed = new PipelineSeedApi(pm.apiCleanup);
    made = { pipelines: [], streams: [] };
    prefix = `lpf2p_bulk_${uniq()}`;

    // A stream feeds one realtime pipeline at most, so each gets its own source.
    realtime = [`${prefix}_rt1`, `${prefix}_rt2`];
    for (const name of realtime) {
      made.streams.push(`${name}_src`, `${name}_dest`);
      made.pipelines.push(await pm.apiCleanup.createPlainPipeline(name, `${name}_src`));
    }
    scheduled = `${prefix}_sched`;
    made.streams.push(`${scheduled}_src`, `${scheduled}_dst`);
    await seed.ingest(`${scheduled}_src`, [{ msg: 'bulk seed' }]);
    await pm.apiCleanup.waitForStreamSchema(`${scheduled}_src`);
    made.pipelines.push(await seed.createScheduledPipeline(scheduled, `${scheduled}_src`, `${scheduled}_dst`));
  });

  test.afterEach(async () => {
    if (seed) await seed.cleanup(made);
  });

  const enabledOnServer = async () => {
    const mine = (await pm.apiCleanup.listPipelinesStrict()).filter((p) => p.name.startsWith(prefix));
    return Object.fromEntries(mine.map((p) => [p.name, p.enabled]));
  };

  test('the Scheduled and Realtime tabs show only pipelines of their type', async () => {
    const list = pm.pipelinesPage;
    await list.openPipelineMenu();
    await list.fillPipelineListSearch(prefix);
    for (const name of [...realtime, scheduled]) await expect(list.pipelineListRow(name)).toBeVisible({ timeout: 20000 });

    await list.selectListTab('scheduled');
    await expect(list.pipelineListRow(scheduled)).toBeVisible();
    for (const name of realtime) await expect(list.pipelineListRow(name)).toHaveCount(0);

    await list.selectListTab('realtime');
    for (const name of realtime) await expect(list.pipelineListRow(name)).toBeVisible();
    await expect(list.pipelineListRow(scheduled)).toHaveCount(0);
  });

  test('bulk pause, resume and delete act on exactly the selected pipelines', async () => {
    const list = pm.pipelinesPage;
    await list.openPipelineMenu();
    await list.fillPipelineListSearch(prefix);
    for (const name of [...realtime, scheduled]) await expect(list.pipelineListRow(name)).toBeVisible({ timeout: 20000 });

    for (const name of realtime) await list.selectListRow(name);
    await list.bulkAction('pause');
    await expect.poll(enabledOnServer, { timeout: 20000 })
      .toEqual({ [realtime[0]]: false, [realtime[1]]: false, [scheduled]: true });
    for (const name of realtime) await expect(list.pipelineStateBadge(name)).toContainText('Paused');
    await expect(list.pipelineStateBadge(scheduled)).not.toContainText('Paused');

    for (const name of realtime) await list.selectListRow(name);
    await list.bulkAction('resume');
    await expect.poll(enabledOnServer, { timeout: 20000 })
      .toEqual({ [realtime[0]]: true, [realtime[1]]: true, [scheduled]: true });

    for (const name of [realtime[0], scheduled]) await list.selectListRow(name);
    await list.bulkAction('delete');
    await expect.poll(async () => Object.keys(await enabledOnServer()), { timeout: 20000 }).toEqual([realtime[1]]);
    await expect(list.pipelineListRow(realtime[0])).toHaveCount(0);
    await expect(list.pipelineListRow(scheduled)).toHaveCount(0);
    await expect(list.pipelineListRow(realtime[1])).toBeVisible();
  });
});
