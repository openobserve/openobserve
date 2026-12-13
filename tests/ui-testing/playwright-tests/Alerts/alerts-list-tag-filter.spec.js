// Copyright 2026 OpenObserve Inc.

// #17472: the Alerts list "Filter by tag" keeps only alerts carrying every picked tag.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const {
  uniq,
  simpleAlert,
  api,
  urls,
  findAlertIdInFolder,
  deleteAlertInFolder,
  createAlertFolder,
  deleteAlertFolder,
  seedAlertFixturesOnce,
} = require('../utils/alerts-api-helpers.js');

test.describe('Alerts list — filter by tag (#17472)', { tag: ['@alerts', '@alertsTagFilter', '@all'] }, () => {
  let pm;
  let folder;
  let created = [];

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    pm = new PageManager(page);
    created = [];
    await seedAlertFixturesOnce(page);
    await navigateToBase(page);
    folder = await createAlertFolder(page, uniq('auto_tagfilter'));
  });

  test.afterEach(async ({ page }) => {
    for (const id of created) await deleteAlertInFolder(page, id, folder);
    await deleteAlertFolder(page, folder);
  });

  async function seed(page, name, tags) {
    const payload = { ...simpleAlert(name), tags, enabled: false };
    const response = await api(page, 'post', `${urls().v2}/alerts?folder=${folder}`, payload);
    expect(response.status(), await response.text()).toBe(200);
    const id = await findAlertIdInFolder(page, name, folder);
    expect(id, `seeded alert ${name} must be listable`).toBeTruthy();
    created.push(id);
  }

  test('two picked tags keep only the alert carrying both, and unpicking restores all', async ({ page }) => {
    const run = uniq('t');
    const [a, b] = [`team:${run}`, `env:${run}`];
    const [onlyA, both, onlyB] = [uniq('auto_tag_a'), uniq('auto_tag_ab'), uniq('auto_tag_b')];
    await seed(page, onlyA, [a]);
    await seed(page, both, [a, b]);
    await seed(page, onlyB, [b]);

    await pm.alertListTagFilterPage.openFolder(folder);
    await pm.alertListTagFilterPage.expectRows([onlyA, both, onlyB], []);

    await pm.alertListTagFilterPage.toggleTags([a]);
    await pm.alertListTagFilterPage.expectRows([onlyA, both], [onlyB]);

    await pm.alertListTagFilterPage.toggleTags([b]);
    await pm.alertListTagFilterPage.expectRows([both], [onlyA, onlyB]);

    await pm.alertListTagFilterPage.toggleTags([a, b]);
    await pm.alertListTagFilterPage.expectRows([onlyA, both, onlyB], []);
  });
});
