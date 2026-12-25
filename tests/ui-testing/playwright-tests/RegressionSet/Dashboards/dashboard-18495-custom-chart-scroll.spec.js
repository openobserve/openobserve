const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const { deleteDashboardsTitled } = require("../../utils/dashboard-seed-api.js");

const SHORT_VIEWPORT = { width: 1280, height: 600 };

let dashboardName;

test.describe(
  "Custom chart editor column scrolls to the full query (#18495)",
  { tag: ["@dashboards", "@dashboardCustomChartScroll", "@regression", "@P2", "@all"] },
  () => {
    test.beforeEach(async ({ page }) => {
      dashboardName = `Cc18495_${Date.now().toString(36)}`;
      await page.setViewportSize(SHORT_VIEWPORT);
      await navigateToBase(page);
      await new PageManager(page).dashboardPage.navigateToDashboards();
    });

    test.afterEach(async ({ page }) => {
      await deleteDashboardsTitled(page, "default", dashboardName);
    });

    test("the column scrolls and the query editor keeps its full height", async ({ page }) => {
      const pm = new PageManager(page);
      await pm.dashboardPage.addCustomChart(dashboardName);

      const m = await pm.dashboardPage.measureCustomChartScrollColumn();

      // Pre-fix the column clipped its content instead of scrolling it.
      expect(m.overflowY).toBe("auto");
      expect(m.scrollHeight).toBeGreaterThan(m.clientHeight);
      expect(m.scrollTop).toBeGreaterThan(0);
      expect(m.editorHeight).toBeGreaterThanOrEqual(m.declaredEditorHeight - 1);
      expect(Math.abs(m.editorBottomGap)).toBeLessThanOrEqual(1);
    });
  },
);
