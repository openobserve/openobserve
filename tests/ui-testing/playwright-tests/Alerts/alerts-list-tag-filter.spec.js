// Copyright 2026 OpenObserve Inc.

// #17472: the Alerts list "Filter by tag" keeps only alerts carrying every picked tag.

const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");
const {
  uniq,
  simpleAlert,
  createAlertForId,
  deleteAlertInFolder,
  createAlertFolder,
  deleteAlertFolder,
  seedAlertFixturesOnce,
} = require("../utils/alerts-api-helpers.js");

test.describe(
  "Alerts list — filter by tag (#17472)",
  { tag: ["@alerts", "@alertsTagFilter", "@all"] },
  () => {
    let pm;
    let folder;
    let created = [];

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      pm = new PageManager(page);
      created = [];
      await seedAlertFixturesOnce(page);
      await navigateToBase(page);
      folder = await createAlertFolder(page, uniq("auto_tagfilter"));
    });

    test.afterEach(async ({ page }) => {
      for (const id of created) await deleteAlertInFolder(page, id, folder);
      await deleteAlertFolder(page, folder);
    });

    test("two picked tags keep only the alert carrying both, and unpicking restores all", async ({
      page,
    }) => {
      const run = uniq("t");
      const [a, b] = [`team:${run}`, `env:${run}`];
      const [onlyA, both, onlyB] = [
        uniq("auto_tag_a"),
        uniq("auto_tag_ab"),
        uniq("auto_tag_b"),
      ];
      for (const [name, tags] of [
        [onlyA, [a]],
        [both, [a, b]],
        [onlyB, [b]],
      ]) {
        created.push(
          await createAlertForId(
            page,
            { ...simpleAlert(name), tags, enabled: false },
            folder,
          ),
        );
      }

      await pm.alertListFiltersPage.openFolder(folder);
      await pm.alertListFiltersPage.expectRows([onlyA, both, onlyB], []);

      await pm.alertListFiltersPage.toggleTags([a]);
      await pm.alertListFiltersPage.expectRows([onlyA, both], [onlyB]);

      await pm.alertListFiltersPage.toggleTags([b]);
      await pm.alertListFiltersPage.expectRows([both], [onlyA, onlyB]);

      await pm.alertListFiltersPage.toggleTags([a, b]);
      await pm.alertListFiltersPage.expectRows([onlyA, both, onlyB], []);
    });
  },
);
