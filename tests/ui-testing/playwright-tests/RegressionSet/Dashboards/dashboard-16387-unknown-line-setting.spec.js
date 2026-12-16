// A line panel loaded with an unknown tooltip order still saves, and Edit JSON refuses a newly typed unknown value (#16387, PR #17385).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");

const PANEL_ID = "p_unknown";

test.describe(
  "Unknown panel setting values (#16387)",
  {
    tag: ["@bug-16387", "@P3", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_unknown");
    const dashboardIds = [];

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams(dashboardIds, []);
    });

    test('a panel stored with tooltip_sort "by_magic" saves from the panel editor and keeps the value', async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      const dashboardId = await seed.createDashboard(`${run}_0`, [
        seed.panel(
          PANEL_ID,
          "line with stored setting",
          "line",
          [seed.countPerMinuteQuery("e2e_automate", "logs")],
          { config: { tooltip_sort: "by_magic" } },
        ),
      ]);
      dashboardIds.push(dashboardId);
      expect(
        (await seed.getPanelConfig(dashboardId, PANEL_ID)).tooltip_sort,
        "Precondition: the server stored the unknown value",
      ).toBe("by_magic");

      await navigateToBase(page);
      const validation = new PageManager(page).dashboardPanelValidation;
      await validation.openPanelEditor(dashboardId, PANEL_ID);
      await validation.savePanelExpectSaved();

      expect(
        (await seed.getPanelConfig(dashboardId, PANEL_ID)).tooltip_sort,
      ).toBe("by_magic");
    });

    test('Edit JSON blocks Save for a newly typed tooltip_mode "sideways", naming the panel and the Tooltip setting', async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      const dashboardId = await seed.createDashboard(`${run}_1`, [
        seed.panel(
          PANEL_ID,
          "line with stored setting",
          "line",
          [seed.countPerMinuteQuery("e2e_automate", "logs")],
          { config: {} },
        ),
      ]);
      dashboardIds.push(dashboardId);

      await navigateToBase(page);
      const validation = new PageManager(page).dashboardPanelValidation;
      await validation.openDashboard(dashboardId);
      await validation.openJsonEditor();

      const json = await validation.readJson();
      const saves = validation.recordDashboardSaves(dashboardId);
      await validation.replaceJson(
        seed.withPanelConfig(json, PANEL_ID, { tooltip_mode: "sideways" }),
      );
      const refusal = `Panel ${PANEL_ID}: Unsupported value "sideways" for Tooltip`;
      await expect(validation.jsonErrors).toContainText(refusal);

      await validation.saveJson();
      await expect(validation.jsonDrawer).toBeVisible();
      await expect(validation.jsonErrors).toContainText(refusal);

      // A later valid save is the settle point: a PUT from the refused click would be sent before it.
      await validation.replaceJson(
        seed.withPanelConfig(json, PANEL_ID, { tooltip_mode: "single" }),
      );
      await expect(validation.jsonErrors).toHaveCount(0);
      await validation.saveJsonAndWaitForSave(dashboardId);
      expect(saves, "only the valid save reached the server").toHaveLength(1);
      expect(
        (await seed.getPanelConfig(dashboardId, PANEL_ID)).tooltip_mode,
      ).toBe("single");
    });
  },
);
