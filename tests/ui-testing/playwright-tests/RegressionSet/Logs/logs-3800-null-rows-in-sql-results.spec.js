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
const {
  LogsSqlHitsPage,
  isEmptyHit,
} = require("../../../pages/logsPages/logsSqlHitsPage.js");
const {
  LogsFieldValuesPage,
} = require("../../../pages/logsPages/logsFieldValuesPage.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_3800_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const TAGS = ["@bug-3800", "@P1", "@regression", "@logsRegression"];

const ROWS_PER_GROUP = 2;
const REAL_ROUTES = ["checkout", "search"];

function seedRows() {
  const nowUs = Date.now() * 1000;
  let i = 0;
  const row = (fields) => ({
    _timestamp: nowUs - 60e6 - i++ * 1000,
    level: "info",
    ...fields,
  });
  const rows = [];
  for (let n = 0; n < ROWS_PER_GROUP; n++) {
    rows.push(row({ route: "checkout", a: "a1", b: "b1", x: 1 }));
    rows.push(row({ route: "search", a: "a2", b: "b2", x: 2 }));
    rows.push(row({ a: "a3", b: "b3", x: 3 }));
    rows.push(row({ x: 4 }));
  }
  return rows;
}

test.describe("Logs SQL results keep all-NULL rows for DISTINCT and GROUP BY (#3800)", () => {
  // Every test only reads the one stream that beforeAll seeds.
  test.describe.configure({ mode: "serial" });
  const rows = seedRows();
  let pm;
  let sqlHits;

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
    sqlHits = new LogsSqlHitsPage(page, pm.logsPage);
  });

  test(
    "SELECT DISTINCT keeps the empty value next to the real values",
    { tag: TAGS },
    async () => {
      const hits = await sqlHits.runSql(
        STREAM,
        `SELECT DISTINCT route FROM "${STREAM}"`,
        /distinct\s+"?route"?/i,
      );

      const empty = hits.filter((hit) => isEmptyHit(hit, ["route"]));
      const real = hits.filter((hit) => !isEmptyHit(hit, ["route"])).map((hit) => hit.route);
      expect(real.sort(), "the real routes come back").toEqual(REAL_ROUTES);
      expect(empty, "one empty route row comes back").toHaveLength(1);
      expect(hits, "distinct values plus the empty one").toHaveLength(REAL_ROUTES.length + 1);
      await sqlHits.expectResultRowCount(REAL_ROUTES.length + 1);
    },
  );

  test(
    "GROUP BY keeps the group whose grouped columns are all empty",
    { tag: TAGS },
    async () => {
      const hits = await sqlHits.runSql(
        STREAM,
        `SELECT a, b, count(*) AS c FROM "${STREAM}" GROUP BY a, b`,
        /group\s+by\s+"?a"?\s*,\s*"?b"?/i,
      );

      const empty = hits.filter((hit) => isEmptyHit(hit, ["a", "b"]));
      expect(empty, "the group with no a and no b comes back once").toHaveLength(1);
      expect(Number(empty[0].c), "it counts the rows that lack both").toBe(ROWS_PER_GROUP);
      expect(hits, "three real groups plus the empty one").toHaveLength(4);
      await sqlHits.expectResultRowCount(4);
    },
  );

  test(
    "GROUP BY with only the grouped columns selected keeps the all-NULL row",
    { tag: TAGS },
    async () => {
      const hits = await sqlHits.runSql(
        STREAM,
        `SELECT a, b FROM "${STREAM}" GROUP BY a, b`,
        /select\s+"?a"?\s*,\s*"?b"?\s+from[\s\S]*group\s+by/i,
      );

      expect(
        hits.filter((hit) => isEmptyHit(hit, ["a", "b"])),
        "the all-NULL group comes back once",
      ).toHaveLength(1);
      expect(hits, "three real groups plus the empty one").toHaveLength(4);
      await sqlHits.expectResultRowCount(4);
    },
  );

  test(
    "an aggregate over no rows without DISTINCT or GROUP BY still returns no hit",
    { tag: TAGS },
    async () => {
      const hits = await sqlHits.runSql(
        STREAM,
        `SELECT max(x) AS m FROM "${STREAM}" WHERE x > 1000000`,
        /max\(\s*"?x"?\s*\)/i,
      );

      expect(hits, "no all-NULL row for a query without DISTINCT or GROUP BY").toEqual([]);
      await sqlHits.expectResultRowCount(0);
    },
  );

  test(
    "the field values list labels the missing-value group empty, never undefined",
    { tag: TAGS },
    async ({ page }) => {
      const fieldValues = new LogsFieldValuesPage(page);
      await fieldValues.openLogs(ORG, STREAM);
      await fieldValues.expandField("route");
      const keys = await fieldValues.waitForStableValues("route");

      expect(keys.sort(), "real routes plus the missing-value row").toEqual(
        [...REAL_ROUTES, "__null__"].sort(),
      );
      await fieldValues.expectValueCheckboxVisible("route", null);
      await fieldValues.expectValueCount("route", "__null__", 4);

      const label = page
        .locator(`[data-test="${fieldValues.valueRowPrefix("route")}__null__"]`)
        .locator('[data-test="field-values-panel-value-text"]');
      await expect(label).not.toContainText("undefined");
      await expect(label, "the label is blank or the empty marker").toHaveText(
        /^\s*(\(empty\))?\s*$/,
      );
      await expect(
        page.locator(fieldValues.valuesPanel).first(),
        "no value in the panel reads undefined",
      ).not.toContainText("undefined");
    },
  );
});
