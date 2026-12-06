const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { LogsActionsPage } = require("../../../pages/logsPages/logsActionsPage.js");
const {
  ingestRows,
  waitForSearchable,
  deleteStreamOrFail,
} = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const ROWS = Array.from({ length: 12 }, (_, i) => ({
  code: i < 5 ? 500 : 200,
  level: i % 2 === 0 ? "warn" : "info",
}));
const count = (pred) => ROWS.filter(pred).length;

test.describe("Logs result cell right-click include and exclude", () => {
  test.describe.configure({ mode: "serial" });
  const STREAM = `lpf2v_cellmenu_${uniqueSuffix()}`;
  let pm;
  let logsActions;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    await ingestRows(
      request,
      ORG,
      STREAM,
      ROWS.map((r, i) => ({ _timestamp: nowUs - 60e6 - i * 1e6, ...r })),
    );
    await waitForSearchable(request, ORG, STREAM, ROWS.length);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    logsActions = new LogsActionsPage(page);
  });

  test(
    "include on a number cell and exclude on a text cell build a query the server runs to the right rows",
    { tag: ["@logsCellActions", "@P2", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "15m",
        sql_mode: "false",
        quick_mode: "false",
        columns: Buffer.from(JSON.stringify(["code", "level"])).toString("base64"),
      });
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getResultHitsCount(), "setup: the unfiltered run").toBe(ROWS.length);

      await logsActions.cellMenuAction("code", "500", "include");
      await expect
        .poll(() => pm.logsPage.getQueryEditorTextCollapsed())
        .toMatch(/^code = 500$/);
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getResultHitsCount()).toBe(count((r) => r.code === 500));

      await logsActions.cellMenuAction("level", "warn", "exclude");
      await expect
        .poll(() => pm.logsPage.getQueryEditorTextCollapsed())
        .toMatch(/^code = 500 and level != 'warn'$/i);
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getResultHitsCount()).toBe(
        count((r) => r.code === 500 && r.level !== "warn"),
      );
    },
  );
});
