// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const PipelineSeedApi = require('../../../pages/pipelinesPages/pipelineSeedApi.js');

const uniq = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

test.describe('Pipeline condition node saved with io_type "intermediate"', { tag: ['@pipelines', '@pipelinesRegression', '@regression'] }, () => {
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

  test('#17217 is refused by the API or opens with its rule in the editor', { tag: ['@bug-17217', '@P3'] }, async () => {
    const name = `lpf2p_17217_${uniq()}`;
    const source = `${name}_src`;
    made.streams.push(source, `${name}_dst`);
    await seed.ingest(source, [{ level: 'seed' }]);
    await pm.apiCleanup.waitForStreamSchema(source);

    const created = await seed.postConditionPipeline(name, source, `${name}_dst`, 'intermediate');
    if (created.body.id) made.pipelines.push(created.body.id);
    // Either fix the issue proposes is accepted: refuse the unknown io_type, or render the node.
    if (created.status !== 200) {
      expect(created.status).toBe(400);
      return;
    }
    const stored = await seed.getPipeline(created.body.id);
    expect(stored.nodes.find((n) => n.data?.node_type === 'condition')?.io_type, 'Precondition: the node is stored as intermediate').toBe('intermediate');

    await pm.pipelinesPage.openPipelineMenu();
    await pm.pipelinesPage.openPipelineForEdit(name);
    await expect(pm.page.locator('[data-test="pipeline-node-input-stream-node"]'), 'Precondition: the editor drew the input node').toBeVisible({ timeout: 15000 });
    await expect(pm.page.locator('[data-test="pipeline-node-output-stream-node"]'), 'Precondition: the editor drew the output node').toBeVisible();

    // Declared only after the preconditions, so a setup failure stays an unexpected failure.
    test.fail(true, 'openobserve#17217 (open): the API stores the node and the editor draws it as an empty box');
    const conditionNode = pm.page.locator('[data-test$="-condition-node"]');
    await expect(conditionNode).toContainText('level', { timeout: 15000 });
    await conditionNode.click();
    await pm.pipelinesPage.verifyConditionDialogOpen();
  });
});
