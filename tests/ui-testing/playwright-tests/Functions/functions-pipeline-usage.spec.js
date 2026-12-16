// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const PipelineSeedApi = require('../../pages/pipelinesPages/pipelineSeedApi.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');
const { uniqueSuffix } = require('../utils/unique-suffix.js');

test.describe('Functions used by pipelines', { tag: ['@functions', '@functionsPipelineUsage', '@P1'] }, () => {
  let pm;
  let seed;
  let org;
  let functionName;
  let pipelineIds = [];

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    seed = new PipelineSeedApi(pm.apiCleanup);
    org = getOrgIdentifier();
    functionName = `lpf1_fn_${uniqueSuffix()}`;
    pipelineIds = [];
  });

  test.afterEach(async () => {
    if (!pm) return;
    await seed.cleanup({ pipelines: pipelineIds, functions: [functionName] });
  });

  test('deleting a function a pipeline uses is refused and View lists those pipelines', async () => {
    await pm.apiCleanup.createFunction(functionName, '.lpf1_used = true', org);
    const first = await seed.seedFunctionPipeline('lpf1_fnpl_a', functionName, org);
    pipelineIds.push(first.id);
    const second = await seed.seedFunctionPipeline('lpf1_fnpl_b', functionName, org);
    pipelineIds.push(second.id);

    await pm.functionsPage.showFunctionInList(org, functionName);

    const response = await pm.functionsPage.deleteFromRowAndGetResponse(functionName);
    expect(response.status(), 'a function in use must be refused with 409').toBe(409);

    const toast = pm.functionsPage.errorToast('associated with pipelines');
    await expect(toast).toBeVisible({ timeout: 10000 });
    await pm.functionsPage.clickToastAction(toast);

    // The dialog is built by parsing the server's message, so its rows prove the message format.
    await expect(pm.functionsPage.associatedPipelinesDialog).toBeVisible({ timeout: 10000 });
    await expect(pm.functionsPage.associatedPipelineItems).toHaveCount(2);
    await expect(pm.functionsPage.associatedPipelineItem(first.id)).toContainText(first.name);
    await expect(pm.functionsPage.associatedPipelineItem(second.id)).toContainText(second.name);

    await expect.poll(() => pm.apiCleanup.fetchFunctionBody(functionName, org), { timeout: 45000 })
      .toContain('.lpf1_used = true');
  });

  test('associated pipelines action lists the pipeline and opens it in the editor', async () => {
    await pm.apiCleanup.createFunction(functionName, '.lpf1_used = true', org);
    const pipeline = await seed.seedFunctionPipeline('lpf1_fnpl_nav', functionName, org);
    pipelineIds.push(pipeline.id);

    await pm.functionsPage.showFunctionInList(org, functionName);
    await pm.functionsPage.openAssociatedPipelinesFor(functionName);

    const item = pm.functionsPage.associatedPipelineItem(pipeline.id);
    await expect(pm.functionsPage.associatedPipelineItems).toHaveCount(1);
    await expect(item).toContainText(pipeline.name);

    const editorTab = await pm.functionsPage.openAssociatedPipelineInNewTab(pipeline.id);
    try {
      await expect(editorTab).toHaveURL(/\/pipelines\/edit\?/, { timeout: 15000 });
      expect(new URL(editorTab.url()).searchParams.get('id')).toBe(pipeline.id);
      // Nodes come from the server's copy, so they prove the right pipeline loaded, not just the URL.
      await expect(pm.pipelinesPage.editorNode('input-stream', editorTab))
        .toContainText(`${pipeline.name}_src`, { timeout: 60000 });
      await expect(pm.pipelinesPage.editorNode('default-function', editorTab)).toContainText(functionName);
    } finally {
      await editorTab.close();
    }
  });

  test('editing a function keeps the name fixed, saves with PUT and the new body persists', async () => {
    const newBody = '.lpf1_version = "two"\n.';
    await pm.apiCleanup.createFunction(functionName, '.lpf1_version = "one"\n.', org);

    await pm.functionsPage.showFunctionInList(org, functionName);
    await pm.functionsPage.clickFunctionByName(functionName);

    await expect(pm.functionsPage.functionNameValue).toHaveText(functionName, { timeout: 15000 });
    await expect(pm.functionsPage.functionNameTrigger, 'the name of an existing function must not be editable')
      .toHaveCount(0);

    await pm.functionsPage.enterFunctionCode(newBody);
    const response = await pm.functionsPage.saveAndGetUpdateResponse(functionName);
    expect(response.status(), `PUT failed: ${await response.text()}`).toBe(200);

    await expect.poll(() => pm.apiCleanup.fetchFunctionBody(functionName, org), { timeout: 45000 }).toContain('"two"');

    await pm.functionsPage.showFunctionInList(org, functionName);
    await pm.functionsPage.clickFunctionByName(functionName);
    await expect.poll(() => pm.functionsPage.getEditorContent(), { timeout: 15000 }).toContain('.lpf1_version = "two"');
  });
});
