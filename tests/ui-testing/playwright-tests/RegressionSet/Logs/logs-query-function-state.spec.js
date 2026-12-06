const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { LogsFieldValuesPage } = require("../../../pages/logsPages/logsFieldValuesPage.js");
const {
  ingestRows,
  waitForSearchable,
  deleteStreamOrFail,
} = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const ROWS = 5;
const MARK = "lpf2u_fn_applied";
const VRL = `.fnmark = "${MARK}"`;
const REWRITE_VRL = '.level = "rewritten"';
const b64 = (text) => Buffer.from(text, "utf8").toString("base64");

test.describe("Logs query function state", () => {
  test.describe.configure({ mode: "serial" });
  const STREAM = `lpf2u_fnurl_${uniqueSuffix()}`;
  let pm;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    const rows = Array.from({ length: ROWS }, (_, i) => ({ _timestamp: nowUs - 60e6 - i * 1e6, level: "info", seq: i }));
    await ingestRows(request, ORG, STREAM, rows);
    await waitForSearchable(request, ORG, STREAM, ROWS);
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
    "a link with functionContent runs the search with that function and shows its output",
    { tag: ["@logsRegression", "@regression", "@P2", "@queryFunction"] },
    async ({ page }) => {
      const functionsSent = [];
      page.on("request", (req) => {
        if (req.method() !== "POST" || !/\/_search(_stream)?$/.test(new URL(req.url()).pathname)) return;
        if (new URL(req.url()).searchParams.get("is_ui_histogram") === "true") return;
        const q = JSON.parse(req.postData() || "{}").query || {};
        functionsSent.push(q.query_fn ?? null);
      });
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "15m",
        sql_mode: "false",
        quick_mode: "false",
        fn_editor: "true",
        functionContent: b64(VRL),
      });
      await pm.logsPage.runQueryAndWaitForResults();

      expect(functionsSent.length, "a hits search was sent").toBeGreaterThan(0);
      const sent = functionsSent.at(-1);
      expect(sent, "the hits search carries the restored function").toBeTruthy();
      expect(Buffer.from(sent, "base64").toString("utf8").trim()).toBe(VRL);
      const rows = await pm.logsPage.getResultRowTexts();
      expect(rows.length).toBe(ROWS);
      for (const row of rows) expect(row).toContain(MARK);
    },
  );

  test(
    "with the function editor turned off, the grid and the field values both read the stored values",
    { tag: ["@logsRegression", "@regression", "@P2", "@queryFunction"] },
    async ({ page }) => {
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "15m",
        sql_mode: "false",
        quick_mode: "false",
        fn_editor: "true",
        functionContent: b64(REWRITE_VRL),
      });
      await pm.logsPage.runQueryAndWaitForResults();
      const rewritten = await pm.logsPage.getResultRowTexts();
      expect(rewritten.length, "Precondition: the grid shows every row").toBe(ROWS);
      for (const row of rewritten) {
        expect(row, "Precondition: the shown function rewrites the grid").toContain('"level":"rewritten"');
      }

      await pm.logsPage.hideFunctionEditor();
      await pm.logsPage.runQueryAndWaitForResults();
      const rows = await pm.logsPage.getResultRowTexts();
      expect(rows.length).toBe(ROWS);
      for (const row of rows) expect(row, "a hidden function does not touch the grid").toContain('"level":"info"');

      const fieldValues = new LogsFieldValuesPage(page);
      await fieldValues.expandField("level");
      expect(await fieldValues.waitForValues("level"), "field values match the grid").toEqual(["info"]);
      await fieldValues.expectValueCount("level", "info", ROWS);
    },
  );
});
