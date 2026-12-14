// Alert list panels: import refuses an out-of-range maximum, and a custom No data text replaces the empty title (o2-enterprise#3803, PR #17524).

const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");
const { deleteDashboardsTitled } = require("../../utils/dashboard-seed-api.js");

const PANEL_TITLE = "alerts in empty folder";
const NO_DATA_TEXT = "Nothing is firing here";

const alertListPanel = (id, title, config) => ({
  id,
  type: "alert-list",
  title,
  description: "",
  queryType: "sql",
  layout: { x: 0, y: 0, w: 96, h: 12, i: 1 },
  queries: [
    {
      query: "",
      customQuery: false,
      fields: {
        stream: "",
        stream_type: "logs",
        x: [],
        y: [],
        z: [],
        filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
      },
      config: { promql_legend: "" },
    },
  ],
  config: { show_legends: true, ...config },
});

test.describe(
  "Alert list panel follow-ups (o2-enterprise#3803)",
  {
    tag: ["@bug-3803", "@P3", "@regression", "@dashboardRegression"],
  },
  () => {
    const run = seed.newRunId("e2e_alertlist");
    const dashboardIds = [];
    let alertFolderId;

    test.afterAll(async ({ browser }) => {
      await seed.cleanupDashboardAndStreams(dashboardIds, []);
      await seed.deleteAlertFolder(alertFolderId);
      // A build that wrongly accepts the file leaves the imported dashboard behind.
      const page = await browser.newPage();
      try {
        await deleteDashboardsTitled(page, "default", `${run}_import`);
      } finally {
        await page.close();
      }
    });

    test("importing an alert list panel with alert_list_max 5000 is refused and creates nothing", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      const title = `${run}_import`;
      await navigateToBase(page);
      const pm = new PageManager(page);
      await pm.dashboardListSearch.open();
      await pm.dashboardImport.clickImportDashboard();
      await pm.dashboardImport.uploadDashboardJson(`${title}.json`, {
        version: 8,
        dashboardId: `${run}_id`,
        title,
        description: "",
        variables: { list: [], showDynamicFilters: false },
        tabs: [
          {
            tabId: "default",
            name: "Default",
            panels: [
              alertListPanel("p_max", "too many alerts", {
                alert_list_max: 5000,
              }),
            ],
          },
        ],
      });
      await pm.dashboardImport.clickImportButton();

      // The range check must be the only refusal, or the file would fail for an unrelated reason.
      await expect(pm.dashboardImport.importErrorValidationMessage).toHaveText(
        ["Dashboard 1: Panel p_max: Maximum alerts must be between 1 and 1000"],
        { timeout: 15000 },
      );
      expect(
        await seed.listDashboardTitles(),
        "the refused file created no dashboard",
      ).not.toContain(title);
    });

    test("an alert list with no matching alerts shows the panel's own No data text", async ({
      page,
    }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      alertFolderId = await seed.createAlertFolder(`${run}_folder`);
      dashboardIds.push(
        await seed.createDashboard(`${run}_dash`, [
          alertListPanel("p_empty", PANEL_TITLE, {
            alert_list_folder: alertFolderId,
            no_data_text: NO_DATA_TEXT,
          }),
        ]),
      );
      await navigateToBase(page);
      const pm = new PageManager(page);
      await pm.dashboardPointExplorer.openDashboard(
        seed.dashboardUrl(dashboardIds[0]),
      );

      await expect(
        pm.dashboardNotices.panelAlertListEmpty(PANEL_TITLE),
      ).toContainText(NO_DATA_TEXT, { timeout: 30000 });
      await expect(
        pm.dashboardNotices.panelAlertListEmpty(PANEL_TITLE),
      ).not.toContainText("No alerts match");
    });
  },
);
