// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const PipelineSeedApi = require('../../pages/pipelinesPages/pipelineSeedApi.js');
const { uniqueSuffix } = require('../utils/unique-suffix.js');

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

  test('JSON editor: description and destination edits are saved, a name edit is not', async () => {
    const name = `lpf2p_json_${uniqueSuffix()}`;
    const source = `${name}_src`;
    const newDestination = `${name}_dst2`;
    made.streams.push(source, `${name}_dest`, newDestination);
    await seed.seedStream(source, [{ msg: 'json editor seed' }]);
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
    const update = await pm.pipelinesPage.saveAndGetUpdateResponse(() => pm.pipelinesPage.saveFromJsonEditor());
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
  test('cron mode: switching a scheduled pipeline to a cron expression is saved and shown when reopened', async () => {
    const name = `lpf2p_cron_${uniqueSuffix()}`;
    const source = `${name}_src`;
    const cron = '0 */10 * * * *';
    made.streams.push(source, `${name}_dst`);
    await seed.seedStream(source, [{ msg: 'cron seed' }]);
    const id = await seed.createScheduledPipeline(name, source, `${name}_dst`);
    made.pipelines.push(id);

    await pm.pipelinesPage.openPipelineMenu();
    await pm.pipelinesPage.openPipelineForEdit(name);
    await pm.pipelinesPage.openScheduledQueryNode();
    await pm.pipelinesPage.switchScheduleToCron(cron);
    await pm.pipelinesPage.clickValidateAndClose();
    const update = await pm.pipelinesPage.saveAndGetUpdateResponse(() => pm.pipelinesPage.savePipeline());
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

  test('the source picker disables a stream that a realtime pipeline already reads, and only that stream', async () => {
    const name = `lpf3_used_${uniqueSuffix()}`;
    const used = `${name}_src`;
    const free = `lpf3_free_${uniqueSuffix()}`;
    made.streams.push(used, free, `${name}_dest`);
    await seed.ingest(used, [{ msg: 'used stream seed' }]);
    await seed.ingest(free, [{ msg: 'free stream seed' }]);
    await pm.apiCleanup.waitForStreamSchema(used);
    await pm.apiCleanup.waitForStreamSchema(free);
    // The editor reads the used-streams list once on mount, so the pipeline must exist first.
    made.pipelines.push(await pm.apiCleanup.createPlainPipeline(name, used));

    await pm.pipelinesPage.openPipelineMenu();
    await pm.pipelinesPage.addPipeline();
    await pm.pipelinesPage.selectStream();
    await pm.pipelinesPage.dragStreamToTarget(pm.pipelinesPage.streamButton);

    await pm.pipelinesPage.enterStreamName(used);
    await expect(pm.pipelinesPage.streamNameOption(used)).toHaveAttribute('data-disabled', '', { timeout: 15000 });
    await pm.pipelinesPage.enterStreamName(free);
    await expect(pm.pipelinesPage.streamNameOption(free)).toBeVisible({ timeout: 15000 });
    await expect(pm.pipelinesPage.streamNameOption(free)).not.toHaveAttribute('data-disabled');
  });

  test('leaving the editor with Keep draft marks the list row, and reopening restores the unsaved graph without saving it', async () => {
    const name = `lpf3_draft_${uniqueSuffix()}`;
    const source = `${name}_src`;
    made.streams.push(source, `${name}_dest`);
    await seed.ingest(source, [{ msg: 'draft seed' }]);
    await pm.apiCleanup.waitForStreamSchema(source);
    const id = await pm.apiCleanup.createPlainPipeline(name, source);
    made.pipelines.push(id);

    await pm.pipelinesPage.openPipelineMenu();
    await pm.pipelinesPage.openPipelineForEdit(name);
    await expect(pm.pipelinesPage.pipelineNodeOutputStreamNode).toHaveCount(1, { timeout: 30000 });
    await pm.pipelinesPage.deleteOutputStreamNode();
    await expect(pm.pipelinesPage.pipelineNodeOutputStreamNode).toHaveCount(0);
    await pm.pipelinesPage.cancelEditorKeepingDraft();

    await pm.pipelinesPage.openListFilteredTo(name);
    await expect(pm.pipelinesPage.draftDot(name)).toBeVisible({ timeout: 15000 });
    const stored = await seed.getPipeline(id);
    expect(stored.nodes.filter((n) => n.io_type === 'output'), 'the server copy keeps its destination').toHaveLength(1);

    await pm.pipelinesPage.openPipelineForEdit(name);
    await pm.pipelinesPage.continueDraft();
    await expect(pm.pipelinesPage.pipelineNodeInputStreamNode).toBeVisible({ timeout: 15000 });
    await expect(pm.pipelinesPage.pipelineNodeOutputStreamNode, 'the restored draft has no destination').toHaveCount(0);

    await pm.pipelinesPage.cancelEditorDiscardingDraft();
    await pm.pipelinesPage.openListFilteredTo(name);
    await expect(pm.pipelinesPage.draftDot(name)).toHaveCount(0);
  });

  test('a save from a second tab that loaded the pipeline before the first tab saved is refused with the conflict message', async ({ page }) => {
    const name = `lpf3_conflict_${uniqueSuffix()}`;
    const source = `${name}_src`;
    made.streams.push(source, `${name}_dest`);
    await seed.ingest(source, [{ msg: 'conflict seed' }]);
    await pm.apiCleanup.waitForStreamSchema(source);
    const id = await pm.apiCleanup.createPlainPipeline(name, source);
    made.pipelines.push(id);

    const pageB = await page.context().newPage();
    try {
      const pmB = new PageManager(pageB);
      for (const tab of [pm, pmB]) {
        await tab.pipelinesPage.openListFilteredTo(name);
        await tab.pipelinesPage.openPipelineForEdit(name);
        await expect(tab.pipelinesPage.pipelineNodeInputStreamNode).toBeVisible({ timeout: 30000 });
      }

      const first = await pm.pipelinesPage.saveDescriptionViaJsonEditor('lpf3 A');
      expect(first.status(), await first.text()).toBe(200);
      const second = await pmB.pipelinesPage.saveDescriptionViaJsonEditor('lpf3 B');
      expect(second.status(), 'a save carrying the pre-save version must be refused').toBe(409);
      await expect(pmB.pipelinesPage.errorToast('modified by someone else')).toBeVisible({ timeout: 10000 });
      expect((await seed.getPipeline(id)).description).toBe('lpf3 A');
    } finally {
      await pageB.close();
    }
  });
});
