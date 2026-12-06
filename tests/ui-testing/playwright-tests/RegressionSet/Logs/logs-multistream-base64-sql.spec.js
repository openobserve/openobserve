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
const FILTER = "level = 'warn'";
const WARN = { a: 3, b: 5 };
const INFO_PER_STREAM = 6;

test.describe("Logs search with base64 SQL encoding on", () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const STREAM_A = `lpf2v_b64_a_${RUN}`;
  const STREAM_B = `lpf2v_b64_b_${RUN}`;
  let pm;
  let logsActions;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    for (const [stream, warn] of [
      [STREAM_A, WARN.a],
      [STREAM_B, WARN.b],
    ]) {
      const rows = Array.from({ length: warn + INFO_PER_STREAM }, (_, i) => ({
        _timestamp: nowUs - 60e6 - i * 1e6,
        level: i < warn ? "warn" : "info",
        seq: i,
      }));
      await ingestRows(request, ORG, stream, rows);
      await waitForSearchable(request, ORG, stream, rows.length);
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
    logsActions = new LogsActionsPage(page);
    // The flag only tells the UI to encode; the server decodes any request by its own `encoding` field.
    await logsActions.pinConfig({ sql_base64_enabled: true });
  });

  test(
    "a single-stream filter is sent base64-encoded and returns the matching rows",
    { tag: ["@multiStream", "@P2", "@regression", "@logsRegression"] },
    async () => {
      const sent = logsActions.trackHitsSearchBodies();
      await pm.logsPage.openLogsWithQueryText(STREAM_A, FILTER, "15m");
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getResultHitsCount()).toBe(WARN.a);
      const last = sent.at(-1);
      expect(last?.encoding, "the pinned flag reached the request").toBe("base64");
      expect(LogsActionsPage.decodeSearchSql(last)).toContain(FILTER);
    },
  );

  test(
    "a two-stream filter returns the matching rows of both streams",
    { tag: ["@multiStream", "@P2", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithQueryText(`${STREAM_A},${STREAM_B}`, FILTER, "15m");
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getResultHitsCount()).toBe(WARN.a + WARN.b);
      const rows = await pm.logsPage.getResultRowTexts();
      expect(rows.filter((r) => r.includes(STREAM_A)).length).toBe(WARN.a);
      expect(rows.filter((r) => r.includes(STREAM_B)).length).toBe(WARN.b);
    },
  );
});
