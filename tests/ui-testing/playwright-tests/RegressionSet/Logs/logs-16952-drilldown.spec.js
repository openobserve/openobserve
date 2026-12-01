const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  TracesRegressionPage,
} = require("../../../pages/tracesPages/tracesRegressionPage.js");
const {
  uniqueTraceStream,
  ingestLogsAndWait,
  deleteTraceStream,
  drillDownLogRows,
  brushComparisonRows,
} = require("../../../pages/tracesPages/tracesFixtures.js");
const { searchStream } = require("../../utils/traces-api.js");
const { deleteStreamOrFail } = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { decodedSqlOf } = require("../../../pages/tracesPages/tracesPage.js");

// Drill down is the Logs page's web/src/plugins/logs/drilldown/LogsDrillDown.vue; a sidebar checkbox shows and keeps a field.
const ROWS = 40;
const FIELDS = ["level", "svc_name", "reason", "msg", "code"];
test.describe("Drill down kept fields and empty states (#16952)", () => {
  test.describe.configure({ mode: "serial" });
  const stream = uniqueTraceStream("16952");
  let tr;
  let pm;

  test.beforeAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    await ingestLogsAndWait(request, stream, drillDownLogRows(ROWS));
    await request.dispose();
  });

  test.afterAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    await deleteTraceStream(request, stream, "logs");
    await request.dispose();
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    tr = new TracesRegressionPage(page);
    pm = new PageManager(page);
  });

  test(
    "ticking a field shows its panel, and unticking removes it",
    {
      tag: ["@bug-16952", "@P2", "@regression", "@logsRegression"],
    },
    async ({ page }) => {
      await tr.openLogs(stream);
      await tr.runLogsSearch();
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();

      const checked = await pm.logsPage.getDrillDownCheckedFields();
      const field = FIELDS.find((f) => !checked.includes(f));
      expect(
        field,
        `Precondition: one seeded field must start unticked (ticked: ${checked})`,
      ).toBeTruthy();

      await tr.untilSearchesSettle(() =>
        pm.logsPage.toggleDrillDownField(field),
      );
      await expect
        .poll(() => pm.logsPage.getDrillDownCheckedFields(), {
          message: `ticking "${field}" must keep it`,
        })
        .toContain(field);
      await expect
        .poll(() => pm.logsPage.getDrillDownCardFields(), {
          message: `ticking "${field}" must show its panel`,
        })
        .toContain(field);

      await pm.logsPage.toggleDrillDownField(field);
      await expect
        .poll(() => pm.logsPage.getDrillDownCheckedFields(), {
          message: `unticking "${field}" must drop it`,
        })
        .not.toContain(field);
    },
  );

  test(
    "Drill down with no results keeps the stream picker and a disabled Compare in its header row",
    {
      tag: ["@bug-16952", "@P2", "@regression", "@logsRegression"],
    },
    async ({ page }) => {
      await tr.openLogs(stream, "level = 'no_such_level'");
      await tr.runLogsSearch();
      await tr.openDrillDown();

      await expect(
        page.locator('[data-test="logs-drill-down-no-events-found-text"]'),
        "with no results Drill down shows the no-events state",
      ).toBeVisible({ timeout: 15000 });
      const row = pm.logsPage.drillDownStreamRow();
      await expect(row, "with no results the stream picker row is shown").toBeVisible();
      await expect(
        row.locator('[data-test="logs-drilldown-stream-select-trigger"]'),
        "the row holds the stream picker",
      ).toBeVisible();
      await expect(
        row.locator('[data-test="logs-drill-down-stream-row-compare"]'),
        "Compare holds its place, disabled, so the row does not jump",
      ).toBeDisabled();
    },
  );

  test(
    "ticked fields survive a Run, a reload and a time change, and ride in the URL",
    {
      tag: ["@bug-16987", "@P2", "@regression", "@logsRegression"],
    },
    async ({ page }) => {
      await tr.openLogs(stream);
      await tr.runLogsSearch();
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();

      const initial = await pm.logsPage.getDrillDownCheckedFields();
      const extra = FIELDS.filter((f) => !initial.includes(f)).slice(0, 2);
      expect(
        extra.length,
        `Precondition: two seeded fields start unticked (ticked: ${initial})`,
      ).toBe(2);
      for (const field of extra)
        await tr.untilSearchesSettle(() =>
          pm.logsPage.toggleDrillDownField(field),
        );
      const picked = [...initial, ...extra].sort();
      const checkedNow = async () =>
        (await pm.logsPage.getDrillDownCheckedFields()).sort();
      await expect.poll(checkedNow).toEqual(picked);
      await expect
        .poll(() =>
          (new URL(page.url()).searchParams.get("drilldown_dims") || "")
            .split(",")
            .filter(Boolean)
            .sort(),
        )
        .toEqual(picked);

      await tr.runLogsSearch();
      await tr.waitForDrillDownDashboard();
      await expect
        .poll(checkedNow, { message: "Run must keep the ticked fields" })
        .toEqual(picked);

      await page.reload();
      await tr.waitForDrillDownDashboard();
      await expect
        .poll(checkedNow, {
          message: "a reload must restore the ticked fields from the URL",
        })
        .toEqual(picked);

      expect(
        new URL(page.url()).searchParams.get("period"),
        "Setup: the page opens on the last 6 hours",
      ).toBe("6h");
      await pm.logsPage.clickDateTimeButton();
      const pickedRange = await pm.logsPage.clickRelative1HourOrFallback();
      await tr.runLogsSearch();
      await expect
        .poll(() => new URL(page.url()).searchParams.get("period"), {
          message: `picking ${pickedRange} must change the time range`,
        })
        .toBe(pickedRange === "Last 1 hour" ? "1h" : "15m");
      await tr.waitForDrillDownDashboard();
      await expect
        .poll(checkedNow, { message: "a time change must keep the ticked fields" })
        .toEqual(picked);
    },
  );
});

