// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const PipelineSeedApi = require('../../pages/pipelinesPages/pipelineSeedApi.js');

const { uniqueSuffix } = require('../utils/unique-suffix.js');

test.describe('Functions used by pipelines in _meta', { tag: ['@functions', '@functionsPipelineUsage', '@P1'] }, () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test('switching a function a pipeline uses from VRL to JavaScript is refused on Save and the stored function stays VRL', async () => {
    // JavaScript functions are unlocked in _meta on every edition, so the switch is reachable without a licence.
    const metaOrg = '_meta';
    const metaSeed = new PipelineSeedApi(pm.apiCleanup, { org: metaOrg });
    const fn = `lpf3_fnjs_${uniqueSuffix()}`;
    const pipeline = `lpf3_fnjspl_${uniqueSuffix()}`;
    const metaMade = { pipelines: [], functions: [fn], streams: [`${pipeline}_src`, `${pipeline}_dest`] };
    try {
      await pm.apiCleanup.createFunction(fn, '.lpf3_js = 1\n.', metaOrg);
      metaMade.pipelines.push(await pm.apiCleanup.createPipelineUsingFunction(pipeline, fn, `${pipeline}_src`, metaOrg));

      await pm.functionsPage.navigate(metaOrg);
      await pm.functionsPage.searchFunction(fn);
      await pm.functionsPage.clickFunctionByName(fn);
      await pm.functionsPage.selectJavaScriptType();
      // Valid JavaScript, so the compile step passes and the pipeline guard is what answers.
      await pm.functionsPage.enterFunctionCode('row.lpf3_js = 1;');
      const response = await pm.functionsPage.saveAndGetUpdateResponse(fn);
      expect(response.status(), await response.text()).toBe(400);

      const toast = pm.functionsPage.errorToast('Pipelines run VRL only');
      await expect(toast).toBeVisible({ timeout: 10000 });
      await expect(toast).toContainText(pipeline);
      await expect(pm.functionsPage.saveButton, 'the editor stays open after a refused save').toBeVisible();
      expect(await pm.apiCleanup.fetchFunctionBody(fn, metaOrg), 'the stored function stays VRL').toBe('.lpf3_js = 1\n.');
    } finally {
      await metaSeed.cleanup(metaMade);
    }
  });
});
