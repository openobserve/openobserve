// Renaming a dashboard from its view header (openobserve#13095): the name reaches the list and the Home pin,
// and a rename against a version saved elsewhere opens the shared save-conflict dialog.

const { test, expect, navigateToBase } = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
import PageManager from "../../pages/page-manager.js";
import { setupTestDashboard } from "./utils/dashCreation.js";
import {
  getDashboardFromUrl,
  secondActorRenameTitle,
  uniqueSuffix,
} from "./utils/dashboardConflictHelpers.js";
const { orgIdentifier, readHomePin, restoreHomePin } = require("../utils/dashboard-seed-api.js");

test.describe("Dashboard inline rename", () => {
  test.describe.configure({ mode: "parallel" });
  test.describe.configure({ retries: 1 });

  let pm;
  let dashboardRef;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    dashboardRef = null;
  });

  test.afterEach(async () => {
    if (!pm || !dashboardRef?.dashboardId) return;
    await pm.apiCleanup
      .deleteDashboard(dashboardRef.dashboardId, dashboardRef.folder || "default")
      .catch(() => {});
  });

  test(
    "a header rename survives a reload and renames the list row and the Home pin",
    { tag: ["@dashboard-inline-rename", "@all", "@dashboards", "@P1"] },
    async ({ page }) => {
      const dashboardName = `inline_rename_${uniqueSuffix()}`;
      const renamed = `${dashboardName}_renamed`;
      const org = orgIdentifier();
      await setupTestDashboard(page, pm, dashboardName);
      dashboardRef = getDashboardFromUrl(page);
      const { dashboardId, folder } = dashboardRef;

      // The pin is org-wide, so the previous one is put back afterwards.
      const pinBefore = await readHomePin(page);
      try {
        const pinned = await pm.dashboardPage.setAsHomeFromView(org);
        expect(pinned.ok()).toBeTruthy();

        const labelSaved = pm.dashboardPage.waitForHomePinSave(org);
        const saved = await pm.dashboardPage.renameFromHeader(renamed);
        expect(saved.status()).toBe(200);
        expect((await labelSaved).ok()).toBeTruthy();
        await expect(pm.dashboardPage.dashboardNameTitle).toHaveText(renamed);

        await page.reload();
        await expect(pm.dashboardPage.dashboardNameTitle).toHaveText(renamed, { timeout: 30000 });

        await page.goto(`/web/dashboards?org_identifier=${org}&folder=${folder}`);
        await expect(pm.dashboardList.dashboardRow(renamed)).toBeVisible({ timeout: 30000 });
        await expect(pm.dashboardList.homeShortcut).toContainText(renamed, { timeout: 15000 });

        await pm.homePage.loadHome(org);
        await expect(pm.homePage.homeTab(`dash:${folder}:${dashboardId}`)).toContainText(renamed, {
          timeout: 30000,
        });
        testLogger.info("The header rename reached the reloaded view, the list and the Home pin");
      } finally {
        await restoreHomePin(page, pinBefore);
      }
    },
  );

  test(
    "a rename against a version saved elsewhere opens the conflict dialog, and Overwrite keeps it",
    { tag: ["@dashboard-inline-rename", "@dashboard-save-conflict", "@all", "@dashboards", "@P1"] },
    async ({ page }) => {
      const dashboardName = `inline_rename_conflict_${uniqueSuffix()}`;
      const mine = `${dashboardName}_mine`;
      await setupTestDashboard(page, pm, dashboardName);
      dashboardRef = getDashboardFromUrl(page);
      const { dashboardId, folder } = dashboardRef;

      await secondActorRenameTitle(pm.apiCleanup, dashboardId, folder, `${dashboardName}_theirs`);
      const saved = await pm.dashboardPage.renameFromHeader(mine);
      expect(saved.status()).toBe(409);

      const conflict = pm.dashboardSaveConflict;
      await conflict.expectDialogVisible();
      await conflict.expectMainStepVisible();
      await expect(pm.dashboardPage.dashboardNameTitle).toHaveText(mine);

      await conflict.clickOverwrite();
      await conflict.expectConfirmStepVisible();
      await conflict.clickConfirmOverwrite();
      await conflict.expectDialogHidden();

      await page.reload();
      await expect(pm.dashboardPage.dashboardNameTitle).toHaveText(mine, { timeout: 30000 });
      testLogger.info("The conflicting rename opened the dialog and Overwrite saved it");
    },
  );
});
