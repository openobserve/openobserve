// Searching All folders keeps the newest query's results when an older answer lands late, and a no-match search offers Clear filters (PR #17389).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const {
  createDashboard,
  deleteDashboard,
  createDashboardFolder,
  deleteDashboardFolder,
} = require("../../utils/dashboard-seed-api.js");
const seed = require("../../utils/dashboard-panel-seed.js");

test.describe(
  "Dashboards list All folders search (PR #17389)",
  {
    tag: ["@bug-17389", "@P3", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_dsearch");
    const titles = [`${run}_alpha_one`, `${run}_alpha_two`];
    let folderId;
    const dashboardIds = [];

    test.beforeAll(async ({ browser }) => {
      const page = await browser.newPage();
      try {
        folderId = await createDashboardFolder(
          page,
          `${run}_folder`,
          "all folders search e2e",
        );
        for (const title of titles) {
          dashboardIds.push(
            await createDashboard(
              page,
              {
                version: 8,
                title,
                description: "",
                tabs: [{ tabId: "default", name: "Default", panels: [] }],
              },
              folderId,
            ),
          );
        }
      } finally {
        await page.close();
      }
    });

    test.afterAll(async ({ browser }) => {
      const page = await browser.newPage();
      try {
        for (const id of dashboardIds)
          await deleteDashboard(page, id, folderId);
        if (folderId) await deleteDashboardFolder(page, folderId);
      } finally {
        await page.close();
      }
    });

    test("typing more while the first search is in flight lists the newest query's match", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const list = new PageManager(page).dashboardListSearch;
      await list.open();
      await list.chooseAllFolders();
      const hold = await list.holdFirstTitleSearch();

      await list.typeQuery(`${run}_al`);
      await expect
        .poll(() => hold.titles.length, {
          message: "the first search was sent",
          timeout: 15000,
        })
        .toBeGreaterThan(0);
      await list.typeQuery(titles[0]);

      await expect(list.nameCell(titles[0])).toBeVisible({ timeout: 20000 });
      await hold.firstDone;
      await list.nextFrames();
      await list.tableSettled.waitFor({ state: "visible", timeout: 15000 });
      await expect(list.nameCell(titles[0])).toBeVisible();
      await expect(list.nameCell(titles[1])).toHaveCount(0);
      testLogger.info("Title searches sent", { titles: hold.titles });
    });

    test("a no-match All folders search shows No dashboards found with Clear filters, which clears the search", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      const list = new PageManager(page).dashboardListSearch;
      await list.open();
      await list.chooseAllFolders();

      await list.typeQuery(`${run}_no_such_dashboard`);
      await expect(list.emptyState).toContainText("No dashboards found", {
        timeout: 20000,
      });
      await expect(list.clearFiltersAction).toBeVisible();
      await list.clearFiltersAction.click();
      await expect(list.searchInput).toHaveValue("");
    });
  },
);
