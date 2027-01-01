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
} = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const NOTE = "sort by name, order by date";
const ROW_COUNT = 40;
// Rows sit outside the editor's 15-minute value lookup, and msg exceeds its 10-value cap, so both behaviours are exercised.
const ROWS = Array.from({ length: ROW_COUNT }, (_, i) => ({
  _timestamp: Date.now() * 1000 - 20 * 60e6 - i * 30e6,
  code: i % 5 === 0 ? 500 : i % 5 === 1 ? 503 : 200,
  level: i % 4 === 0 ? "error" : "info",
  svc_name: i % 3 === 0 ? "alpha" : "beta",
  limit: i % 10,
  note: i % 4 === 0 ? NOTE : "plain",
  "http.req-id": i % 8 === 0 ? "x1" : `y${i}`,
  path: i % 6 === 0 ? "" : `/api/v${i % 3}`,
  group: `g${i % 4}`,
  msg: `m-${i}-${(i * 7919) % 100003}`,
}));

test.describe("Logs filter bar and query editor (#17052)", () => {
  // Tests run fully parallel and beforeAll runs once per worker, so each worker seeds its own stream.
  let STREAM;
  let pm;

  test.beforeAll(async ({ request }, workerInfo) => {
    STREAM = `e2e_17052_fb_w${workerInfo.workerIndex}_${uniqueSuffix()}`;
    await ingestRows(request, ORG, STREAM, ROWS);
    await waitForSearchable(request, ORG, STREAM, ROWS.length);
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
    "#17052 P2: SQL-mode Include keeps the filter outside a quoted \"limit\" name and an 'order by' literal",
    { tag: ["@bug-17052", "@P2", "@regression", "@logsRegression"] },
    async () => {
      const where = `"limit" > 5 AND note = '${NOTE}'`;
      const sql = `SELECT * FROM "${STREAM}" WHERE ${where}`;
      await pm.logsPage.openLogsWithSqlQuery(STREAM, sql, "1h");
      expect(await pm.logsPage.runQueryAndReadHitsCount()).toBe(
        ROWS.filter((r) => r.limit > 5 && r.note === NOTE).length,
      );

      await pm.logsPage.includeSidebarFieldValue("svc_name", "alpha");
      const query =
        await pm.logsPage.getQueryEditorTextWhenReady("svc_name = 'alpha'");
      testLogger.info(`Query after include: ${query}`);
      expect(query.replace(/\s+/g, " ").trim()).toBe(
        `${sql} AND svc_name = 'alpha'`,
      );

      expect(await pm.logsPage.runQueryAndReadHitsCount()).toBe(
        ROWS.filter(
          (r) => r.limit > 5 && r.note === NOTE && r.svc_name === "alpha",
        ).length,
      );
    },
  );

  test(
    "#17052 P3: the editor suggests values for a double-quoted field name",
    {
      tag: [
        "@bug-17052",
        "@P3",
        "@regression",
        "@logsRegression",
        "@autosuggestions",
      ],
    },
    async ({ page }) => {
      await pm.logsPage.openLogsInQueryEditor(STREAM);
      await pm.logsPage.waitForStreamFieldsLoaded("group");
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsPage.seedQueryEditorForTyping("");
      await page.keyboard.type(`"group" = '`, { delay: 30 });
      const rows = await pm.logsPage.expectSuggestValueOffered("g0");
      for (const value of ["g1", "g2", "g3"])
        expect(
          rows.some((r) => r.includes(value)),
          `${value} is offered`,
        ).toBe(true);
    },
  );

  test(
    "#17052 P3: msg = ' offers values and the capped-list hint",
    {
      tag: [
        "@bug-17052",
        "@P3",
        "@regression",
        "@logsRegression",
        "@autosuggestions",
      ],
    },
    async ({ page }) => {
      await pm.logsPage.openLogsInQueryEditor(STREAM);
      await pm.logsPage.waitForStreamFieldsLoaded("group");
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsPage.seedQueryEditorForTyping("");
      await page.keyboard.type("msg = '", { delay: 30 });
      await pm.logsPage.expectSuggestValueOffered("m-");
      await expect
        .poll(() => pm.logsPage.getSuggestWidgetText(), { timeout: 15000 })
        .toContain("10 values shown · type to filter");
    },
  );

  test(
    "#17052 P3: Reset in SQL mode leaves count(*) AS cnt as typed and not marked changed",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async ({ page }) => {
      const sql = `SELECT svc_name, count(*) AS cnt FROM "${STREAM}" GROUP BY svc_name`;
      await pm.logsPage.openLogsWithSqlQuery(STREAM, sql, "1h");
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.isRunQueryPending()).toBe(false);
      // Control: a typed change raises the flag and undoing it clears it, so the false checks can fail.
      await pm.logsPage.seedQueryEditorForTyping(sql);
      await page.keyboard.type("x");
      await expect.poll(() => pm.logsPage.isRunQueryPending()).toBe(true);
      await page.keyboard.press("Backspace");
      await expect.poll(() => pm.logsPage.getQueryEditorText()).toBe(sql);
      await expect.poll(() => pm.logsPage.isRunQueryPending()).toBe(false);

      const versionBefore = await pm.logsPage.getQueryEditorVersionId();
      await pm.logsPage.clickResetFiltersButton();
      await expect
        .poll(() => pm.logsPage.getQueryEditorVersionId(), {
          message: "Reset writes the editor",
        })
        .toBeGreaterThan(versionBefore);
      expect(await pm.logsPage.getQueryEditorText()).toBe(sql);
      expect(await pm.logsPage.isRunQueryPending()).toBe(false);
    },
  );

  test(
    "#17052 P3: recent searches show short times, reopen when an edit empties the editor and stay closed after Escape",
    {
      tag: [
        "@bug-17052",
        "@bug-17869",
        "@P3",
        "@regression",
        "@logsRegression",
      ],
    },
    async ({ page }) => {
      await pm.logsPage.openLogsInQueryEditor(STREAM);
      await pm.logsPage.waitForStreamFieldsLoaded("group");
      await pm.logsPage.setQueryEditorValue("level = 'error'");
      await pm.logsPage.runQueryAndWaitForResults();

      await pm.logsPage.openLogsInQueryEditor(STREAM);
      await pm.logsPage.waitForStreamFieldsLoaded("group");
      const dropdown = pm.logsPage.recentSearchesFocusDropdown();
      await pm.logsPage.clickQueryEditorLines();
      await expect(dropdown).toBeVisible({ timeout: 15000 });
      const times = await pm.logsPage.getRecentFocusRowTimes();
      testLogger.info("recent search times", { times });
      for (const time of times)
        expect(time).toMatch(/^(now|in \d+[a-z]{1,2}|\d+[a-z]{1,2} ago)$/);

      // Escape from the list, not the editor, is the dismissal that keeps focus in the editor.
      await pm.logsPage.focusFirstRecentSearchRow();
      await page.keyboard.press("Escape");
      await expect(dropdown).toBeHidden();
      await pm.logsPage.startCountingRecentSearchesDropdownShows();
      // A blank editor counts as empty, so a space is an edit that leaves it empty.
      await page.keyboard.type(" ");
      await page.keyboard.type("x");
      await expect.poll(() => pm.logsPage.getQueryEditorText()).toBe(" x");
      expect(
        await pm.logsPage.recentSearchesDropdownShowCount(),
        "an edit that leaves the editor empty right after Escape keeps recent searches closed",
      ).toBe(0);
      await page.keyboard.press("Backspace");
      await page.keyboard.press("Backspace");
      expect(await pm.logsPage.getQueryEditorText()).toBe("");
      await expect(
        dropdown,
        "the next edit ends the Escape dismissal, so emptying reopens the list",
      ).toBeVisible();

      await page.keyboard.type("level = ", { delay: 30 });
      await expect(dropdown).toBeHidden();
      expect(await pm.logsPage.getQueryEditorText()).toBe("level = ");
      const shownBeforeClear =
        await pm.logsPage.recentSearchesDropdownShowCount();
      for (let i = 0; i < "level = ".length; i++)
        await page.keyboard.press("Backspace");
      expect(await pm.logsPage.getQueryEditorText()).toBe("");
      await expect(
        dropdown,
        "emptying the editor reopens recent searches",
      ).toBeVisible();
      expect(
        (await pm.logsPage.recentSearchesDropdownShowCount()) -
          shownBeforeClear,
        "emptying the editor opens recent searches exactly once",
      ).toBe(1);
    },
  );
});
