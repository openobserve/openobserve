// #17499: on an open-source build the user form must not call the enterprise-only password_complexity route.
const { test, expect } = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { isCloudEnvironment } = require("../../utils/cloud-auth.js");

test.describe("OSS user form password complexity regression", () => {
  test.skip(isCloudEnvironment(), "cloud builds are enterprise builds");
  let email;
  let rootPm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    rootPm = new PageManager(page);
    const buildType = await rootPm.iamPage.detectBuildType();
    test.skip(
      buildType === "enterprise",
      "enterprise builds serve password_complexity, so the call is expected there",
    );
    email = `pwc_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@example.com`;
    expect(await rootPm.userPage.createUserViaApi(email, "admin")).toBe(200);
  });

  test.afterEach(async () => {
    if (email) await rootPm.userPage.deleteUserViaApi(email);
  });

  test("a non-root admin opens New user without a password_complexity call or a logout @bug-17499 @P1 @regression @iamUsers", async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const pm = new PageManager(page);
    try {
      await pm.iamFormValidation.signInAs(
        email,
        process.env["ZO_ROOT_USER_PASSWORD"],
        pm.loginPage,
      );
      const complexityCalls = pm.iamFormValidation.watchRequests(
        "/password_complexity",
      );

      await pm.iamFormValidation.navigateToUsersTab();
      await pm.iamFormValidation.openAddUserForm();
      const lateCall = await pm.iamFormValidation.waitForNoRequest(
        "/password_complexity",
      );

      expect(lateCall).toBeNull();
      expect(complexityCalls).toEqual([]);
      await expect(page).toHaveURL(/\/iam/);
      await expect(
        pm.iamFormValidation.getAddUserDialogLocator(),
      ).toBeVisible();
      testLogger.info(
        `${email} opened New user with no password_complexity call`,
      );
    } finally {
      await context.close();
    }
  });
});
