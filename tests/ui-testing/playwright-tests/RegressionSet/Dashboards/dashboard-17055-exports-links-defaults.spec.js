// OSS#17055 items 6, 9, 10, 13 and 15: full table downloads, folderless links, PromQL variable quoting, the Home pin's default time and layout-less v1 dashboards.

const fs = require("fs");
const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const PageManager = require("../../../pages/page-manager.js");
const testLogger = require("../../utils/test-logger.js");
const seed = require("../../utils/dashboard-panel-seed.js");
const fx = require("../../utils/dashboard-17055-fixtures.js");
const api = require("../../utils/dashboard-seed-api.js");
const {
  ingestLogRowsAndWaitForCount,
} = require("../../utils/regression-seed-api.js");
const { acquireOrgLock } = require("../../utils/oncall-org-lock.js");

const UI = process.env.ZO_BASE_URL.replace(/\/$/, "");
// More rows than the 1000 a panel query returns by default.
const TABLE_ROWS = 1500;
const TABLE_PANEL = "all rows";
// The Home pin is org-wide; the other pin specs take the same lock.
const HOME_PIN_LOCK = "dashboard-home-pin";

test.describe(
  "Dashboard downloads, links, variables and defaults (#17055)",
  {
    tag: ["@bug-17055", "@P2", "@regression", "@dashboardRegression"],
  },
  () => {
    const dashboardIds = [];
    const streams = [];
    let run;
    let pm;

    test.afterAll(async () => {
      await seed.cleanupDashboardAndStreams(
        dashboardIds.splice(0),
        streams.splice(0),
      );
    });

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      run = seed.newRunId("e2e_17055x");
      await navigateToBase(page);
      pm = new PageManager(page);
    });

    test("a table panel past the default row limit downloads every row as CSV and JSON", async ({
      page,
    }) => {
      test.setTimeout(240000);
      const tableStream = `${run}_rows`;
      streams.push([tableStream, "logs"]);
      const start = seed.minuteStartMs(10);
      await ingestLogRowsAndWaitForCount(
        tableStream,
        Array.from({ length: TABLE_ROWS }, (_, i) => ({
          _timestamp: (start + i * 20) * 1000,
          n: i,
          msg: `row ${i}`,
        })),
        120000,
      );
      const id = await seed.createDashboard(`${run}_table`, [
        seed.panel("p_rows", TABLE_PANEL, "table", [
          fx.rawTableQuery(tableStream),
        ]),
      ]);
      dashboardIds.push(id);
      await pm.dashboardPointExplorer.openDashboard(seed.dashboardUrl(id));
      // The chip proves the panel itself holds a capped result, so the download had to fetch the rest.
      await expect(
        pm.dashboardNotices.panelNoticeChip(TABLE_PANEL, "partial"),
      ).toBeVisible({ timeout: 40000 });

      const csv = fs.readFileSync(
        await pm.dashboardPanelEdit.downloadPanelFile(TABLE_PANEL, "csv"),
        "utf8",
      );
      expect(
        csv.trim().split(/\r?\n/).length - 1,
        "CSV rows under the header",
      ).toBe(TABLE_ROWS);

      const json = JSON.parse(
        fs.readFileSync(
          await pm.dashboardPanelEdit.downloadPanelFile(TABLE_PANEL, "json"),
          "utf8",
        ),
      );
      expect(json.rows, "JSON rows").toHaveLength(TABLE_ROWS);
    });

    test("a dashboard link without a folder opens the dashboards list and no request fails", async ({
      page,
    }) => {
      const folder = await api.createDashboardFolder(
        page,
        `${run}_folder`,
        "17055 folderless link",
      );
      const id = await api.createDashboard(
        page,
        fx.emptyV8Dashboard(`${run}_no_folder`),
        folder,
      );
      try {
        const failed = [];
        page.on("response", (r) => {
          if (r.status() >= 400 && r.url().includes("/api/"))
            failed.push(`${r.status()} ${r.request().method()} ${r.url()}`);
        });
        await page.goto(
          `${UI}/web/dashboards/view?org_identifier=${api.orgIdentifier()}&dashboard=${id}`,
        );
        await expect(page).toHaveURL(/\/web\/dashboards\?/, { timeout: 30000 });
        await expect(pm.dashboardListSearch.tableSettled).toBeVisible({
          timeout: 30000,
        });
        expect(failed).toEqual([]);
      } finally {
        await api.deleteDashboard(page, id, folder);
        await api.deleteDashboardFolder(page, folder);
      }
    });

    test("a PromQL panel keeps an apostrophe in a variable value and escapes a double quote and a backslash", async ({
      page,
    }) => {
      const metric = `${run}_metric`;
      const id = await seed.createDashboard(
        `${run}_promql`,
        [
          fx.promqlPanel(
            "p_apostrophe",
            "apostrophe",
            `${metric}{svc="$apos"}`,
            metric,
          ),
          fx.promqlPanel(
            "p_escaped",
            "escaped",
            `${metric}{svc="$quoted"}`,
            metric,
          ),
        ],
        {
          variables: [
            fx.customVariable("apos", "o'neil"),
            fx.customVariable("quoted", 'a"b\\c'),
          ],
        },
      );
      dashboardIds.push(id);
      const sent = fx.trackPanelPromql(page);
      await pm.dashboardPointExplorer.openDashboard(seed.dashboardUrl(id));

      await expect
        .poll(() => sent.p_apostrophe, { timeout: 40000 })
        .toBe(`${metric}{svc="o'neil"}`);
      await expect
        .poll(() => sent.p_escaped, { timeout: 40000 })
        .toBe(`${metric}{svc="a\\"b\\\\c"}`);
    });

    test("a dashboard pinned to Home opens on its own default time range", async ({
      page,
    }, testInfo) => {
      test.setTimeout(240000);
      const title = `${run}_pin`;
      const releasePinLock = await acquireOrgLock(HOME_PIN_LOCK, {
        testInfo,
        timeout: 240000,
      });
      try {
        const before = await api.readHomePin(page);
        const id = await api.createDashboard(
          page,
          fx.hourDefaultDashboard(title),
        );
        try {
          await page.goto(
            `${UI}/web/dashboards?org_identifier=${api.orgIdentifier()}&folder=default`,
          );
          await expect(pm.dashboardList.dashboardRow(title)).toBeVisible({
            timeout: 30000,
          });
          const pinSaved = await pm.dashboardList.setHomeFromRowMenu(
            title,
            api.orgIdentifier(),
          );
          expect(pinSaved.ok()).toBeTruthy();

          await navigateToBase(page);
          await pm.homePage.openPinnedDashboardTab(title);
          await expect(pm.homePage.pinnedDashboardDatePicker).toContainText(
            "Past 1 Hour",
            { timeout: 30000 },
          );
        } finally {
          await api.restoreHomePin(page, before);
          await api.deleteDashboard(page, id);
        }
      } finally {
        releasePinLock();
      }
    });

    test("a v1 dashboard without a layout list is listed in All folders search and opens with its panel", async ({
      page,
    }) => {
      const v1Title = `${run}_v1_no_layouts`;
      const otherTitle = `${run}_v8_other`;
      const v1Id = await api.createDashboard(
        page,
        fx.layoutlessV1Dashboard(v1Title),
      );
      dashboardIds.push(v1Id);
      dashboardIds.push(
        await api.createDashboard(page, fx.emptyV8Dashboard(otherTitle)),
      );
      const pageErrors = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));

      const list = pm.dashboardListSearch;
      await list.open();
      await list.chooseAllFolders();
      await list.typeQuery(run);
      await expect(list.nameCell(otherTitle)).toBeVisible({ timeout: 30000 });
      await expect(list.nameCell(v1Title)).toBeVisible();

      await pm.dashboardPointExplorer.openDashboard(seed.dashboardUrl(v1Id));
      await expect(pm.dashboardPointExplorer.panelContainers).toHaveCount(1);
      expect(pageErrors).toEqual([]);
    });
  },
);
