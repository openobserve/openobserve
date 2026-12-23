// Copyright 2026 OpenObserve Inc.

// #17666: saving an alert from an editor opened before another save is refused with a Reload action instead of overwriting it.

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  uniq,
  simpleAlert,
  createAlertForId,
  getAlert,
  deleteAlertInFolder,
  seedAlertFixturesOnce,
} = require("../../utils/alerts-api-helpers.js");

test.describe(
  "Alerts — a stale editor cannot overwrite a newer save (#17666)",
  {
    tag: ["@alerts", "@alertsEditConflict", "@regression"],
  },
  () => {
    let created = [];
    let extraPage;

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      created = [];
      extraPage = null;
      await seedAlertFixturesOnce(page);
      await navigateToBase(page);
    });

    test.afterEach(async ({ page }) => {
      if (extraPage) await extraPage.close();
      for (const id of created) await deleteAlertInFolder(page, id, "default");
    });

    async function twoEditors(page) {
      const id = await createAlertForId(page, simpleAlert(uniq("auto_17666")));
      created.push(id);
      extraPage = await page.context().newPage();
      const first = new PageManager(page).alertFormRegressionPage;
      const second = new PageManager(extraPage).alertFormRegressionPage;
      await first.openEditor(id);
      await second.openEditor(id);
      return { id, first, second };
    }

    test("the second save is refused with a Reload action and the first value is kept", async ({
      page,
    }) => {
      const { id, first, second } = await twoEditors(page);

      await first.setDescription("from editor one");
      const win = await first.saveAndWaitForUpdate();
      expect(win.status(), await win.text()).toBe(200);

      await second.setDescription("from stale editor");
      const refused = await second.saveAndWaitForUpdate();
      expect(refused.status()).toBe(409);
      await second.expectEditConflict();

      expect((await getAlert(page, id)).description).toBe("from editor one");
    });

    test("Reload shows the first value and the next save succeeds", async ({
      page,
    }) => {
      const { id, first, second } = await twoEditors(page);

      await first.setDescription("from editor one");
      expect((await first.saveAndWaitForUpdate()).status()).toBe(200);
      await second.setDescription("from stale editor");
      expect((await second.saveAndWaitForUpdate()).status()).toBe(409);
      await second.expectEditConflict();

      await second.reloadAfterConflict();
      await second.expectDescription("from editor one");

      await second.setDescription("after reload");
      const saved = await second.saveAndWaitForUpdate();
      expect(saved.status(), await saved.text()).toBe(200);
      expect((await getAlert(page, id)).description).toBe("after reload");
    });

    test("saving again from a freshly opened editor raises no conflict", async ({
      page,
    }) => {
      const id = await createAlertForId(page, simpleAlert(uniq("auto_17666")));
      created.push(id);
      const editor = new PageManager(page).alertFormRegressionPage;
      await editor.openEditor(id);

      await editor.setDescription("from editor one");
      expect((await editor.saveAndWaitForUpdate()).status()).toBe(200);
      await editor.openEditor(id);
      await editor.setDescription("second save");
      expect((await editor.saveAndWaitForUpdate()).status()).toBe(200);

      await expect(editor.editConflictToast).toHaveCount(0);
      expect((await getAlert(page, id)).description).toBe("second save");
    });
  },
);
