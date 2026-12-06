const { test, expect } = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  ingestRows,
  waitForSearchable,
  deleteStreamOrFail,
} = require("../../utils/auto-run-helpers.js");
const { getAuthHeaders, getOrgIdentifier, isCloudEnvironment } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const WARN_ROWS = 4;
const FILTER = "level = 'warn'";

test.describe("Logs short link opened while logged out", () => {
  test.skip(isCloudEnvironment(), "cloud signs in through Dex, which has no internal login form");
  const STREAM = `lpf2u_short_${uniqueSuffix()}`;
  let shortUrl;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    const rows = Array.from({ length: 10 }, (_, i) => ({
      _timestamp: nowUs - 60e6 - i * 1e6,
      level: i < WARN_ROWS ? "warn" : "info",
    }));
    await ingestRows(request, ORG, STREAM, rows);
    await waitForSearchable(request, ORG, STREAM, rows.length);

    const target = new URL(`${process.env.ZO_BASE_URL}/web/logs`);
    target.search = new URLSearchParams({
      org_identifier: ORG,
      stream_type: "logs",
      stream: STREAM,
      period: "15m",
      sql_mode: "false",
      quick_mode: "false",
      query: Buffer.from(FILTER, "utf8").toString("base64"),
    }).toString();
    const response = await request.post(`${process.env.ZO_BASE_URL}/api/${ORG}/short`, {
      headers: getAuthHeaders(),
      data: { original_url: target.toString() },
    });
    expect(response.status()).toBe(200);
    shortUrl = (await response.json()).short_url;
    expect(shortUrl, "Setup: the server returned a short link").toMatch(/\/short\//);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
  });

  test(
    "signing in from the login page lands on the link's Logs search, not Home",
    { tag: ["@logsRegression", "@regression", "@P2", "@shortLink"] },
    async ({ browser }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      try {
        const page = await context.newPage();
        const pm = new PageManager(page);
        await page.goto(shortUrl);
        await expect(page, "a logged-out visit is sent to the login page").toHaveURL(/\/login/, { timeout: 30000 });

        await pm.loginPage.loginAsInternalUser();
        await pm.loginPage.fillLoginForm(process.env.ZO_ROOT_USER_EMAIL, process.env.ZO_ROOT_USER_PASSWORD);
        await pm.loginPage.submitLoginForm();

        await expect(page).toHaveURL(/\/web\/logs\?/, { timeout: 60000 });
        const landed = new URL(page.url()).searchParams;
        expect(landed.get("stream")).toBe(STREAM);
        expect(Buffer.from(landed.get("query") || "", "base64").toString("utf8").trim()).toBe(FILTER);
        await pm.logsPage.runQueryAndWaitForResults();
        expect(await pm.logsPage.getResultHitsCount()).toBe(WARN_ROWS);
      } finally {
        await context.close();
      }
    },
  );
});
