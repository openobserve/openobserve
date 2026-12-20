const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { TracesRegressionPage } = require("../../../pages/tracesPages/tracesRegressionPage.js");
const {
  ingestRows,
  waitForSearchable,
  deleteStreamOrFail,
} = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const ROWS = 60;
const SPACING_US = 14e6;

test.describe("Logs histogram brush", () => {
  test.describe.configure({ mode: "serial" });
  const STREAM = `lpf2u_brush_${uniqueSuffix()}`;
  const timestamps = [];
  let pm;
  let tr;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    for (let i = 0; i < ROWS; i++) timestamps.push(nowUs - 20e6 - i * SPACING_US);
    await ingestRows(request, ORG, STREAM, timestamps.map((ts, seq) => ({ _timestamp: ts, seq })));
    await waitForSearchable(request, ORG, STREAM, ROWS);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    tr = new TracesRegressionPage(page);
  });

  test(
    "dragging across the histogram sets an absolute range inside the old one and reruns on it",
    { tag: ["@logsRegression", "@regression", "@P2", "@histogram"] },
    async ({ page }) => {
      await pm.logsPage.openLogsWithParams(STREAM, { period: "15m", sql_mode: "false", quick_mode: "false" });
      const sent = pm.logsPage.trackSearchRequests({ stream: STREAM });
      await pm.logsPage.runQueryAndWaitForResults();
      await expect
        .poll(() => pm.logsPage.getVisibleResultTitleText(), { timeout: 30000 })
        .toMatch(new RegExp(` out of ${ROWS} events`));
      const before = sent.filter((r) => r.searchType === "ui" && !r.histogram && r.size > 0).at(-1);
      const sentBefore = sent.length;

      await tr.untilSearchesSettle(() => tr.brushLogsHistogram(0.3, 0.6));

      await expect(page).toHaveURL(/[?&]from=\d+.*&to=\d+|[?&]to=\d+.*&from=\d+/, { timeout: 15000 });
      const url = new URL(page.url()).searchParams;
      expect(url.get("period"), "a brushed range is absolute").toBeNull();
      const from = Number(url.get("from"));
      const to = Number(url.get("to"));
      expect(from).toBeGreaterThanOrEqual(before.startTime);
      expect(to).toBeLessThanOrEqual(before.endTime);
      expect(to - from, "the brush narrows the range").toBeLessThan((before.endTime - before.startTime) * 0.6);

      const rerun = sent.slice(sentBefore).filter((r) => r.searchType === "ui" && !r.histogram && r.size > 0);
      expect(rerun.length, "the brush reruns the hits search").toBeGreaterThan(0);
      expect({ start: rerun.at(-1).startTime, end: rerun.at(-1).endTime }).toEqual({ start: from, end: to });

      const expected = timestamps.filter((ts) => ts >= from && ts < to).length;
      expect(expected, "Precondition: the brushed range holds some, not all, rows").toBeGreaterThan(0);
      expect(expected).toBeLessThan(ROWS);
      await expect
        .poll(() => pm.logsPage.getVisibleResultTitleText(), { timeout: 30000 })
        .toMatch(new RegExp(` out of ${expected} events`));
    },
  );
});
