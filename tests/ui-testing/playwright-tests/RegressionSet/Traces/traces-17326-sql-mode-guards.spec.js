const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { decodeSearchSql } = require("../../utils/auto-run-helpers.js");

const ORG = getOrgIdentifier() || "default";

// Traces sends its SQL base64-encoded, so a request body is only searchable once decoded.
function trackSearchSql(page) {
  const sent = [];
  page.on("request", (request) => {
    if (request.method() !== "POST" || !/\/_search/.test(request.url())) return;
    let body = null;
    try {
      body = JSON.parse(request.postData() || "{}");
    } catch {
      body = null;
    }
    if (body?.query?.sql) sent.push(decodeSearchSql(body));
  });
  return sent;
}

test.describe("Traces Spans view SQL Mode guards (#17326)", () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "two statements are refused with a message and never sent",
    { tag: ["@bug-17326", "@P2", "@regression", "@tracesRegression"] },
    async ({ page }) => {
      await pm.tracesPage.navigateToTraces();
      await pm.tracesPage.isStreamSelectVisible();
      await pm.tracesPage.selectTraceStream("default");
      await pm.tracesPage.switchToSpansMode();
      await pm.tracesPage.toggleSqlModeFromToolbar();
      await pm.tracesPage.expectSqlMode(true);
      const sent = trackSearchSql(page);
      const runAndExpectSent = async (marker) => {
        await pm.tracesPage.setQueryEditorValue(
          `SELECT * FROM "default" WHERE span_kind != '${marker}'`,
        );
        await pm.tracesPage.runSearch();
        await expect
          .poll(() => sent.some((sql) => sql.includes(marker)), {
            timeout: 15000,
          })
          .toBe(true);
      };

      await runAndExpectSent("e2e_17326_before");
      await pm.tracesPage.setQueryEditorValue(
        `SELECT * FROM "default" WHERE span_kind != 'e2e_17326_blocked'; SELECT 1`,
      );
      await pm.tracesPage.runSearch();
      await expect(
        page.getByText("Only one statement can run.").first(),
      ).toBeVisible();
      // Runs go out in order, so a blocked run that leaked would be sent before this later one.
      await runAndExpectSent("e2e_17326_after");
      expect(sent.filter((sql) => sql.includes("e2e_17326_blocked"))).toEqual(
        [],
      );
    },
  );

  test(
    "a link whose query cannot be decoded warns and opens with an empty filter",
    { tag: ["@bug-17326", "@P2", "@regression", "@tracesRegression"] },
    async ({ page }) => {
      const sent = trackSearchSql(page);
      await page.goto(
        `/web/traces?org_identifier=${ORG}&stream=default&period=15m&query=%40%40%40%40`,
      );
      await expect(
        page.getByText("The query in this link could not be read").first(),
      ).toBeVisible();
      // The editor starts empty, so it is read only after the link's search has gone out.
      await expect
        .poll(() => sent.length, { timeout: 15000 })
        .toBeGreaterThan(0);
      expect(sent.filter((sql) => sql.includes("@"))).toEqual([]);
      await pm.tracesPage.expectQueryEditorValue("");
    },
  );
});
