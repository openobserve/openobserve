// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const PipelineSeedApi = require('../../pages/pipelinesPages/pipelineSeedApi.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');

const uniq = () => `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

test.describe('Functions: test panel query, save errors and bulk delete', { tag: ['@functions', '@functionsTestPanel', '@P1'] }, () => {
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

  const storedNames = async () => (await pm.apiCleanup.fetchFunctionsInOrg(org)).map((f) => f.name);

  const seedStream = async () => {
    const stream = `lpf2p_fnq_${uniq()}`;
    made.streams.push(stream);
    await seed.ingest(stream, [1, 2, 3].map((code) => ({ code, marker: stream })));
    await pm.apiCleanup.waitForStreamSchema(stream);
    return stream;
  };

  const openNewFunction = async () => {
    await pm.functionsPage.navigate(org);
    await pm.functionsPage.clickAddFunctionButton(org);
    await pm.functionsPage.expandTestQuerySection();
  };

  test('Run Query fills the test events with real rows, and the function runs over them', async () => {
    const stream = await seedStream();
    await openNewFunction();

    await pm.functionsPage.selectTestStream(stream);
    await expect.poll(() => pm.functionsPage.getTestQuery()).toBe(`SELECT * FROM "${stream}"`);
    await pm.functionsPage.setTestQuery(`SELECT * FROM "${stream}" WHERE code = 2`);

    const search = await pm.functionsPage.runTestQuery();
    expect(search.status(), await search.text()).toBe(200);
    await expect.poll(async () => {
      const events = JSON.parse((await pm.functionsPage.getTestEvents()) || '[]');
      return events.map((e) => [e.marker, e.code]);
    }, { timeout: 15000 }).toEqual([[stream, 2]]);

    await pm.functionsPage.enterFunctionCode('.lpf2p_seen = .marker\n.');
    expect(await pm.functionsPage.clickRunTestButton()).toBe(true);
    await expect.poll(async () => {
      const output = JSON.parse((await pm.functionsPage.getTestOutput()) || '[]');
      return output.map((e) => [e.code, e.lpf2p_seen]);
    }, { timeout: 15000 }).toEqual([[2, stream]]);
  });

  test('Run Query with invalid SQL shows the server error and keeps the default events', async () => {
    const stream = await seedStream();
    await openNewFunction();
    await pm.functionsPage.selectTestStream(stream);
    // The events editor fills after it mounts, so an early read would compare against an empty baseline.
    await expect.poll(() => pm.functionsPage.getTestEvents(), { timeout: 15000 }).toBeTruthy();
    const before = await pm.functionsPage.getTestEvents();

    await pm.functionsPage.setTestQuery(`SELECT no_such_field FROM "${stream}"`);
    const search = await pm.functionsPage.runTestQuery();
    expect(search.status()).toBeGreaterThanOrEqual(400);
    const serverMessage = (await search.json()).message;
    expect(serverMessage).toContain('no_such_field');

    await expect(pm.functionsPage.testQueryError).toContainText('no_such_field', { timeout: 10000 });
    await expect(pm.functionsPage.errorToast('no_such_field')).toBeVisible({ timeout: 10000 });
    expect(await pm.functionsPage.getTestEvents()).toBe(before);
  });

  test('saving VRL that does not compile shows the server error, keeps the editor open and stores nothing', async ({ page }) => {
    const name = `lpf2p_badvrl_${uniq()}`;
    const anchor = `lpf2p_anchor_${uniq()}`;
    made.functions.push(name);
    await pm.apiCleanup.createFunction(anchor, '.lpf2p_anchor = true\n.', org);
    made.functions.push(anchor);
    await pm.functionsPage.navigate(org);
    await pm.functionsPage.clickAddFunctionButton(org);
    await pm.functionsPage.fillFunctionName(name);
    await pm.functionsPage.enterFunctionCode('.x = lpf2p_no_such_fn(.y)\n.');

    const [response] = await Promise.all([
      page.waitForResponse((r) => /\/api\/[^/]+\/functions$/.test(r.url()) && r.request().method() === 'POST'),
      pm.functionsPage.saveButton.click(),
    ]);
    expect(response.status()).toBe(400);
    expect((await response.json()).message).toContain('lpf2p_no_such_fn');

    await expect(pm.functionsPage.errorToast('lpf2p_no_such_fn')).toBeVisible({ timeout: 10000 });
    await expect(pm.functionsPage.saveButton).toBeVisible();
    await expect.poll(() => pm.functionsPage.getEditorContent()).toContain('lpf2p_no_such_fn');
    // A failed or empty listing would hide a stored function, so the snapshot must show the anchor first.
    let stored = [];
    await expect.poll(async () => (stored = await storedNames()).includes(anchor), { timeout: 30000 }).toBe(true);
    expect(stored).not.toContain(name);
  });

  test('bulk delete with one function in use deletes the rest and warns about the failure', async ({ page }) => {
    const token = `lpf2p_bulk_${uniq()}`;
    const free = [`${token}_a`, `${token}_b`];
    const used = `${token}_used`;
    for (const fn of [...free, used]) {
      await pm.apiCleanup.createFunction(fn, '.lpf2p_bulk = true\n.', org);
      made.functions.push(fn);
    }
    const source = `${token}_src`;
    const pipeline = `${token}_pl`;
    made.streams.push(source, `${pipeline}_dest`);
    made.pipelines.push(await pm.apiCleanup.createPipelineUsingFunction(pipeline, used, source, org));

    await pm.functionsPage.navigate(org);
    await pm.functionsPage.searchFunction(token);
    for (const fn of [...free, used]) {
      await pm.functionsImportExport.selectFunctionRow(fn);
    }
    const [response] = await Promise.all([
      page.waitForResponse((r) => /\/functions\/bulk/.test(r.url()) && r.request().method() === 'DELETE'),
      pm.functionsPage.bulkDeleteSelected(),
    ]);
    expect(response.status(), await response.text()).toBe(200);
    const body = await response.json();
    expect([...body.successful].sort()).toEqual([...free].sort());
    expect(body.unsuccessful).toEqual([used]);

    await expect(page.locator('[data-test^="o-toast-"][data-test-variant="warning"]'))
      .toContainText('2 functions deleted successfully, 1 failed', { timeout: 10000 });
    await expect(pm.functionsPage.getRowByName(used)).toBeVisible({ timeout: 15000 });
    for (const fn of free) await expect(pm.functionsPage.getRowByName(fn)).toHaveCount(0);
    const stored = await storedNames();
    expect(stored).toContain(used);
    for (const fn of free) expect(stored).not.toContain(fn);
  });
});
