// #4141: the role editor URL for a name that is not a role shows "Role not found", not a savable editor.
const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { rbacEnabled } = require("../../IAM/iam-fixtures.js");

test.describe("Edit role with an unknown name regression", () => {
  let pm;
  const unknownRole = `ui_auto_nf_${Date.now().toString(36)}`;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    test.skip(!(await rbacEnabled(page)), "RBAC is off (OSS build)");
  });

  test("an unknown role name shows not-found with no Save and a way back to the roles list @bug-4141 @P2 @regression @iam", async ({
    page,
  }) => {
    await pm.rolesPage.gotoEditRoleUrl(unknownRole);

    await expect(pm.rolesPage.notFound).toBeVisible({ timeout: 30000 });
    await expect(pm.rolesPage.notFound).toContainText(unknownRole);
    await expect(pm.rolesPage.saveButton).toHaveCount(0);
    await expect(pm.rolesPage.reviewChangesButton).toHaveCount(0);

    await pm.rolesPage.notFoundBack.click();
    await expect(page).toHaveURL(/\/web\/iam\/roles(\?|$)/);
    await expect(pm.rolesPage.addRoleButton).toBeVisible({ timeout: 30000 });
    testLogger.info(`unknown role ${unknownRole} showed not-found and returned to the list`);
  });
});
