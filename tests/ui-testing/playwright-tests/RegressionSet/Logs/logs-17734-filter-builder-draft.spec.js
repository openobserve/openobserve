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
const ROW_COUNT = 200;
// A run loads one 50-row page, so each filtered result must be smaller than that to tell it from an unfiltered run.
const PAGE_SIZE = 50;
const codeOf = (i) => (i < 15 ? 500 : i < 30 ? 503 : i % 2 ? 200 : 404);
const NEWEST_US = Math.floor(Date.now() / 1000) * 1e6 - 2 * 60e6;
// Every 29th row belongs to u043 (7 of 200).
const ROWS = Array.from({ length: ROW_COUNT }, (_, i) => ({
  _timestamp: NEWEST_US - i * 3e6,
  code: codeOf(i),
  user_id: i % 29 === 3 ? "u043" : `u${String(100 + i)}`,
  message: `request ${i}`,
}));

test.describe("Logs filter builder keeps a half-built filter on Run (#17734)", () => {
  // Tests run fully parallel and beforeAll runs once per worker, so each worker seeds its own stream.
  let STREAM;
  let pm;

  test.beforeAll(async ({ request }, workerInfo) => {
    STREAM = `e2e_17734_fb_w${workerInfo.workerIndex}_${uniqueSuffix()}`;
    await ingestRows(request, ORG, STREAM, ROWS);
    await waitForSearchable(request, ORG, STREAM, ROW_COUNT);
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
    "#17734 P2: Run query with code IN 500, 503 ticked but not applied filters the results and keeps the chip",
    { tag: ["@bug-17734", "@P2", "@regression", "@logsRegression"] },
    async () => {
      const builder = await pm.logsPage.openLogsInFilterBuilder(STREAM);
      await pm.logsPage.waitForStreamFieldsLoaded("code");
      const sqls = pm.logsPage.trackResultSearchSql();
      await builder.openForNew();
      await builder.pickField("code");
      await builder.pickOperator("IN");
      // The values are ticked in the list and neither Apply nor Enter is pressed.
      for (const value of ["500", "503"]) await builder.pickSuggestion(value);

      const expected = ROWS.filter((r) => r.code === 500 || r.code === 503).length;
      expect(expected, "the filter must narrow the result").toBeLessThan(
        PAGE_SIZE,
      );
      expect(
        await pm.logsPage.runQueryAndReadHitsCount(),
        "Run applies the draft instead of dropping it",
      ).toBe(expected);
      expect(sqls.at(-1)).toMatch(/code IN \(500, 503\)/);
      await builder.expectChipCount(1);
      await builder.expectValue(0, "500, 503");
    },
  );

  test(
    "#17734 P2: with auto-run off, Run query with code IN 500, 503 ticked but not applied filters the results",
    { tag: ["@bug-17734", "@P2", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.setAutoRunBeforeLoad(false);
      const builder = await pm.logsPage.openLogsInFilterBuilder(STREAM);
      await pm.logsPage.waitForStreamFieldsLoaded("code");
      await builder.openForNew();
      await builder.pickField("code");
      await builder.pickOperator("IN");
      for (const value of ["500", "503"]) await builder.pickSuggestion(value);

      const expected = ROWS.filter((r) => r.code === 500 || r.code === 503).length;
      expect(
        await pm.logsPage.runQueryAndReadHitsCount(),
        "Run applies the draft instead of dropping it",
      ).toBe(expected);
      await builder.expectChipCount(1);
    },
  );

  test(
    "#17734 P2: Run query with user_id = u043 typed but not confirmed filters the results and keeps the chip",
    { tag: ["@bug-17734", "@P2", "@regression", "@logsRegression"] },
    async () => {
      const builder = await pm.logsPage.openLogsInFilterBuilder(STREAM);
      await pm.logsPage.waitForStreamFieldsLoaded("code");
      const sqls = pm.logsPage.trackResultSearchSql();
      await builder.openForNew();
      await builder.pickField("user_id");
      await builder.pickOperator("=");
      // The value is typed and Enter is not pressed.
      await builder.typeInPicker("u043");

      const expected = ROWS.filter((r) => r.user_id === "u043").length;
      expect(expected, "the filter must narrow the result").toBeLessThan(
        PAGE_SIZE,
      );
      expect(
        await pm.logsPage.runQueryAndReadHitsCount(),
        "Run applies the draft instead of dropping it",
      ).toBe(expected);
      expect(sqls.at(-1)).toMatch(/user_id = 'u043'/);
      await builder.expectChip("user_id", "u043");
      await builder.expectChipCount(1);
    },
  );
});
