// #16144: a failed groups/roles read must show a load error with Retry, never "No groups yet" / "No roles yet".
const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const LISTS = [
  {
    name: "groups",
    path: "groups",
    addBtn: "iam-groups-add-group-btn",
  },
  {
    name: "roles",
    path: "roles",
    addBtn: "iam-roles-add-role-btn",
  },
];

test.describe("IAM list load error", { tag: ["@enterprise", "@all"] }, () => {
  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    const buildType = await new PageManager(page).iamPage.detectBuildType();
    test.skip(
      buildType !== "enterprise",
      "groups and roles are enterprise-only (rbac)",
    );
    await navigateToBase(page);
  });

  for (const list of LISTS) {
    const listUrl = new RegExp(`/api/[^/]+/${list.path}(\\?.*)?$`);
    const open = (page) =>
      page.goto(
        `${process.env.ZO_BASE_URL}/web/iam/${list.path}?org_identifier=${getOrgIdentifier()}`,
      );

    test(
      `${list.name} list shows a load error with Retry on a 500, not the empty state`,
      {
        tag: ["@bug-16144", "@P2", "@regression", "@iamLists", "@all"],
      },
      async ({ page }, testInfo) => {
        let failing = true;
        await page.route(listUrl, async (route) => {
          if (route.request().method() !== "GET") return route.continue();
          if (failing) {
            return route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({
                message: "OpenFGA store not initialized yet",
              }),
            });
          }
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify([`ui_auto_16144_${list.path}`]),
          });
        });

        await open(page);
        const loadError = page.locator(
          `[data-test="iam-${list.name}-load-error"]`,
        );
        await expect(loadError).toBeVisible({ timeout: 30000 });
        await expect(
          page.locator('[data-test="o2-empty-state-action-create"]'),
        ).toHaveCount(0);
        await expect(page.locator(`[data-test="${list.addBtn}"]`)).toHaveCount(
          0,
        );

        failing = false;
        await page.locator('[data-test="o2-empty-state-action-retry"]').click();
        await expect(loadError).toBeHidden({ timeout: 15000 });
        await expect(
          page.getByText(`ui_auto_16144_${list.path}`),
        ).toBeVisible();
        await expect(
          page.locator(`[data-test="${list.addBtn}"]`),
        ).toBeVisible();
        testLogger.testEnd(testInfo.title, "passed");
      },
    );

    test(
      `${list.name} list keeps the no-access state on a 403`,
      {
        tag: ["@bug-16144", "@P2", "@regression", "@iamLists", "@all"],
      },
      async ({ page }, testInfo) => {
        await page.route(listUrl, (route) =>
          route.request().method() === "GET"
            ? route.fulfill({
                status: 403,
                contentType: "application/json",
                body: JSON.stringify({ message: "Unauthorized Access" }),
              })
            : route.continue(),
        );

        await open(page);
        await expect(
          page.locator('[data-test="o2-table-forbidden"]'),
        ).toBeVisible({
          timeout: 30000,
        });
        await expect(
          page.locator(`[data-test="iam-${list.name}-load-error"]`),
        ).toHaveCount(0);
        testLogger.testEnd(testInfo.title, "passed");
      },
    );
  }
});
