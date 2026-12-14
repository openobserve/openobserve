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
} = require("../../utils/auto-run-helpers.js");
const { deleteStream } = require("../../utils/traces-api.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_17546_${Math.random().toString(36).slice(2, 8)}`;
const ROW_COUNT = 40;

const metadataFrames = async (pm) =>
  (await pm.logsPage.getHistogramFrames()).filter((frame) => frame?.results);

const histogramState = (pm) =>
  pm.logsPage._mutateSearchObj((searchObj) => ({
    bars: (searchObj.data.queryResults.aggs || []).reduce(
      (sum, bucket) => sum + Number(bucket.zo_sql_num || 0),
      0,
    ),
    loading: !!searchObj.loadingHistogram,
  }));

test.describe("Histogram bars under streaming aggregation partitions (#17546)", () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    const rows = Array.from({ length: ROW_COUNT }, (_, i) => ({
      _timestamp: nowUs - (i + 1) * 60e6,
      message: `partition row ${i}`,
    }));
    await ingestRows(request, ORG, STREAM, rows);
    await waitForSearchable(request, ORG, STREAM, ROW_COUNT);
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, STREAM, { type: "logs" });
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "a 7 day histogram counts every row once, cold and from cache",
    { tag: ["@bug-17546", "@P2", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.captureHistogramFrames();
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "7d",
        sql_mode: "false",
        quick_mode: "false",
        show_histogram: "true",
      });
      for (const run of ["cold", "cached"]) {
        const seen = (await metadataFrames(pm)).length;
        await pm.logsPage.runQueryAndWaitForResults();
        // Two equal samples in a row, so a sum caught between partitions cannot pass.
        let previous = null;
        await expect
          .poll(
            async () => {
              const state = JSON.stringify(await histogramState(pm));
              const settled = state === previous ? JSON.parse(state) : null;
              previous = state;
              return settled;
            },
            {
              timeout: 60000,
              intervals: [1000],
              message: `${run} histogram must settle`,
            },
          )
          .toEqual({ bars: ROW_COUNT, loading: false });
        // The fix only runs when the server streams several partitions with streaming_aggs on.
        const partitions = (await metadataFrames(pm))
          .slice(seen)
          .map((frame) => frame.streaming_aggs);
        expect(
          partitions.length,
          `${run} histogram partitions`,
        ).toBeGreaterThanOrEqual(2);
        expect(
          partitions.every((on) => on === true),
          `${run} streaming_aggs`,
        ).toBe(true);
      }
    },
  );
});
