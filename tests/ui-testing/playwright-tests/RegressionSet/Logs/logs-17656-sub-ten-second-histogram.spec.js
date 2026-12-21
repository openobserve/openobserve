// OSS#17656: a range under 10 s draws one bucket per second inside the range, not a padded minute or a missing bucket.
const { test, expect, navigateToBase } = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const { LogsHistogramPage } = require("../../../pages/logsPages/logsHistogramPage.js");
const { waitForSearchable, deleteStreamOrFail } = require("../../utils/auto-run-helpers.js");
const { getHeaders, getIngestionUrl } = require("../../utils/data-ingestion.js");
const { ingestWithRetry } = require("../../utils/ingest-retry.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_17656_${uniqueSuffix()}`;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
// Whole minutes in the last hour so the readiness poll sees them; HOUR_END is the :59 minute of the previous hour.
const EARLY = Math.floor((Date.now() - 30 * MINUTE_MS) / MINUTE_MS) * MINUTE_MS;
const HOUR_END = Math.floor(Date.now() / HOUR_MS) * HOUR_MS - MINUTE_MS;

test.describe("Logs histogram under ten seconds (#17656)", () => {
  test.describe.configure({ mode: "serial" });
  let histogram;

  test.beforeAll(async ({ request }) => {
    const rows = [EARLY + 2000, EARLY + 6000, HOUR_END + 52000, HOUR_END + 57000].map((ms, i) => ({ _timestamp: ms * 1000, seq: i }));
    // A duplicated row only deepens a bar that is already non-zero, so a resend cannot change what these tests assert.
    const ingest = await ingestWithRetry(() => request.post(getIngestionUrl(ORG, STREAM), { headers: getHeaders(), data: rows }), {
      label: `ingest ${STREAM}`,
      resendDropped: true,
    });
    expect(ingest.status(), "Precondition: the rows must ingest").toBe(200);
    await waitForSearchable(request, ORG, STREAM, 2);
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
    await histogram.expectBarsOnceChartReady({ count: 9, nonZeroAt: [2, 6] });
  });

  test("a 9 s range ending at HH:59:59 keeps its empty seconds", {
    tag: ["@logsRegression", "@regression", "@P2", "@histogram"],
  }, async () => {
    await histogram.openAbsoluteRange(STREAM, HOUR_END + 50000, HOUR_END + 59000);
    await histogram.expectBarsOnceChartReady({ count: 9, nonZeroAt: [2, 7] });
  });

  test("control: a 60 s range still draws 6 ten-second buckets", {
    tag: ["@logsRegression", "@regression", "@P2", "@histogram"],
  }, async () => {
    await histogram.openAbsoluteRange(STREAM, EARLY, EARLY + MINUTE_MS);
    await histogram.expectBarsOnceChartReady({ count: 6, nonZeroAt: [0] });
  });
});
