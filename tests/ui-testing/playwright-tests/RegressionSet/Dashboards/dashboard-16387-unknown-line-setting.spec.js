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

    const createLinePanelDashboard = async (config) => {
      const id = await seed.createDashboard(`${run}_${dashboardIds.length}`, [
        seed.panel(
          PANEL_ID,
          "line with stored setting",
          "line",
          [seed.countPerMinuteQuery("e2e_automate", "logs")],
          { config },
        ),
      ]);
      dashboardIds.push(id);
      return id;
    };

    const panelConfig = async (dashboardId) => {
      const dashboard = await seed.getDashboard(dashboardId);
      return dashboard.tabs[0].panels.find((p) => p.id === PANEL_ID).config;
    };

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams(dashboardIds, []);
    });

    test('a panel stored with tooltip_sort "by_magic" saves from the panel editor and keeps the value', async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      const dashboardId = await createLinePanelDashboard({
        tooltip_sort: "by_magic",
      });
      expect(
        (await panelConfig(dashboardId)).tooltip_sort,
        "Precondition: the server stored the unknown value",
      ).toBe("by_magic");

      await navigateToBase(page);
      const validation = new PageManager(page).dashboardPanelValidation;
      await validation.openPanelEditor(dashboardId, PANEL_ID);
      await validation.savePanelExpectSaved();

      expect((await panelConfig(dashboardId)).tooltip_sort).toBe("by_magic");
    });

    test('Edit JSON blocks Save for a newly typed tooltip_mode "sideways", naming the panel and the Tooltip setting', async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      const dashboardId = await createLinePanelDashboard({});

      await navigateToBase(page);
      const validation = new PageManager(page).dashboardPanelValidation;
      await validation.openDashboard(dashboardId);
      await validation.openJsonEditor();

      const json = JSON.parse(await validation.readJson());
      const target = json.tabs[0].panels.find((p) => p.id === PANEL_ID);
      const withMode = (mode) => {
        target.config = { ...target.config, tooltip_mode: mode };
        return JSON.stringify(json, null, 2);
      };
      const saves = validation.recordDashboardSaves(dashboardId);
      await validation.replaceJson(withMode("sideways"));
      const refusal = `Panel ${PANEL_ID}: Unsupported value "sideways" for Tooltip`;
      await expect(validation.jsonErrors).toContainText(refusal);

      await validation.saveJson();
      await expect(validation.jsonDrawer).toBeVisible();
      await expect(validation.jsonErrors).toContainText(refusal);

      // A later valid save is the settle point: a PUT from the refused click would be sent before it.
      await validation.replaceJson(withMode("single"));
      await expect(validation.jsonErrors).toHaveCount(0);
      await validation.saveJsonAndWaitForSave(dashboardId);
      expect(saves, "only the valid save reached the server").toHaveLength(1);
      expect((await panelConfig(dashboardId)).tooltip_mode).toBe("single");
    });
  },
);
