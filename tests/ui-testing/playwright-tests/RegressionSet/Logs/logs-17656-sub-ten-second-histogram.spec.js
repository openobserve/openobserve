// OSS#17656: a range under 10 s draws one bucket per second inside the range, not a padded minute or a missing bucket.
const { test, expect, navigateToBase } = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const { LogsHistogramPage } = require("../../../pages/logsPages/logsHistogramPage.js");
const { ingestRows, waitForSearchable, deleteStreamOrFail } = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_17656_${uniqueSuffix()}`;
const MINUTE_MS = 60 * 1000;
// Whole minutes inside the last hour, so every second below is fixed and still searchable by the readiness poll.
const EARLY = Math.floor((Date.now() - 30 * MINUTE_MS) / MINUTE_MS) * MINUTE_MS;
const LATE = EARLY + 5 * MINUTE_MS;

test.describe("Logs histogram under ten seconds (#17656)", () => {
  test.describe.configure({ mode: "serial" });
  let histogram;

  const expectBars = async (shape) => {
    await expect.poll(() => histogram.readBars(), { message: "the chart exposes its series via getOption() (readBars returned null)", timeout: 60000 }).not.toBeNull();
    await histogram.expectBars(shape);
  };

  test.beforeAll(async ({ request }) => {
    const rows = [EARLY + 2000, EARLY + 6000, LATE + 52000, LATE + 57000].map((ms, i) => ({ _timestamp: ms * 1000, seq: i }));
    await ingestRows(request, ORG, STREAM, rows);
    await waitForSearchable(request, ORG, STREAM, rows.length);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    histogram = new LogsHistogramPage(page);
  });

  test("a 9 s range draws 9 one-second buckets, rows in the 3rd and 7th", {
    tag: ["@logsRegression", "@regression", "@P2", "@histogram"],
  }, async () => {
    await histogram.openAbsoluteRange(STREAM, EARLY, EARLY + 9000);
    await expectBars({ count: 9, nonZeroAt: [2, 6] });
  });

  test("a 9 s range ending on the last second of a minute keeps its empty seconds", {
    tag: ["@logsRegression", "@regression", "@P2", "@histogram"],
  }, async () => {
    await histogram.openAbsoluteRange(STREAM, LATE + 50000, LATE + 59000);
    await expectBars({ count: 9, nonZeroAt: [2, 7] });
  });

  test("control: a 60 s range still draws 6 ten-second buckets", {
    tag: ["@logsRegression", "@regression", "@P2", "@histogram"],
  }, async () => {
    await histogram.openAbsoluteRange(STREAM, EARLY, EARLY + MINUTE_MS);
    await expectBars({ count: 6, nonZeroAt: [0] });
  });
});
