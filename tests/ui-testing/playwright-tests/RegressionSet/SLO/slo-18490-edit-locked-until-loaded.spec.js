// Copyright 2026 OpenObserve Inc.

// #18490: an SLO opened for edit by its URL is locked until the saved SLO loads, then saves it.

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const {
  seedMinimalStream,
  createSloViaApi,
  countDefinition,
  deleteSlosByPrefix,
  deleteFixturesByPrefix,
  uniqueName,
} = require('../../utils/slo-seed.js');

const ORG = process.env['ORGNAME'];

test.describe('SLO edit is locked until loaded (#18490)', { tag: ['@bug-18490', '@P2', '@regression', '@sloRegression'] }, () => {
  let pm;
  let prefix;
  let hold;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    prefix = `e2e_slo_18490_w${testInfo.workerIndex}_${Math.random().toString(36).slice(2, 7)}`;
    hold = null;
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterEach(async ({ page }) => {
    hold?.release();
    await deleteSlosByPrefix(page, `${prefix}_`).catch(() => {});
    await deleteFixturesByPrefix(page, `${prefix}_`).catch(() => {});
  });

  test('the form is locked while the SLO loads, then shows it and saves an edit', async ({ page }) => {
    const stream = uniqueName(`${prefix}_stream`);
    const name = uniqueName(prefix);
    await seedMinimalStream(page, stream);
    const slo = await createSloViaApi(page, countDefinition({ name, stream }));

    hold = await pm.sloFormPage.openEditHoldingLoad(ORG, slo.id);
    await pm.sloFormPage.expectFormLocked();

    hold.release();
    await pm.sloFormPage.waitForHydration();
    await pm.sloFormPage.expectFormUnlocked();
    expect(await pm.sloFormPage.readDescription()).toBe('e2e count SLO');

    await pm.sloFormPage.setDescription('saved after load');
    await pm.sloFormPage.saveExpectingSuccess();

    await pm.sloFormPage.gotoEdit(ORG, slo.id);
    expect(await pm.sloFormPage.readDescription()).toBe('saved after load');
  });
});