const SERVICES = ["api", "web", "db", "auth"];
// The selection side's batch query bounds the brushed window; the baseline side uses `<` ... `OR`.
const SELECTION_WINDOW = /"_timestamp" >= (\d+) AND "_timestamp" <= (\d+)/;
test.describe("Drill down after a brush on its strip (#16987)", () => {
  test.describe.configure({ mode: "serial" });
  const stream = uniqueTraceStream("16987dd");
  let tr;
  let pm;

  test.beforeAll(async ({ request }) => {
    await ingestLogsAndWait(request, stream, brushComparisonRows(SERVICES));
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, getOrgIdentifier() || "default", stream);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    tr = new TracesRegressionPage(page);
    pm = new PageManager(page);
  });

  test(
    "every value keeps its Selection count next to its Baseline count",
    {
      tag: ["@bug-16987", "@P2", "@regression", "@logsRegression"],
    },
    async ({ page }) => {
      await tr.openLogs(stream, "status = 500");
      await tr.runLogsSearch();
      await tr.openDrillDown();
      await tr.waitForDrillDownDashboard();

      const topkOf = (side) => (r) => {
        const sql = decodedSqlOf(r.request())?.sql || "";
        if (!sql.includes('approx_topk("service"')) return false;
        return side === "selection"
          ? SELECTION_WINDOW.test(sql)
          : /"_timestamp" < \d+ OR "_timestamp" > \d+/.test(sql);
      };
      const selectionResponse = page.waitForResponse(topkOf("selection"), {
        timeout: 60000,
      });
      const baselineResponse = page.waitForResponse(topkOf("baseline"), {
        timeout: 60000,
      });
      await pm.logsPage.brushDrillDownStrip(0.3, 0.6);
      await expect
        .poll(() => new URL(page.url()).searchParams.get("drilldown_sel"), {
          message: "the brushed window rides in the URL",
        })
        .toMatch(/^\d+-\d+$/);

      const response = await selectionResponse;
      const sql = decodedSqlOf(response.request()).sql;
      const [, selStart, selEnd] = sql.match(SELECTION_WINDOW).map(Number);
      const expected = await searchStream(
        page.request,
        `SELECT service, count(*) AS c FROM "${stream}" WHERE status = 500 AND _timestamp >= ${selStart} AND _timestamp <= ${selEnd} GROUP BY service`,
        { type: "logs", startUs: selStart, endUs: selEnd + 1 },
      );
      const expectedSelected = Object.fromEntries(
        expected.hits.map((h) => [h.service, h.c]),
      );
      expect(
        Object.keys(expectedSelected).sort(),
        "Precondition: the brushed window holds rows of every service",
      ).toEqual([...SERVICES].sort());

      const alias = sql.match(/approx_topk\("service", \d+\) AS (\w+)/)[1];
      const topk = (hits) =>
        Object.fromEntries(
          (hits[0]?.[alias] ?? []).map((e) => [e.value, Number(e.count)]),
        );
      // Drill down queries the plain _search endpoint, so the body is one JSON document.
      expect(
        topk((await response.json()).hits ?? []),
        "every service keeps its Selection count",
      ).toEqual(expectedSelected);
      const baseline = topk((await (await baselineResponse).json()).hits ?? []);
      expect(
        Object.keys(baseline).sort(),
        "every service keeps its Baseline count",
      ).toEqual([...SERVICES].sort());
    },
  );
});
