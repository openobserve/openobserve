const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  ingestRows,
  waitForSearchable,
  deleteStreamOrFail,
  rerunWindowRows,
} = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { pinAutoQuery } = require("../../utils/dashboard-auto-run-fixtures.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_16987_rerun_${Math.random().toString(36).slice(2, 8)}`;
// The 15-minute rows are at most 3 min old and the rest 20-33 min old, so both windows hold for 12 min.
const RECENT = 11;
const OLDER = 26;
const ERRORS = 60;
const INFOS = 40;

test.describe("Search re-runs after a tab switch and during a histogram load (#16987)", () => {
  test.describe.configure({ mode: "serial" });
  const rows = rerunWindowRows({
    recent: RECENT,
    older: OLDER,
    errors: ERRORS,
    infos: INFOS,
  });
  let pm;

  test.beforeAll(async ({ request }) => {
    await ingestRows(request, ORG, STREAM, rows);
    await waitForSearchable(request, ORG, STREAM, rows.length);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "a time change made on Visualize re-runs Search on the way back, so the grid holds only the new window",
    { tag: ["@bug-16987", "@P2", "@regression", "@logsRegression"] },
    async ({ page }) => {
      await pinAutoQuery(page, true);
      await page.addInitScript(() =>
        localStorage.setItem("oo_toggle_auto_run", "true"),
      );
      await pm.logsPage.openLogsWithQueryText(STREAM, "age != 'burst'", "1h");
      await pm.logsPage.runQueryAndWaitForResults();
      expect(
        await pm.logsPage.getResultHitsCount(),
        "Setup: the last hour holds the recent and the older rows",
      ).toBe(RECENT + OLDER);

      await pm.logsPage.clickBuildToggle();
      await pm.logsPage.pickRelativeTimeUntilApplied("15-m", "Past 15 Minutes");
      await pm.logsPage.expectNoQueryInFlight(60000);

      const sent = pm.logsPage.trackSearchRequests({ stream: STREAM });
      await pm.logsPage.clickLogsToggle();
      await expect
        .poll(() => pm.logsPage.hitSearchSql(sent).length, {
          timeout: 30000,
          message: "coming back to Search after a time change must re-run it",
        })
        .toBeGreaterThan(0);
      await pm.logsPage.expectTrackedSearchesSettled(sent);
      expect(
        await pm.logsPage.getResultHitsCount(),
        "the total is the new window's",
      ).toBe(RECENT);
      const shown = await pm.logsPage.getLogsTableRowTexts(RECENT + OLDER);
      expect(shown.length).toBe(RECENT);
      expect(
        shown.filter((text) => !text.includes("recent")),
        "no row from the old window",
      ).toEqual([]);
    },
  );

  test(
    "a run started while the previous histogram is loading still draws its own histogram",
    { tag: ["@bug-16987", "@P2", "@regression", "@logsRegression"] },
    async ({ page }) => {
      const held = [];
      await page.route(
        (url) => pm.logsPage.isHistogramUrl(url),
        async (route) => {
          if (held.length === 0) {
            held.push(route);
            return;
          }
          await route.continue();
        },
      );
      await pm.logsPage.openLogsWithQueryText(STREAM, "age = 'burst'", "15m");
      // The page may run on load; only a page that did not gets an explicit Run.
      const ranOnLoad = await expect
        .poll(() => held.length, { timeout: 5000 })
        .toBe(1)
        .then(
          () => true,
          () => false,
        );
      if (!ranOnLoad) await pm.logsPage.clickRunQueryButton();
      await expect
        .poll(() => held.length, {
          timeout: 30000,
          message: "Setup: run A asks for its histogram",
        })
        .toBe(1);
      await pm.logsPage.expectResultsGridSettledWithRows();

      const sent = pm.logsPage.trackSearchRequests({ stream: STREAM });
      await pm.logsPage.setQueryEditorContent("level = 'error'");
      await pm.logsPage.runQueryWithShortcut();

      await expect
        .poll(
          () =>
            pm.logsPage
              .hitSearchSql(sent)
              .some((sql) => sql.includes("level = 'error'")),
          { timeout: 30000, message: "Setup: the shortcut starts run B" },
        )
        .toBe(true);
      await expect
        .poll(
          () =>
            sent.some((r) => r.histogram && r.sql.includes("level = 'error'")),
          {
            timeout: 30000,
            message: "run B asks for its own histogram while A's is held",
          },
        )
        .toBe(true);
      // Chrome may drop a streamed histogram body once the app reads it, so the drawn bars are read instead.
      await expect
        .poll(() => pm.logsPage.getHistogramBarState(), {
          timeout: 30000,
          message: "run B's drawn histogram counts its own 60 rows",
        })
        .toEqual({ bars: ERRORS, loading: false });
      await pm.logsPage.expectHistogramDrawn();
      await held[0].abort().catch(() => {});
    },
  );
});
