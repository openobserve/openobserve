// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const PipelineSeedApi = require('../../pages/pipelinesPages/pipelineSeedApi.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');

const uniq = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

test.describe('Functions used by pipelines', { tag: ['@functions', '@functionsPipelineUsage', '@P1'] }, () => {
  let pm;
  let org;
  let functionName;
  let pipelineIds = [];

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    org = getOrgIdentifier();
    functionName = `lpf1_fn_${uniq()}`;
    pipelineIds = [];
  });

  test.afterEach(async () => {
    if (!pm) return;
    await new PipelineSeedApi(pm.apiCleanup).cleanup({ pipelines: pipelineIds, functions: [functionName] });
  });

  /** A realtime pipeline on its own source stream whose middle node calls the function. */
  const seedPipeline = async (suffix) => {
    const name = `lpf1_fnpl_${suffix}_${uniq()}`;
    const id = await pm.apiCleanup.createPipelineUsingFunction(name, functionName, `${name}_src`, org);
    expect(id, `pipeline ${name} must be created`).toBeTruthy();
    pipelineIds.push(id);
    return { id, name };
  };

  // On a loaded env the list endpoint can stall and answer with an empty list, so both lookups retry.
  const showInList = async () => {
    await expect(async () => {
      await pm.functionsPage.navigate(org);
      await pm.functionsPage.searchFunction(functionName);
      await expect(pm.functionsPage.getRowByName(functionName)).toBeVisible({ timeout: 30000 });
    }).toPass({ timeout: 120000, intervals: [2000] });
  };

  const storedBody = () =>
    expect.poll(async () => (await pm.apiCleanup.fetchFunctionsInOrg(org))
      .find((fn) => fn.name === functionName)?.function ?? null, { timeout: 45000 });

  test('deleting a function a pipeline uses is refused and View lists those pipelines', async () => {
    await pm.apiCleanup.createFunction(functionName, '.lpf1_used = true', org);
    const first = await seedPipeline('a');
    const second = await seedPipeline('b');

    await showInList();

    const response = await pm.functionsPage.deleteFromRowAndGetResponse(functionName);
    expect(response.status(), 'a function in use must be refused with 409').toBe(409);

    const toast = pm.functionsPage.errorToast('associated with pipelines');
    await expect(toast).toBeVisible({ timeout: 10000 });
    await toast.locator('[data-test="o-toast-action-btn"]').click();

    // The dialog is built by parsing the server's message, so its rows prove the message format.
    await expect(pm.functionsPage.associatedPipelinesDialog).toBeVisible({ timeout: 10000 });
    await expect(pm.functionsPage.associatedPipelineItems).toHaveCount(2);
    await expect(pm.functionsPage.associatedPipelineItem(first.id)).toContainText(first.name);
    await expect(pm.functionsPage.associatedPipelineItem(second.id)).toContainText(second.name);

    await storedBody().toContain('.lpf1_used = true');
  });

  test('associated pipelines action lists the pipeline and opens it in the editor', async ({ page }) => {
    await pm.apiCleanup.createFunction(functionName, '.lpf1_used = true', org);
    const pipeline = await seedPipeline('nav');

    await showInList();
    await pm.functionsPage.openAssociatedPipelinesFor(functionName);

    const item = pm.functionsPage.associatedPipelineItem(pipeline.id);
    await expect(pm.functionsPage.associatedPipelineItems).toHaveCount(1);
    await expect(item).toContainText(pipeline.name);

    const [editorTab] = await Promise.all([page.context().waitForEvent('page'), item.click()]);
    try {
      await expect(editorTab).toHaveURL(/\/pipelines\/edit\?/, { timeout: 15000 });
      expect(new URL(editorTab.url()).searchParams.get('id')).toBe(pipeline.id);
      // Nodes come from the server's copy, so they prove the right pipeline loaded, not just the URL.
      await expect(editorTab.locator('[data-test="pipeline-node-input-stream-node"]'))
        .toContainText(`${pipeline.name}_src`, { timeout: 60000 });
      await expect(editorTab.locator('[data-test="pipeline-node-default-function-node"]')).toContainText(functionName);
    } finally {
      await editorTab.close();
    }
  });

  test('editing a function keeps the name fixed, saves with PUT and the new body persists', async () => {
    const newBody = '.lpf1_version = "two"\n.';
    await pm.apiCleanup.createFunction(functionName, '.lpf1_version = "one"\n.', org);

    await showInList();
    await pm.functionsPage.clickFunctionByName(functionName);

    await expect(pm.functionsPage.functionNameValue).toHaveText(functionName, { timeout: 15000 });
    await expect(pm.functionsPage.functionNameTrigger, 'the name of an existing function must not be editable')
      .toHaveCount(0);

    await pm.functionsPage.enterFunctionCode(newBody);
    const response = await pm.functionsPage.saveAndGetUpdateResponse(functionName);
    expect(response.status(), `PUT failed: ${await response.text()}`).toBe(200);

    await storedBody().toContain('"two"');

    await showInList();
    await pm.functionsPage.clickFunctionByName(functionName);
    await expect.poll(() => pm.functionsPage.getEditorContent(), { timeout: 15000 }).toContain('.lpf1_version = "two"');
  });
});
