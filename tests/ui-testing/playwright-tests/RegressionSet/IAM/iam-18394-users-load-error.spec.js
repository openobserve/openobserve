const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

// Matches the members list only, not /users/roles or /users/<email>.
const USERS_LIST_URL = /\/api\/[^/]+\/users(\?.*)?$/;
const LOAD_ERROR = '[data-test="iam-users-load-error"]';
const RETRY_BTN = '[data-test="o2-empty-state-action-retry"]';

test.describe("IAM Users list load failure Regression", () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  async function openUsersTab(page) {
    const iam = pm.iamFormValidation;
    await iam.navigateToIam();
    await page.locator(iam.iamUsersTab).click();
    await expect(page.locator(iam.addBasicUserBtn)).toBeVisible();
  }

  test("members list 500 shows a load error and no rows @bug-18394 @P2 @regression @iamUsers", async ({ page }) => {
    await page.route(USERS_LIST_URL, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"boom"}' })
        : route.continue());

    await openUsersTab(page);

    await expect(page.locator(LOAD_ERROR)).toBeVisible();
    await expect(page.locator(RETRY_BTN)).toBeVisible();
    await expect(page.locator(pm.iamFormValidation.editBasicUserFirstBtn)).toHaveCount(0);
  });

  test("retry after a failed members load recovers the rows and still loads roles @bug-18394 @P2 @regression @iamUsers", async ({ page }) => {
    const iam = pm.iamFormValidation;
    let failing = true;
    await page.route(USERS_LIST_URL, (route) =>
      route.request().method() === 'GET' && failing
        ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"boom"}' })
        : route.continue());
    const roleRequests = iam.watchRequests('/users/roles');

    await openUsersTab(page);
    await expect(page.locator(LOAD_ERROR)).toBeVisible();
    // A failed member load must not skip the role load, or retry leaves empty role pickers.
    await expect.poll(() => roleRequests.length).toBeGreaterThan(0);

    failing = false;
    await page.locator(RETRY_BTN).click();

    await expect(page.locator(LOAD_ERROR)).toHaveCount(0);
    await expect(page.locator(iam.editBasicUserFirstBtn).first()).toBeVisible();
  });

  test("members list 403 shows the forbidden state, not the load error @bug-18394 @P3 @regression @iamUsers", async ({ page }) => {
    await page.route(USERS_LIST_URL, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ status: 403, contentType: 'application/json', body: '{"message":"no"}' })
        : route.continue());

    await openUsersTab(page);

    await expect(page.locator('[data-test="o2-table-forbidden"]')).toBeVisible();
    await expect(page.locator(LOAD_ERROR)).toHaveCount(0);
  });

  test("subtitle names the active org when the list loads @bug-18394 @P3 @regression @iamUsers", async ({ page }) => {
    await openUsersTab(page);
    await expect(page.locator(pm.iamFormValidation.editBasicUserFirstBtn).first()).toBeVisible();

    const subtitle = page.getByText(/People who can sign in to/);
    await expect(subtitle).toBeVisible();
    await expect(subtitle).toHaveText(/sign in to \S.*\.$/);
    await expect(subtitle).not.toHaveText(/sign in to \.$/);
    await expect(page.locator(LOAD_ERROR)).toHaveCount(0);
  });
});
