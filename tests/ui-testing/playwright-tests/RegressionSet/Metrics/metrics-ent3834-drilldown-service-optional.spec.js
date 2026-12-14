const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  createCorrelationOrg,
  deleteOrg,
  getIdentity,
  saveIdentity,
  ingestMetrics,
} = require("../../utils/correlation-api-helpers.js");
const { getAuthHeaders } = require("../../utils/cloud-auth.js");

const METRIC = "e2e_3834_http_requests_total";
const SERVICES = ["recommendation", "accounting"];

// o2-enterprise#3834: under service_optional the drilldown sent no service, so the API named another service at that location.
test.describe("Metrics drilldown names the filtered service under service_optional (ENT#3834)", () => {
  let org;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    // Identity config is org-wide, so the spec works in an org of its own.
    org = await createCorrelationOrg(page, "e3834");
    const identity = await getIdentity(page, org);
    const saved = await saveIdentity(page, org, {
      ...identity,
      service_optional: true,
    });
    expect(
      saved.status,
      `service_optional must save: ${JSON.stringify(saved.body)}`,
    ).toBe(200);
    const now = Date.now();
    const rows = [];
    for (let i = 0; i <= 40; i++) {
      for (const service of SERVICES) {
        rows.push({
          __name__: METRIC,
          service_name: service,
          k8s_namespace_name: "default",
          _timestamp: now - (40 - i) * 15_000,
          value: i,
        });
      }
    }
    await ingestMetrics(page, org, rows);
    const query = `${process.env.ZO_BASE_URL}/api/${org}/prometheus/api/v1/query?query=${METRIC}`;
    await expect
      .poll(
        async () => {
          const res = await page.request.get(query, {
            headers: getAuthHeaders(),
          });
          return ((await res.json().catch(() => ({})))?.data?.result ?? [])
            .length;
        },
        {
          timeout: 60000,
          message: `${METRIC} never became queryable in ${org}`,
        },
      )
      .toBe(SERVICES.length);
  });

  test.afterEach(async ({ page }) => {
    await deleteOrg(page, org);
  });

  test(
    "the _correlate request carries the filtered service as a source dimension",
    {
      tag: [
        "@bug-ent3834",
        "@P1",
        "@regression",
        "@metricsRegression",
        "@enterprise",
      ],
    },
    async ({ page }) => {
      const explorer = new PageManager(page).metricsExplorerPage;
      await explorer.gotoExplorerInOrg(org, { search: METRIC });
      await expect(explorer.cardRoot(METRIC)).toBeVisible({ timeout: 60000 });
      await explorer.openMetricDetails(METRIC);
      await explorer.expectDetailOpen(METRIC);

      await explorer.selectDetailTab("breakdown");
      await explorer.selectBreakdownLabel("service_name");
      await expect(
        explorer.breakdownValue("service_name", "accounting"),
      ).toBeVisible({ timeout: 30000 });
      await explorer.addBreakdownFilter("service_name", "recommendation");
      await expect(explorer.labelChip("service_name")).toContainText(
        "recommendation",
        { timeout: 15000 },
      );
      await explorer.backToBreakdownGrid();
      await explorer.selectBreakdownLabel("k8s_namespace_name");
      await explorer.addBreakdownFilter("k8s_namespace_name", "default");
      await expect(explorer.labelChip("k8s_namespace_name")).toContainText(
        "default",
        { timeout: 15000 },
      );

      const body = await explorer.openDrilldownAndCaptureCorrelate();
      expect(body.source_stream).toBe(METRIC);
      expect(body.resolve_from_source).toBe(true);
      expect(body.source_dimensions?.service).toBe("recommendation");
      expect(
        body.start_time,
        "the request carries the view's window",
      ).toBeLessThan(body.end_time);
    },
  );
});
