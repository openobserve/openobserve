const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  FilterBuilderDriver,
} = require("../../../pages/generalPages/filterBuilderPage.js");
const { ingestRows } = require("../../utils/auto-run-helpers.js");
const { deleteStream, waitForSearch } = require("../../utils/traces-api.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_17216_${Math.random().toString(36).slice(2, 8)}`;
const FIELD = "capped_code";
const HOUR_US = 3600 * 1e6;
const NOW_US = Date.now() * 1000;
// Rows 3 h old sit inside CI's 5 h ingest window but outside the last 24 h of a range ending 22 h from now.
const ROW_US = NOW_US - 3 * HOUR_US;
// Newer rows without the field fill the first result page, so the list cannot reuse values from loaded hits.
const FILLER_ROWS = 60;
const RANGE = {
  from: String(NOW_US - 30 * HOUR_US),
  to: String(NOW_US + 22 * HOUR_US),
};

test.describe("Field value list says when only the latest 24 h were searched (#17216)", () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    const rows = Array.from({ length: 3 }, (_, i) => ({
      _timestamp: ROW_US - i * 1e6,
      [FIELD]: `v${i}`,
    }));
    const filler = Array.from({ length: FILLER_ROWS }, (_, i) => ({
      _timestamp: NOW_US - (i + 1) * 1e6,
      msg: "filler",
    }));
    await ingestRows(request, ORG, STREAM, [...rows, ...filler]);
    await waitForSearch(request, `SELECT * FROM "${STREAM}"`, {
      expected: 3 + FILLER_ROWS,
      type: "logs",
      startUs: ROW_US - HOUR_US,
      endUs: NOW_US + HOUR_US,
      message: "Precondition: every seeded row must be searchable",
    });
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
    "an empty value list on a range over 24 h shows the capped-window hint",
    { tag: ["@bug-17216", "@P3", "@regression", "@logsRegression"] },
    async ({ page }) => {
      await pm.logsPage.setQueryInputModeBeforeLoad("builder");
      await pm.logsPage.openLogsWithParams(STREAM, {
        ...RANGE,
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.waitForStreamFieldsLoaded(FIELD);

      const builder = new FilterBuilderDriver(
        page,
        "logs-search-bar-filter-builder-bar",
      );
      await builder.openForNew();
      await builder.pickField(FIELD);
      await builder.pickOperator("=");
      await expect(builder.suggestions).toContainText(
        "No values in the last 24 h of the selected range",
      );
    },
  );
});
