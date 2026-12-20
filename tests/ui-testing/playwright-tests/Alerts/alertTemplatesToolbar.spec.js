const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");

// o2-enterprise#3429: a toolbar control once took the whole row and left the
// search box with zero width.
const WIDTHS = [
  { width: 390, height: 844, minSearch: 150 },
  { width: 1280, height: 800, minSearch: 200 },
  { width: 1920, height: 1080, minSearch: 200 },
];

const overlaps = (a, b) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test.describe("Alert Templates toolbar layout", () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  for (const vp of WIDTHS) {
    test(
      `shows a usable search box at ${vp.width}px`,
      { tag: ["@templates-toolbar", "@all"] },
      async ({ page }) => {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await pm.alertTemplatesPage.navigateToTemplates();
        await pm.alertTemplatesPage.waitForTemplateListReady();

        const { search, refresh } = await pm.alertTemplatesPage.getToolbarBoxes();
        testLogger.info("Toolbar boxes", { width: vp.width, search, refresh });

        expect(search).not.toBeNull();
        expect(search.width).toBeGreaterThanOrEqual(vp.minSearch);
        expect(search.x).toBeGreaterThanOrEqual(0);
        expect(search.x + search.width).toBeLessThanOrEqual(vp.width);
        if (refresh) expect(overlaps(search, refresh)).toBe(false);
      },
    );
  }
});
