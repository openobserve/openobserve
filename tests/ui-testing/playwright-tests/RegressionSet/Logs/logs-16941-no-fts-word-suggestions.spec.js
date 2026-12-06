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
const {
  EDITOR_HOSTS,
  seedEditor,
  waitForMenu,
  waitForMenuRow,
} = require("../../utils/suggest-menu-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const WORD = "timeo";
const MATCH_ALL = /match_all/i;

test.describe("Logs editor suggestions for a typed word (#16941)", () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const FTS = `lpf2v_fts_${RUN}`;
  const NOFTS = `lpf2v_nofts_${RUN}`;
  let pm;

  test.beforeAll(async ({ request }) => {
    const at = (Date.now() - 120000) * 1000;
    await ingestRows(request, ORG, FTS, [{ _timestamp: at, message: "timeout reached" }]);
    await ingestRows(request, ORG, NOFTS, [{ _timestamp: at, msg_text: "timeout reached", code: 42 }]);
    await waitForSearchable(request, ORG, FTS, 1);
    await waitForSearchable(request, ORG, NOFTS, 1);
  });

  test.afterAll(async ({ request }) => {
    const errors = [];
    for (const stream of [FTS, NOFTS])
      await deleteStreamOrFail(request, ORG, stream).catch((e) => errors.push(e.message));
    if (errors.length) throw new Error(`cleanup failed: ${errors.join("; ")}`);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  /** Opens the stream with an empty editor, types WORD and returns the suggest rows it offers. */
  const rowsForTypedWord = async (page, stream) => {
    await pm.logsPage.openLogsWithParams(stream, {
      period: "15m",
      sql_mode: "false",
      quick_mode: "false",
    });
    await pm.logsPage.ensureQueryEditorMode();
    await pm.logsPage.expectNoQueryInFlight(60000);
    await seedEditor(page, EDITOR_HOSTS.logs, "");
    await page.keyboard.type(WORD, { delay: 60 });
    return (await waitForMenu(page, 10000)).rows;
  };

  test(
    "a typed word on a stream with a full-text field offers a match_all row",
    { tag: ["@bug-16941", "@P1", "@regression", "@logsRegression"] },
    async ({ page }) => {
      const rows = await rowsForTypedWord(page, FTS);
      expect(rows.filter((row) => MATCH_ALL.test(row)), `menu: ${rows.join(" | ")}`).not.toEqual([]);
    },
  );

  test(
    "a typed word on a stream with no full-text field offers no match_all row",
    { tag: ["@bug-16941", "@P1", "@regression", "@logsRegression"] },
    async ({ page }) => {
      const first = await rowsForTypedWord(page, NOFTS);
      // The word's str_match row comes from the same provider as match_all, so it marks the word rows as in.
      const menu = await waitForMenuRow(page, /^str_match\b/);
      expect(menu, `no str_match row for the typed word; menu: ${first.join(" | ")}`).not.toBeNull();
      expect(menu.rows.filter((row) => MATCH_ALL.test(row)), `menu: ${menu.rows.join(" | ")}`).toEqual([]);
    },
  );
});
