const {
  test: baseTest,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
import PageManager from "../../pages/page-manager";
import { cleanupTestDashboard } from "./utils/dashCreation.js";
import {
  generateDashboardName,
  reopenPanelConfig,
  discardAndCleanupTestDashboard,
  setupAlertListPanelWithConfig,
} from "./utils/configPanelHelpers.js";
import {
  withAlertListFolders,
  createAlertInFolder,
  pausedAlert,
} from "./utils/alertListFixtures.js";
const testLogger = require("../utils/test-logger.js");
const { isCloudEnvironment } = require("../../pages/cloudPages/cloud-env.js");
const { readConfig } = require("../utils/auto-run-helpers.js");

// What the selects report while an option is left on Default (useHtmlPanelConfig / AlertListPanelConfig).
const DEFAULT_CHOICE = "__default__";
const ALL_FOLDERS = "__all_folders__";

const SORT_LABELS = ["Default (State)", "State", "Name", "Last satisfied"];
const EMPTY_TEXT = "No alerts match this panel's filters";
const MAX_RANGE_ERROR = "Maximum alerts must be between 1 and 1000";

// Each test lists only its own seeded folder: two paused alerts and one never-evaluated
// alert, so state order (live first) differs from name order.
const test = withAlertListFolders(baseTest);

test.describe.configure({ mode: "parallel" });

test.describe("ConfigPanel — Alert List Settings", () => {
  test.beforeEach(async ({ page }) => {
    await navigateToBase(page);
  });

  test(
    "alert list: lists the folder's alerts by state, options show their defaults, needs no query, persists after save",
    { tag: ["@dashboards", "@alertListConfig", "@P0", "@smoke"] },
    async ({ page, request, seedAlertList }) => {
      const pm = new PageManager(page);
      const actions = pm.dashboardPanelActions;
      const configs = pm.dashboardPanelConfigs;
      const dashboardName = generateDashboardName();
      const fx = await seedAlertList();
      const byState = [fx.names.live, fx.names.pausedA, fx.names.pausedM];

      // With Auto Run on (alpha, or a server with auto_query_enabled), the new panel's default count(*) query runs before it becomes an alert list.
      const autoRunOn = isCloudEnvironment() || (await readConfig(request)).auto_query_enabled === true;
      let searchRequests = autoRunOn ? null : actions.recordSearchRequests();
      await setupAlertListPanelWithConfig(page, pm, dashboardName);
      if (autoRunOn) searchRequests = actions.recordSearchRequests();
      await pm.chartTypeSelector.expectChartTypeSelected("alert-list");
      // No query, so Apply must not report "Query-1 is empty" or any other error.
      await expect(actions.dashboardErrorItems).toHaveCount(0);
      await actions.expectAlertListVisible();

      await configs.expectConfigSelectValue(configs.alertListFolderTrigger, ALL_FOLDERS);
      await configs.expectAlertListFolderLabel("Default (All folders)");
      await configs.expectConfigSelectValue(configs.alertListStateTrigger, "");
      await configs.expectConfigSelectValue(configs.alertListSortTrigger, DEFAULT_CHOICE);
      await configs.expectAlertListMax("", "Default: 20");
      expect(await configs.getAlertListSortOptionLabels()).toEqual(SORT_LABELS);

      await configs.selectAlertListFolder(fx.prefix);
      await configs.expectConfigSelectValue(configs.alertListFolderTrigger, fx.folderId);
      // Sorted by state: the never-evaluated alert ranks before the paused ones, then by name.
      await actions.expectAlertListRowNames(byState);
      await actions.applyDashboardBtn();
      await expect(actions.dashboardErrorItems).toHaveCount(0);

      await actions.savePanel();
      await expect(page).not.toHaveURL(/\/add_panel/);
      testLogger.info("Verifying the alert list renders on the dashboard and its folder persists");
      await actions.expectAlertListRowNames(byState);

      await reopenPanelConfig(page, pm);
      await configs.expectConfigSelectValue(configs.alertListFolderTrigger, fx.folderId);
      await configs.expectConfigSelectValue(configs.alertListSortTrigger, DEFAULT_CHOICE);
      await actions.expectAlertListRowNames(byState);
      expect(searchRequests, `alert list sent search requests: ${searchRequests.join(", ")}`).toEqual([]);
      await actions.savePanel();
      await cleanupTestDashboard(page, pm, dashboardName);
    }
  );

  test(
    "sort: Name orders alphabetically and persists; Default resets to state order",
    { tag: ["@dashboards", "@alertListConfig", "@P1"] },
    async ({ page, seedAlertList }) => {
      const pm = new PageManager(page);
      const actions = pm.dashboardPanelActions;
      const configs = pm.dashboardPanelConfigs;
      const dashboardName = generateDashboardName();
      const fx = await seedAlertList();
      const byState = [fx.names.live, fx.names.pausedA, fx.names.pausedM];
      const byName = [fx.names.pausedA, fx.names.pausedM, fx.names.live];

      await setupAlertListPanelWithConfig(page, pm, dashboardName);
      await configs.selectAlertListFolder(fx.prefix);
      await actions.expectAlertListRowNames(byState);

      await configs.selectAlertListSort("Name");
      await configs.expectConfigSelectValue(configs.alertListSortTrigger, "name");
      await actions.expectAlertListRowNames(byName);

      await actions.savePanel();
      testLogger.info("Verifying Sort by = Name persists after save");
      await actions.expectAlertListRowNames(byName);
      await reopenPanelConfig(page, pm);
      await configs.expectConfigSelectValue(configs.alertListSortTrigger, "name");

      // Default drops the key, so the list falls back to state order.
      await configs.selectAlertListSort("Default (State)");
      await configs.expectConfigSelectValue(configs.alertListSortTrigger, DEFAULT_CHOICE);
      await actions.expectAlertListRowNames(byState);
      await actions.savePanel();

      await reopenPanelConfig(page, pm);
      await configs.expectConfigSelectValue(configs.alertListSortTrigger, DEFAULT_CHOICE);
      await actions.expectAlertListRowNames(byState);
      await actions.savePanel();
      await cleanupTestDashboard(page, pm, dashboardName);
    }
  );

  test(
    "states: Paused keeps only disabled alerts and persists; a state with no match shows the empty state; clearing lists all",
    { tag: ["@dashboards", "@alertListConfig", "@P1"] },
    async ({ page, seedAlertList }) => {
      const pm = new PageManager(page);
      const actions = pm.dashboardPanelActions;
      const configs = pm.dashboardPanelConfigs;
      const dashboardName = generateDashboardName();
      const fx = await seedAlertList();
      const all = [fx.names.live, fx.names.pausedA, fx.names.pausedM];
      const pausedOnly = [fx.names.pausedA, fx.names.pausedM];

      await setupAlertListPanelWithConfig(page, pm, dashboardName);
      await configs.selectAlertListFolder(fx.prefix);
      await actions.expectAlertListRowNames(all);

      await configs.setAlertListStates(["paused"]);
      await configs.expectConfigSelectValue(configs.alertListStateTrigger, "paused");
      await actions.expectAlertListRowNames(pausedOnly);

      await actions.savePanel();
      testLogger.info("Verifying States = Paused persists after save");
      await actions.expectAlertListRowNames(pausedOnly);
      await reopenPanelConfig(page, pm);
      await configs.expectConfigSelectValue(configs.alertListStateTrigger, "paused");

      // Nothing in the folder is pending, so this is the empty state, not an error.
      await configs.setAlertListStates(["pending"]);
      await actions.expectAlertListEmpty(EMPTY_TEXT);
      await actions.applyDashboardBtn();
      await expect(actions.dashboardErrorItems).toHaveCount(0);

      // No state picked lists every alert again, including the never-evaluated one.
      await configs.setAlertListStates([]);
      await configs.expectConfigSelectValue(configs.alertListStateTrigger, "");
      await actions.expectAlertListRowNames(all);
      await actions.savePanel();

      await reopenPanelConfig(page, pm);
      await configs.expectConfigSelectValue(configs.alertListStateTrigger, "");
      await actions.savePanel();
      await cleanupTestDashboard(page, pm, dashboardName);
    }
  );

  test(
    "maximum alerts: caps the rows and persists; a value outside 1-1000 is flagged and blocks save",
    { tag: ["@dashboards", "@alertListConfig", "@P1"] },
    async ({ page, seedAlertList }) => {
      const pm = new PageManager(page);
      const actions = pm.dashboardPanelActions;
      const configs = pm.dashboardPanelConfigs;
      const dashboardName = generateDashboardName();
      const fx = await seedAlertList();
      const byName = [fx.names.pausedA, fx.names.pausedM, fx.names.live];

      await setupAlertListPanelWithConfig(page, pm, dashboardName);
      await configs.selectAlertListFolder(fx.prefix);
      await configs.selectAlertListSort("Name");
      await actions.expectAlertListRowNames(byName);

      // The cap applies after sorting, so the first two by name stay.
      await configs.setAlertListMax(2);
      await actions.expectAlertListRowNames(byName.slice(0, 2));
      await actions.savePanel();
      testLogger.info("Verifying Maximum alerts = 2 persists after save");
      await actions.expectAlertListRowNames(byName.slice(0, 2));
      await reopenPanelConfig(page, pm);
      await configs.expectAlertListMax("2");

      for (const invalid of [0, 1001]) {
        await configs.setAlertListMax(invalid);
        await actions.applyDashboardBtn();
        await expect(actions.dashboardErrorItems.filter({ hasText: MAX_RANGE_ERROR })).toHaveCount(1);
        await actions.savePanelExpectingBlocked(MAX_RANGE_ERROR);
        testLogger.info("Out-of-range Maximum alerts blocks save", { invalid });
      }

      // Clearing the field drops the key, so the default of 20 lists all three again.
      await configs.setAlertListMax("");
      await actions.applyDashboardBtn();
      await expect(actions.dashboardErrorItems).toHaveCount(0);
      await actions.expectAlertListRowNames(byName);
      await actions.dismissErrorToasts();
      await actions.savePanel();
      await expect(page).not.toHaveURL(/\/add_panel/);
      await cleanupTestDashboard(page, pm, dashboardName);
    }
  );

  test(
    "row click: opens the alert in a new tab from the panel editor, and in place from the dashboard",
    { tag: ["@dashboards", "@alertListConfig", "@P1"] },
    async ({ page, seedAlertList }) => {
      const pm = new PageManager(page);
      const actions = pm.dashboardPanelActions;
      const configs = pm.dashboardPanelConfigs;
      const dashboardName = generateDashboardName();
      const fx = await seedAlertList();
      const all = [fx.names.live, fx.names.pausedA, fx.names.pausedM];
      const alertId = fx.ids[fx.names.pausedA];
      const detailPath = new RegExp(`/alerts/detail/${alertId}`);

      await setupAlertListPanelWithConfig(page, pm, dashboardName);
      await configs.selectAlertListFolder(fx.prefix);
      await actions.expectAlertListRowNames(all);

      // In the editor the unsaved panel must survive, so the alert opens in a new tab.
      const popup = await actions.clickAlertListRowExpectingNewTab(alertId);
      await popup.waitForURL(detailPath, { timeout: 15000 });
      expect(new URL(popup.url()).searchParams.get("folder")).toBe(fx.folderId);
      await new PageManager(popup).alertDetailPage.expectTitle(fx.names.pausedA);
      await popup.close();
      await expect(page).toHaveURL(/\/add_panel/);
      await configs.expectConfigSelectValue(configs.alertListFolderTrigger, fx.folderId);

      await actions.savePanel();
      await actions.expectAlertListRowNames(all);
      testLogger.info("Clicking an alert row on the saved dashboard");
      await actions.clickAlertListRow(alertId);
      await expect(page).toHaveURL(detailPath, { timeout: 15000 });
      await pm.alertDetailPage.expectTitle(fx.names.pausedA);

      // The editor renders the same rows, so only the URL proves Back reached the dashboard.
      await page.goBack();
      await expect(page).toHaveURL(/\/dashboards\/view/, { timeout: 15000 });
      await expect(page).not.toHaveURL(/\/add_panel/);
      await actions.expectAlertListRowNames(all);
      await cleanupTestDashboard(page, pm, dashboardName);
    }
  );

  test(
    "refresh: the dashboard Refresh button picks up an alert created after the panel loaded",
    { tag: ["@dashboards", "@alertListConfig", "@P1"] },
    async ({ page, seedAlertList }) => {
      const pm = new PageManager(page);
      const actions = pm.dashboardPanelActions;
      const configs = pm.dashboardPanelConfigs;
      const dashboardName = generateDashboardName();
      const fx = await seedAlertList();
      const lateName = `${fx.prefix}_b_late`;

      await setupAlertListPanelWithConfig(page, pm, dashboardName);
      await configs.selectAlertListFolder(fx.prefix);
      await configs.selectAlertListSort("Name");
      await actions.savePanel();
      await actions.expectAlertListRowNames([fx.names.pausedA, fx.names.pausedM, fx.names.live]);

      await createAlertInFolder(page, fx.folderId, pausedAlert(lateName));
      testLogger.info("Created an alert after load; refreshing the dashboard", { lateName });
      const refetch = actions.waitForAlertListFetch(fx.folderId);
      await pm.dashboardTimeRefresh.refreshDashboard();
      expect((await refetch).status()).toBe(200);
      await actions.expectAlertListRowNames([fx.names.pausedA, lateName, fx.names.pausedM, fx.names.live]);
      await cleanupTestDashboard(page, pm, dashboardName);
    }
  );

  test(
    "switching type: alert list to table hides the alert list options; back to alert list restores them and the rows",
    { tag: ["@dashboards", "@alertListConfig", "@P1"] },
    async ({ page, seedAlertList }) => {
      const pm = new PageManager(page);
      const actions = pm.dashboardPanelActions;
      const configs = pm.dashboardPanelConfigs;
      const dashboardName = generateDashboardName();
      const fx = await seedAlertList();
      const all = [fx.names.live, fx.names.pausedA, fx.names.pausedM];

      await setupAlertListPanelWithConfig(page, pm, dashboardName);
      await configs.selectAlertListFolder(fx.prefix);
      await actions.expectAlertListRowNames(all);
      await configs.expectAlertListOptionsVisible(true);

      await pm.chartTypeSelector.selectChartType("table");
      await configs.expandAllConfigSections();
      await configs.expectAlertListOptionsVisible(false);
      await actions.expectAlertListAbsent();

      await pm.chartTypeSelector.selectChartType("alert-list");
      await configs.expandAllConfigSections();
      await configs.expectAlertListOptionsVisible(true);
      await configs.expectConfigSelectValue(configs.alertListFolderTrigger, fx.folderId);
      await actions.expectAlertListRowNames(all);
      await actions.applyDashboardBtn();
      await expect(actions.dashboardErrorItems).toHaveCount(0);

      await discardAndCleanupTestDashboard(page, dashboardName);
    }
  );
});
