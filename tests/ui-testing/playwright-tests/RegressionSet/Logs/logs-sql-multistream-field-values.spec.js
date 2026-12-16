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
// Each arm keeps a different level, so a value count that ignores an arm's WHERE reads the other level's rows too.
const A = { svc: "alpha", warn: 3, info: 4 };
const B = { svc: "beta", warn: 5, info: 2 };

test.describe("Logs field values for a SQL query over two streams", () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const STREAM_A = `lpf2v_sqlms_a_${RUN}`;
  const STREAM_B = `lpf2v_sqlms_b_${RUN}`;
  let pm;
  let values;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    for (const [stream, spec] of [
      [STREAM_A, A],
      [STREAM_B, B],
    ]) {
      const total = spec.warn + spec.info;
      const rows = Array.from({ length: total }, (_, i) => ({
        _timestamp: nowUs - 60e6 - i * 1e6,
        svc: spec.svc,
        level: i < spec.warn ? "warn" : "info",
      }));
      await ingestRows(request, ORG, stream, rows);
      await waitForSearchable(request, ORG, stream, total);
    }
  });

  test.afterAll(async ({ request }) => {
    const errors = [];
    for (const stream of [STREAM_A, STREAM_B])
      await deleteStreamOrFail(request, ORG, stream).catch((e) => errors.push(e.message));
    if (errors.length) throw new Error(`cleanup failed: ${errors.join("; ")}`);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    values = new LogsFieldValuesPage(page);
  });

  test(
    "each stream's values are counted under its own WHERE clause",
    { tag: ["@fieldValues", "@multiStream", "@P2", "@regression", "@logsRegression"] },
    async () => {
      // Plain UNION ALL: the values plan does not split a UNION ALL BY NAME into its arms.
      const sql =
        `SELECT * FROM "${STREAM_A}" WHERE level = 'warn' UNION ALL ` +
        `SELECT * FROM "${STREAM_B}" WHERE level = 'info'`;
      await pm.logsPage.openLogsWithParams(`${STREAM_A},${STREAM_B}`, {
        period: "15m",
        sql_mode: "true",
        quick_mode: "false",
        query: Buffer.from(sql, "utf8").toString("base64"),
      });
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getResultHitsCount(), "setup: the union run").toBe(A.warn + B.info);

      await values.expandField("svc");
      await values.expectValueCount("svc", A.svc, A.warn);
      await values.expectValueCount("svc", B.svc, B.info);
      expect((await values.waitForStableValues("svc")).sort()).toEqual([A.svc, B.svc]);
    },
  );
});
