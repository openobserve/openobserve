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
const PAGE_SIZE = 50;
const TOTAL = 120;
const LATE = 10;

test.describe("Logs paging on a relative range keeps the first run's window", () => {
  test.describe.configure({ mode: "serial" });
  const STREAM = `lpf2u_page_${uniqueSuffix()}`;
  let pm;

  test.beforeAll(async ({ request }) => {
    const now = Date.now();
    const rows = Array.from({ length: TOTAL }, (_, seq) => ({
      _timestamp: (now - 60000 - seq * 1000) * 1000,
      seq,
      kind: "early",
    }));
    await ingestRows(request, ORG, STREAM, rows);
    await waitForSearchable(request, ORG, STREAM, TOTAL);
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
    "page 2 is read from the same window as page 1, so rows ingested since are not mixed in",
    { tag: ["@logsRegression", "@regression", "@P2", "@pagination"] },
    async ({ page, request }) => {
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "15m",
        sql_mode: "false",
        quick_mode: "false",
        rows: String(PAGE_SIZE),
        columns: Buffer.from(JSON.stringify(["seq", "kind"])).toString("base64"),
      });
      const sent = pm.logsPage.trackSearchRequests({ stream: STREAM });
      await pm.logsPage.runQueryAndWaitForResults();
      await expect
        .poll(() => pm.logsPage.getVisibleResultTitleText(), { timeout: 30000 })
        .toMatch(new RegExp(`^1 to ${PAGE_SIZE} out of ${TOTAL} events`));
      const firstPage = sent.filter((r) => r.searchType === "ui" && !r.histogram && r.size > 0 && !r.from);
      expect(firstPage.length, "Setup: page 1 sent a hits search").toBeGreaterThan(0);
      const window = { start: firstPage.at(-1).startTime, end: firstPage.at(-1).endTime };

      // Newer rows that a recomputed "last 15 minutes" would put at the top of the list.
      const nowUs = Date.now() * 1000;
      await ingestRows(
        request,
        ORG,
        STREAM,
        Array.from({ length: LATE }, (_, i) => ({ _timestamp: nowUs - i * 1000, seq: -1 - i, kind: "late" })),
      );
      await waitForSearchable(request, ORG, STREAM, TOTAL + LATE);

      await pm.logsPage.clickPageNumber(2);
      await expect
        .poll(() => pm.logsPage.getVisibleResultTitleText(), { timeout: 30000 })
        .toMatch(new RegExp(`^${PAGE_SIZE + 1} to ${2 * PAGE_SIZE} out of ${TOTAL} events`));

      const secondPage = sent.filter((r) => r.searchType === "ui" && !r.histogram && r.from === PAGE_SIZE);
      expect(secondPage.length, "page 2 sends its own hits search").toBeGreaterThan(0);
      for (const r of secondPage) {
        expect({ start: r.startTime, end: r.endTime }, "page 2 reuses page 1's window").toEqual(window);
      }
      const seqs = (await pm.logsPage.getResultRowTexts()).map((t) => Number(t.match(/(-?\d+)\s+(?:early|late)\s*$/)?.[1]));
      expect(seqs[0], "page 2 starts at the 51st row of the first run").toBe(PAGE_SIZE);
    },
  );
});
