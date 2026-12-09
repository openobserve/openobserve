// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const PipelineSeedApi = require('../../pages/pipelinesPages/pipelineSeedApi.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');
const { uniqueSuffix } = require('../utils/unique-suffix.js');


test.describe('Functions: editor drafts and deep links', { tag: ['@functions', '@functionsEditorDrafts', '@P1'] }, () => {
  test.describe.configure({ mode: 'parallel' });
  let pm;
  let org;
  let seed;
  let made;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    org = getOrgIdentifier();
    seed = new PipelineSeedApi(pm.apiCleanup);
    made = { pipelines: [], functions: [], streams: [] };
  });

  test.afterEach(async () => {
    if (seed) await seed.cleanup(made);
  });

  test("a new function's unsaved name and body come back after a reload, Start fresh clears them, and nothing is saved", async ({ page }) => {
    const fn = `lpf3_fndraft_${uniqueSuffix()}`;
    made.functions.push(fn);
    const fns = pm.functionsPage;

    await fns.navigate(org);
    await fns.clickAddFunctionButton(org);
    await fns.fillFunctionName(fn);
    await fns.enterFunctionCode('.lpf3_draft = 1\n.');
    await fns.waitForDraftSaved(fn);
    await page.reload();

    await fns.continueDraft();
    await expect(fns.functionNameInputWrapper).toContainText(fn);
    await expect.poll(() => fns.getEditorContent(), { timeout: 15000 }).toContain('.lpf3_draft = 1');

    await fns.keepDraftOnCancel();
    await expect(fns.addButtonDraftDot).toBeVisible({ timeout: 15000 });
    await fns.clickAddFunctionButton(org);
    await fns.startFreshDraft();
    await expect(fns.functionEditorQueryDiv, 'the editor is mounted before its content is read').toBeVisible({ timeout: 15000 });
    await expect.poll(() => fns.getEditorContent(), { timeout: 15000 }).not.toContain('lpf3_draft');
    await fns.clickCancelButton();
    await expect(fns.addFunctionButton, 'the list is back before the dot is checked').toBeVisible({ timeout: 15000 });
    await expect(fns.addButtonDraftDot).toHaveCount(0);
    expect(await pm.apiCleanup.fetchFunctionBody(fn, org), 'a draft must never reach the server').toBeNull();
  });

  test('an edited existing function keeps its draft through a reload and marks its row, without changing the server copy', async ({ page }) => {
    const fn = `lpf3_fnedit_${uniqueSuffix()}`;
    made.functions.push(fn);
    await pm.apiCleanup.createFunction(fn, '.lpf3_v = 1\n.', org);
    const fns = pm.functionsPage;

    await fns.navigate(org);
    await fns.searchFunction(fn);
    await fns.clickFunctionByName(fn);
    await fns.enterFunctionCode('.lpf3_v = 2\n.');
    await fns.waitForDraftSaved('.lpf3_v = 2');
    await page.reload();

    await fns.continueDraft();
    await expect.poll(() => fns.getEditorContent(), { timeout: 15000 }).toContain('.lpf3_v = 2');
    await fns.keepDraftOnCancel();
    await fns.searchFunction(fn);
    await expect(fns.rowDraftDot(fn)).toBeVisible({ timeout: 15000 });
    expect(await pm.apiCleanup.fetchFunctionBody(fn, org)).toContain('.lpf3_v = 1');

    await fns.clickFunctionByName(fn);
    await fns.startFreshDraft();
    await expect.poll(() => fns.getEditorContent(), { timeout: 15000 }).toContain('.lpf3_v = 1');
    await fns.clickCancelButton();
    await fns.searchFunction(fn);
    await expect(fns.getFunctionNameCell(fn)).toBeVisible({ timeout: 15000 });
    await expect(fns.rowDraftDot(fn)).toHaveCount(0);
  });

  test("a function deep link opens that function's editor once the list loads; an unknown name opens nothing", async () => {
    const fn = `lpf3_fnlink_${uniqueSuffix()}`;
    made.functions.push(fn);
    await pm.apiCleanup.createFunction(fn, '.lpf3_link = true\n.', org);
    const fns = pm.functionsPage;

    await fns.openDeepLink(org, `lpf3_nosuch_${uniqueSuffix()}`);
    await fns.searchFunction(fn);
    await expect(fns.getFunctionNameCell(fn), 'the list has loaded, so the link watcher has run').toBeVisible({ timeout: 30000 });
    await expect(fns.saveButton).toHaveCount(0);

    await fns.openDeepLink(org, fn);
    await expect(fns.functionNameValue).toHaveText(fn, { timeout: 30000 });
    await expect(fns.functionNameTrigger, 'a deep link opens the existing function, not a new one').toHaveCount(0);
    await expect.poll(() => fns.getEditorContent(), { timeout: 15000 }).toContain('.lpf3_link = true');
  });
});
