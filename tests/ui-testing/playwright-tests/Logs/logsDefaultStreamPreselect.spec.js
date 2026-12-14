const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");
const { getAuthHeaders, getOrgIdentifier } = require("../utils/cloud-auth.js");
const {
  ingestRows,
  waitForSearchable,
  deleteStreamOrFail,
} = require("../utils/auto-run-helpers.js");

const ORG = getOrgIdentifier() || "default";
const NEWER_STREAM = `e2e_defstream_${Date.now()}`;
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

async function logsStreamExists(request, name) {
  const base = process.env.INGESTION_URL || process.env.ZO_BASE_URL;
  const response = await request.get(
    `${base.replace(/\/$/, "")}/api/${ORG}/streams?type=logs`,
    { headers: getAuthHeaders() },
  );
  expect(response.ok(), `stream list: ${response.status()}`).toBe(true);
  const body = await response.json();
  return (body.list || []).some((entry) => entry.name === name);
}

test.describe("Logs preselects the default stream on a first visit (#17369)", () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    // A shared org's existing default stream is used as is; it is created, and left behind, only when missing.
    if (!(await logsStreamExists(request, "default"))) {
      await ingestRows(
        request,
        ORG,
        "default",
        rows("default", DOC_TIME_MAX.default),
      );
      await waitForSearchable(request, ORG, "default", 3);
    }
    await ingestRows(
      request,
      ORG,
      NEWER_STREAM,
      rows(NEWER_STREAM, DOC_TIME_MAX[NEWER_STREAM]),
    );
    await waitForSearchable(request, ORG, NEWER_STREAM, 3);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, NEWER_STREAM);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    pm = new PageManager(page);
  });

  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test(
    "a visit with no stream in the URL and nothing remembered selects default, not the newest stream",
    { tag: ["@logs", "@all", "@P2", "@defaultStreamPreselect"] },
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
      // Only the two seeded streams are listed, so other specs' newer streams in the shared org cannot win the pick.
      await page.route(/\/api\/[^/]+\/streams(\?|$)/, async (route) => {
        const request = route.request();
        if (request.method() !== "GET" || !request.url().includes("type=logs"))
          return route.continue();
        const response = await route.fetch();
        const body = await response.json().catch(() => null);
        if (!body || !Array.isArray(body.list))
          return route.fulfill({ response });
        // Stream stats land only after the WAL flushes to storage, minutes later, so the list carries the seeded times.
        body.list = body.list
          .filter((entry) => DOC_TIME_MAX[entry.name])
          .map((entry) => ({
            ...entry,
            stats: {
              ...(entry.stats || {}),
              doc_time_min: DOC_TIME_MAX[entry.name] - 2e6,
              doc_time_max: DOC_TIME_MAX[entry.name],
            },
          }));
        return route.fulfill({ response, json: body });
      });

      await navigateToBase(page);
      await page.goto(`/web/logs?org_identifier=${ORG}`);
      await pm.logsPage.expectSelectedStreamLabel("default");
    },
  );
});
