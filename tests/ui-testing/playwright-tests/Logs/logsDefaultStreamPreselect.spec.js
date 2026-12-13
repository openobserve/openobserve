const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");
const {
  ingestRows,
  waitForSearchable,
} = require("../utils/auto-run-helpers.js");

// Own org, so no other spec's newer stream or persisted pick can decide what Logs preselects.
const ORG = `e2e_defstream_${Date.now()}`;
const NEWER_STREAM = "zz_newest_stream";
const MINUTE_US = 60 * 1000 * 1000;

const NOW_US = Date.now() * 1000;
const DOC_TIME_MAX = {
  default: NOW_US - 10 * MINUTE_US,
  [NEWER_STREAM]: NOW_US - MINUTE_US,
};

const rows = (stream, newestUs) =>
  Array.from({ length: 3 }, (_, i) => ({
    _timestamp: newestUs - i * 1e6,
    message: `${stream} row ${i}`,
  }));

test.describe("Logs preselects the default stream on a first visit (#17369)", () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    for (const [stream, newestUs] of Object.entries(DOC_TIME_MAX)) {
      await ingestRows(request, ORG, stream, rows(stream, newestUs));
      await waitForSearchable(request, ORG, stream, 3);
    }
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test(
    "a visit with no stream in the URL and nothing remembered selects default, not the newest stream",
    { tag: ["@logs", "@P2", "@defaultStreamPreselect"] },
    async ({ page }) => {
      // The newest-stream preselect only runs under the auto-run cost guard, which CI's server leaves off.
      await page.route(/\/api\/[^/]+\/config(\?.*)?$/, async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        const response = await route.fetch();
        const body = await response.json().catch(() => ({}));
        await route.fulfill({
          response,
          json: {
            ...body,
            auto_query_enabled: true,
            auto_query_max_scan_mb: 100000,
          },
        });
      });
      // Stream stats land only after the WAL flushes to storage, minutes later, so the list carries the seeded times.
      await page.route(/\/api\/[^/]+\/streams(\?|$)/, async (route) => {
        if (route.request().method() !== "GET") return route.continue();
        const response = await route.fetch();
        const body = await response.json().catch(() => null);
        if (!body || !Array.isArray(body.list))
          return route.fulfill({ response });
        for (const entry of body.list) {
          const max = DOC_TIME_MAX[entry.name];
          if (max)
            entry.stats = {
              ...(entry.stats || {}),
              doc_time_min: max - 2e6,
              doc_time_max: max,
            };
        }
        return route.fulfill({ response, json: body });
      });

      await page.goto(`/web/logs?org_identifier=${ORG}`);
      await pm.logsPage.expectSelectedStreamLabel("default");
    },
  );
});
