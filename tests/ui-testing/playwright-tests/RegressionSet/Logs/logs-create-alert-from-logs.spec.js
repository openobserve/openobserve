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
const { getAuthHeaders, getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const MINUTE_US = 60e6;

test.describe("Logs to Alerts: Create alert from a Logs query", () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const STREAM = `e2e_lgap_alert_${RUN}`;
  const WARN_ROWS = 7;
  const SQL = `SELECT level, count(*) AS cnt FROM "${STREAM}" WHERE level = 'warn' GROUP BY level`;
  const createdAlertIds = [];
  let pm;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    const rows = Array.from({ length: 20 }, (_, i) => ({
      _timestamp: nowUs - MINUTE_US - i * 1e6,
      level: i < WARN_ROWS ? "warn" : "info",
      service: "api",
    }));
    await ingestRows(request, ORG, STREAM, rows);
    await waitForSearchable(request, ORG, STREAM, rows.length);
  });

  test.afterAll(async ({ request }) => {
    const errors = [];
    for (const id of createdAlertIds) {
      const response = await request.delete(`${process.env.ZO_BASE_URL}/api/v2/${ORG}/alerts/${id}?folder=default`, {
        headers: getAuthHeaders(),
      });
      if (!response.ok()) errors.push(`alert ${id}: ${response.status()}`);
    }
    await deleteStreamOrFail(request, ORG, STREAM);
    expect(errors, "cleanup").toEqual([]);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "the alert form opens prefilled with the stream and query, saves, and the saved alert keeps them",
    { tag: ["@logsRegression", "@regression", "@P1", "@createAlertFromLogs"] },
    async ({ page, request }) => {
      await pm.logsPage.openLogsWithSqlQuery(STREAM, SQL, "15m");
      await pm.logsPage.runQueryAndWaitForResults();
      await pm.logsPage.openCreateAlertFromLogs();

      const streamType = page.locator('[data-test="add-alert-stream-type-select-dropdown-trigger"]');
      const streamName = page.locator('[data-test="add-alert-stream-name-select-dropdown-trigger"]');
      await expect(streamType).toHaveAttribute("data-test-selected-value", "logs", { timeout: 30000 });
      await expect(streamName).toHaveAttribute("data-test-selected-value", STREAM);
      await expect(page.locator('[data-test="query-mode-sql"]')).toHaveAttribute("data-state", "on");
      await expect
        .poll(async () => (await page.locator('[data-test="query-editor"]:visible').first().innerText()).replace(/\s+/g, " "))
        .toContain(SQL);

      const saved = page.waitForResponse(
        (r) => /\/api\/v2\/[^/]+\/alerts(\?|$)/.test(r.url()) && r.request().method() === "POST",
        { timeout: 30000 },
      );
      await page.locator('[data-test="add-alert-submit-btn"]').click();
      const response = await saved;
      const body = await response.json();
      expect(response.status(), JSON.stringify(body)).toBe(200);
      createdAlertIds.push(body.id);
      await expect(page).toHaveURL(/\/web\/alerts\?/, { timeout: 30000 });

      const stored = await request.get(`${process.env.ZO_BASE_URL}/api/v2/${ORG}/alerts/${body.id}`, {
        headers: getAuthHeaders(),
      });
      expect(stored.status()).toBe(200);
      const alert = await stored.json();
      expect(alert.stream_type).toBe("logs");
      expect(alert.stream_name).toBe(STREAM);
      expect(alert.query_condition.type).toBe("sql");
      expect(alert.query_condition.sql.replace(/\s+/g, " ").trim()).toBe(SQL);
    },
  );
});
