// A dashboards link to a folder that does not exist opens the default folder with a not-found toast instead of an empty folder (#16144).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const {
  createDashboardFolder,
  deleteDashboardFolder,
  orgIdentifier,
} = require("../../utils/dashboard-seed-api.js");

const toastMessage = (page) =>
  page
    .locator('[data-test="o-toast-message"]')
    .filter({ hasText: "folder was not found" });

const openFolder = async (page, folder) => {
  const { origin } = new URL(page.url());
  await page.goto(
    `${origin}/web/dashboards?org_identifier=${orgIdentifier()}&folder=${folder}`,
  );
};

test.describe(
  "Dashboards link to an unknown folder (#16144)",
  {
    tag: ["@bug-16144", "@P3", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = `e2e_unknown_folder_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    let folderId;

    test.beforeAll(async ({ browser }) => {
      const page = await browser.newPage();
      try {
        folderId = await createDashboardFolder(
          page,
          run,
          "unknown folder fallback e2e",
        );
      } finally {
        await page.close();
      }
    });

    test.afterAll(async ({ browser }) => {
      const page = await browser.newPage();
      try {
        if (folderId) await deleteDashboardFolder(page, folderId);
      } finally {
        await page.close();
      }
    });

    test("an unknown folder id lands on the default folder with a not-found toast and a corrected URL", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      await openFolder(page, "doesnotexist");

      await expect(toastMessage(page)).toBeVisible({ timeout: 20000 });
      await expect(page).toHaveURL(/[?&]folder=default(&|$)/);
      await expect(
        page.locator(
          '[data-test="dashboard-folder-tab-default"][data-state="active"]',
        ),
      ).toBeVisible();
      await expect(
        page.locator('[data-test="dashboard-folder-tab-doesnotexist"]'),
      ).toHaveCount(0);

      const entries = await page.evaluate(() =>
        window.navigation.entries().map((entry) => entry.url),
      );
      expect(
        entries.filter((url) => url.includes("folder=doesnotexist")),
        "the stale folder must not stay in history, or Back loops",
      ).toHaveLength(0);
    });

    test("a real folder opens as asked, without a toast", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      await openFolder(page, folderId);

      await expect(
        page.locator(
          '[data-test="dashboard-table"] [data-test="o2-table"][data-test-loading="false"]',
        ),
      ).toBeVisible({ timeout: 20000 });
      await expect(
        page.locator(
          `[data-test="dashboard-folder-tab-${folderId}"][data-state="active"]`,
        ),
      ).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`[?&]folder=${folderId}(&|$)`));
      await expect(toastMessage(page)).toHaveCount(0);
    });
  },
);
