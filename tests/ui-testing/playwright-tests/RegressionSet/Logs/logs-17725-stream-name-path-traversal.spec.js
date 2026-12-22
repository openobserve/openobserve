const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const ORG = getOrgIdentifier() || "default";
const HOSTILE_STREAM = "../../../config/logout?";
const ENCODED_SCHEMA_PATH = "/streams/..%2F..%2F..%2Fconfig%2Flogout%3F/schema";

test.describe("Logs schema prefetch keeps a URL stream name inside the streams API (#17725)", () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "a crafted stream= link requests the encoded schema path and never reaches /config/logout",
    { tag: ["@bug-17725", "@P1", "@regression", "@logsRegression"] },
    async ({ page }) => {
      const paths = [];
      page.on("request", (request) =>
        paths.push(new URL(request.url()).pathname),
      );
      // A regression must fail this test without logging out the session other workers share; an aborted request is still recorded.
      await page.route("**/config/logout", (route) => route.abort());

      // Pre-fix the browser resolved the dot segments, so the prefetch landed on /config/logout instead.
      const prefetch = page.waitForRequest((request) => {
        const path = new URL(request.url()).pathname;
        return (
          path.endsWith(ENCODED_SCHEMA_PATH) || path.endsWith("/config/logout")
        );
      });
      await page.goto(
        pm.logsPage.logsLink(HOSTILE_STREAM, { period: "15m", refresh: "0" }),
      );
      expect(new URL((await prefetch).url()).pathname).toContain(
        `/api/${ORG}${ENCODED_SCHEMA_PATH}`,
      );

      expect(paths.filter((path) => path.endsWith("/config/logout"))).toEqual(
        [],
      );

      await page.goto(`/web/logs?org_identifier=${ORG}`);
      await pm.logsPage.expectDateTimeButtonVisible();
      expect(new URL(page.url()).pathname).not.toContain("login");
    },
  );
});
