// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const PipelineSeedApi = require('../../pages/pipelinesPages/pipelineSeedApi.js');

const uniq = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

test.describe('Pipeline editor save paths', { tag: ['@pipelines', '@pipelineEditorSavePaths', '@P1'] }, () => {
  let pm;
  let seed;
  let made;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    seed = new PipelineSeedApi(pm.apiCleanup);
    made = { pipelines: [], streams: [] };
  });

  test.afterEach(async () => {
    if (seed) await seed.cleanup(made);
  });

  test('JSON editor: description and destination edits are saved, a name edit is not', async ({ page }) => {
    const name = `lpf2p_json_${uniq()}`;
    const source = `${name}_src`;
    const newDestination = `${name}_dst2`;
    made.streams.push(source, `${name}_dest`, newDestination);
    await seed.ingest(source, [{ msg: 'json editor seed' }]);
    await pm.apiCleanup.waitForStreamSchema(source);
    const id = await pm.apiCleanup.createPlainPipeline(name, source);
    made.pipelines.push(id);

    await pm.pipelinesPage.openPipelineMenu();
    await pm.pipelinesPage.openPipelineForEdit(name);
    await pm.pipelinesPage.openPipelineJsonEditor();

    const json = await pm.pipelinesPage.readPipelineJson();
    expect(json.pipeline_id).toBe(id);
    json.name = `${name}_renamed`;
    json.description = `edited in json ${name}`;
    json.nodes.find((n) => n.io_type === 'output').data.stream_name = newDestination;
    await pm.pipelinesPage.writePipelineJson(json);
    const [update] = await Promise.all([
      page.waitForResponse((r) => /\/api\/[^/]+\/pipelines$/.test(r.url()) && r.request().method() === 'PUT'),
      pm.pipelinesPage.saveFromJsonEditor(),
    ]);
    expect(update.status(), await update.text()).toBe(200);
    expect(update.request().postDataJSON().description, 'the JSON edit reached the save request').toBe(`edited in json ${name}`);

    await expect.poll(async () => {
      const stored = await seed.getPipeline(id);
      return {
        name: stored.name,
        description: stored.description,
        destination: stored.nodes.find((n) => n.io_type === 'output').data.stream_name,
      };
    }, { timeout: 20000 }).toEqual({ name, description: `edited in json ${name}`, destination: newDestination });
  });
  test('cron mode: switching a scheduled pipeline to a cron expression is saved and shown when reopened', async ({ page }) => {
    const name = `lpf2p_cron_${uniq()}`;
    const source = `${name}_src`;
    const cron = '0 */10 * * * *';
    made.streams.push(source, `${name}_dst`);
    await seed.ingest(source, [{ msg: 'cron seed' }]);
    await pm.apiCleanup.waitForStreamSchema(source);
    const id = await seed.createScheduledPipeline(name, source, `${name}_dst`);
    made.pipelines.push(id);

    await pm.pipelinesPage.openPipelineMenu();
    await pm.pipelinesPage.openPipelineForEdit(name);
    await pm.pipelinesPage.openScheduledQueryNode();
    await pm.pipelinesPage.switchScheduleToCron(cron);
    await pm.pipelinesPage.clickValidateAndClose();
    const [update] = await Promise.all([
      page.waitForResponse((r) => /\/api\/[^/]+\/pipelines$/.test(r.url()) && r.request().method() === 'PUT'),
      pm.pipelinesPage.savePipeline(),
    ]);
    expect(update.status(), await update.text()).toBe(200);

    await expect.poll(async () => {
      const trigger = (await seed.getPipeline(id)).source.trigger_condition;
      return { frequency_type: trigger.frequency_type, cron: trigger.cron };
    }, { timeout: 20000 }).toEqual({ frequency_type: 'cron', cron });

    await pm.pipelinesPage.openListFilteredTo(name);
    await expect(pm.pipelinesPage.pipelineListRow(name)).toContainText(cron);

    await pm.pipelinesPage.openPipelineForEdit(name);
    await pm.pipelinesPage.openScheduledQueryNode();
    await expect(pm.pipelinesPage.cronToggle).toBeChecked();
    await expect(pm.pipelinesPage.cronInput).toHaveValue(cron);
  });
});
