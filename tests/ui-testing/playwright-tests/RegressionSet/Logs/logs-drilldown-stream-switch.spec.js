const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { selectLogsViewMode } = require("../../../pages/commonActions.js");
const { selectOSelectOption } = require("../../../pages/alertsPages/oselectHelpers.js");
const {
  ingestRows,
  waitForSearchable,
  deleteStreamOrFail,
} = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");

const ORG = getOrgIdentifier() || "default";
const PICKER = '[data-test="logs-drilldown-stream-select"]';

const expectInsightsSettled = async (sent, stream) => {
  await expect
    .poll(() => sent.filter((r) => r.searchType === "insights" && r.sql.includes(`"${stream}"`)).length, {
      timeout: 60000,
      message: `Drill down sends its insight searches for ${stream}`,
    })
    .toBeGreaterThan(0);
  await expect
    .poll(() => sent.filter((r) => !r.done).length, { timeout: 60000, message: "every search finishes" })
    .toBe(0);
};

test.describe("Drill down stream switch", () => {
  test.describe.configure({ mode: "serial" });
  const RUN = uniqueSuffix();
  const FIRST = `lpf2u_dda_${RUN}`;
  const SECOND = `lpf2u_ddb_${RUN}`;
  let pm;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    const rows = (n, service) => Array.from({ length: n }, (_, i) => ({ _timestamp: nowUs - 60e6 - i * 1e6, service, level: "info" }));
    await ingestRows(request, ORG, FIRST, rows(10, "alpha"));
    await ingestRows(request, ORG, SECOND, rows(6, "beta"));
    await waitForSearchable(request, ORG, FIRST, 10);
    await waitForSearchable(request, ORG, SECOND, 6);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, FIRST);
    await deleteStreamOrFail(request, ORG, SECOND);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    "with auto-run off, Run after picking another Drill down stream queries the new stream, and nothing reads the old one",
    { tag: ["@logsRegression", "@regression", "@P2", "@drilldown"] },
    async ({ page }) => {
      await pm.logsPage.openLogsWithParams(FIRST, { period: "15m", sql_mode: "false", quick_mode: "false" });
      await pm.logsPage.runQueryAndWaitForResults();
      const opening = pm.logsPage.trackSearchRequests();
      await selectLogsViewMode(page, "drilldown");
      await expectInsightsSettled(opening, FIRST);

      const sent = pm.logsPage.trackSearchRequests();
      await selectOSelectOption(page, PICKER, SECOND, { search: true });
      // A stream pick only auto-runs when auto_query_enabled and live mode are both on, so Run is the user's step.
      await pm.logsPage.runQueryAndWaitForResults();

      await expect(page).toHaveURL(new RegExp(`[?&]stream=${SECOND}(&|$)`), { timeout: 30000 });
      await expectInsightsSettled(sent, SECOND);
      expect(
        sent.filter((r) => r.sql.includes(`"${FIRST}"`)).map((r) => r.sql),
        "no search after the switch reads the old stream",
      ).toEqual([]);
    },
  );
});
