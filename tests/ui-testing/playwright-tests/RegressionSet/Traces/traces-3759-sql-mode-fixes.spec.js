const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { deleteStream } = require("../../utils/traces-api.js");
const {
  TracesSqlModeFixesPage,
} = require("../../../pages/tracesPages/tracesSqlModeFixesPage.js");

const TRACES = 20;
const SPANS = TRACES * 3;
const tags = (issue, priority) => [
  `@bug-${issue}`,
  priority,
  "@regression",
  "@tracesRegression",
];

test.describe("Traces SQL Mode fixes from ENT#3759", () => {
  let pm;
  let sqlMode;
  let stream;
  const extraStreams = [];

  test.beforeEach(async ({ page, request }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    stream = TracesSqlModeFixesPage.uniqueStream("sql");
    await TracesSqlModeFixesPage.seedTraces(request, stream, {
      traces: TRACES,
    });
    await navigateToBase(page);
    pm = new PageManager(page);
    sqlMode = new TracesSqlModeFixesPage(page);
    await pm.tracesPage.openSpansTab(stream, "15m");
  });

  test.afterEach(async ({ request }, testInfo) => {
    await deleteStream(request, stream);
    while (extraStreams.length) await deleteStream(request, extraStreams.pop());
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  test(
    "B8 (ENT#3759, #17755): a bracket before SELECT keeps SQL Mode on and the old filter comes back with SQL off",
    { tag: tags("3759", "@P2") },
    async () => {
      const filter = "service_name = 'svc-a'";
      await pm.tracesPage.setQueryEditorValue(filter);
      await pm.tracesPage.clickRunQuery();
      await pm.tracesPage.expectSpansFoundCount(TRACES);
      await pm.tracesPage.toggleSqlModeFromToolbar();
      await pm.tracesPage.expectSqlMode(true);

      await pm.tracesPage.setQueryEditorValue(`( SELECT * FROM "${stream}" )`);
      await pm.tracesPage.expectSqlMode(true);
      await pm.tracesPage.clickRunQuery();
      await pm.tracesPage.expectSpansFoundCount(SPANS);
      await pm.tracesPage.expectSqlMode(true);

      await pm.tracesPage.toggleSqlModeFromToolbar();
      await pm.tracesPage.expectSqlMode(false);
      await pm.tracesPage.expectQueryEditorValue(filter);
    },
  );

  test(
    "B12 (ENT#3759, #17326): turning SQL Mode on after a failed filter asks for a run instead of showing the old error",
    { tag: tags("3759", "@P2") },
    async () => {
      await pm.tracesPage.setQueryEditorValue("nofield = 1");
      await pm.tracesPage.clickRunQuery();
      await expect(
        pm.tracesPage
          .getSearchErrorMessage()
          .or(pm.tracesPage.getSqlErrorState())
          .first(),
      ).toContainText("nofield", { timeout: 30000 });

      await pm.tracesPage.toggleSqlModeFromToolbar();
      await pm.tracesPage.expectSqlMode(true);

      await expect(pm.tracesPage.getSqlAwaitingRun()).toBeVisible({
        timeout: 10000,
      });
      await expect(pm.tracesPage.getSqlErrorState()).toHaveCount(0);
      await expect(pm.tracesPage.getSearchErrorMessage()).toHaveCount(0);
    },
  );

  test(
    "B18 (ENT#3759, #17326): a join of two CTEs draws the charts and the caption names the CTE",
    { tag: tags("3759", "@P2") },
    async () => {
      await pm.tracesPage.runSqlQuery(
        `WITH a AS (SELECT trace_id, service_name FROM "${stream}" WHERE service_name = 'svc-a'), ` +
          `b AS (SELECT trace_id FROM "${stream}" WHERE service_name = 'svc-b') ` +
          "SELECT DISTINCT a.trace_id FROM a JOIN b ON a.trace_id = b.trace_id",
        null,
      );
      await expect(sqlMode.resultRows()).toHaveCount(TRACES, {
        timeout: 30000,
      });

      await sqlMode.waitForRedChartsState();
      await expect(sqlMode.notTracesChartMessage).toHaveCount(0);
      const caption = await pm.tracesPage.openRedRateCaption();
      await expect(caption).toContainText("Charts: spans from CTE a");
      await expect(caption).toContainText("join not applied");
    },
  );

  test(
    "B19 (ENT#3759, #17326): approx_topk and a comma join show their row count with no pager",
    { tag: tags("3759", "@P2") },
    async () => {
      await pm.tracesPage.runSqlQuery(
        `SELECT approx_topk(service_name, 3) AS top FROM "${stream}"`,
        null,
      );
      await sqlMode.expectRowsCount("1 row");
      await expect(sqlMode.pagination).toHaveCount(0);

      await pm.tracesPage.setQueryEditorValue(
        `SELECT a.trace_id FROM "${stream}" a, "${stream}" b LIMIT 10`,
      );
      await pm.tracesPage.clickRunQuery();
      await sqlMode.expectRowsCount("10 rows");
      await expect(sqlMode.pagination).toHaveCount(0);
    },
  );

  test(
    "B21 (ENT#3759, #17365): Add trace_id is offered only where it can work, and it writes trace_id into the SELECT",
    { tag: tags("3759", "@P3") },
    async () => {
      await pm.tracesPage.runSqlQuery(
        `EXPLAIN SELECT service_name FROM "${stream}"`,
        null,
      );
      await expect(sqlMode.resultRows()).toHaveCount(2, { timeout: 30000 });
      await expect(sqlMode.resultHeader("plan_type")).toBeVisible();
      await expect(sqlMode.addTraceIdButton).toHaveCount(0);

      for (const [query, rows] of [
        [
          `SELECT service_name FROM (SELECT service_name FROM "${stream}") LIMIT 7`,
          7,
        ],
        [
          `SELECT a.service_name FROM "${stream}" a JOIN "${stream}" b ON a.trace_id = b.trace_id LIMIT 5`,
          5,
        ],
      ]) {
        await pm.tracesPage.setQueryEditorValue(query);
        await pm.tracesPage.clickRunQuery();
        await expect(sqlMode.resultRows()).toHaveCount(rows, {
          timeout: 30000,
        });
        // The LIMIT note and the Add trace_id hint render from the same parsed result.
        await expect(sqlMode.resultCap).toContainText(`First ${rows} rows`);
        await expect(sqlMode.addTraceIdButton).toHaveCount(0);
      }

      const plain = `SELECT service_name, duration FROM "${stream}" LIMIT 9`;
      await pm.tracesPage.setQueryEditorValue(plain);
      await pm.tracesPage.clickRunQuery();
      await expect(sqlMode.resultRows()).toHaveCount(9, { timeout: 30000 });
      await sqlMode.addTraceIdButton.click();
      await pm.tracesPage.expectQueryEditorValue(
        `SELECT trace_id, service_name, duration FROM "${stream}" LIMIT 9`,
      );
    },
  );

  test(
    "B24 + B84 (ENT#3759, #17365, #17912): while SQL loads, the counts show a placeholder, with the query's columns and no pager",
    { tag: tags("3759", "@P3") },
    async () => {
      const grouped = `SELECT service_name, count(*) AS c FROM "${stream}" GROUP BY service_name`;
      let hold = await sqlMode.holdSearches((sql) => sql.includes(stream));
      await pm.tracesPage.runSqlQuery(grouped, null);
      await expect(sqlMode.rowsCountSkeleton).toBeVisible({ timeout: 15000 });
      await expect(sqlMode.rowsCount).not.toContainText("0 rows");
      await expect(sqlMode.pagination).toHaveCount(0);
      await expect(sqlMode.resultHeader("service_name")).toBeVisible();
      await expect(sqlMode.resultHeader("c")).toBeVisible();
      hold.release();
      await sqlMode.expectRowsCount("3 rows");
      await hold.stop();

      hold = await sqlMode.holdSearches((sql) => sql.includes(stream));
      await pm.tracesPage.setQueryEditorValue(`SELECT * FROM "${stream}"`);
      await pm.tracesPage.clickRunQuery();
      await expect(sqlMode.countSkeleton).toBeVisible({ timeout: 15000 });
      await expect(sqlMode.countBadge).toHaveAttribute("aria-busy", "true");
      await expect(sqlMode.countBadge).toHaveText(
        /^\s*Loading\.\.\.\s*Spans Found\s*$/,
      );
      await expect(sqlMode.rowsCount).toHaveCount(0);
      hold.release();
      await pm.tracesPage.expectSpansFoundCount(SPANS);
      await hold.stop();
    },
  );

  test(
    "B27 (ENT#3759, #18094): a row from another stream opens its trace from that stream, and Back keeps the SQL",
    { tag: tags("3759", "@P2") },
    async ({ page, request }) => {
      const other = TracesSqlModeFixesPage.uniqueStream("cte");
      extraStreams.push(other);
      await TracesSqlModeFixesPage.seedTraces(request, other, { traces: 5 });
      const query = `WITH t AS (SELECT trace_id, service_name FROM "${other}") SELECT trace_id, service_name FROM t LIMIT 5`;
      await pm.tracesPage.runSqlQuery(query, null);
      await expect(sqlMode.resultRows()).toHaveCount(5, { timeout: 30000 });

      await pm.tracesPage.openFirstSqlResultRow();
      await pm.tracesPage.expectTraceDetailsVisible(30000);
      await expect(page).toHaveURL(new RegExp(`[?&]stream=${other}(&|$)`));
      await expect(pm.tracesPage.getToastMessage("not found")).toHaveCount(0);

      await page.locator('[data-test="trace-details-back-btn"]').click();
      await pm.tracesPage.expectSqlMode(true);
      await pm.tracesPage.expectQueryEditorValue(query);
      await expect(sqlMode.resultRows()).toHaveCount(5, { timeout: 30000 });
    },
  );

  test(
    "B29 (ENT#3759, #17859): a SELECT from the Traces view says it replaced the SQL, Undo restores it, and SQL off closes that Undo",
    { tag: tags("3759", "@P2") },
    async () => {
      const stored = `SELECT * FROM "${stream}" WHERE service_name = 'svc-a'`;
      const typed = `SELECT * FROM "${stream}" WHERE service_name = 'svc-b'`;
      const replaced = pm.tracesPage.getToastMessage(
        "Replaced your SQL with the SELECT from the Traces view",
      );
      const carrySelectFromTracesView = async () => {
        await pm.tracesPage.switchToTracesMode();
        await pm.tracesPage.setQueryEditorValue(typed);
        await pm.tracesPage.clickRunQuery();
        await expect(pm.tracesPage.getStatementInTracesCard()).toContainText(
          "The Traces view takes a filter, not a SELECT",
          { timeout: 15000 },
        );
        await pm.tracesPage.openStatementInSpans();
        await expect(replaced).toBeVisible({ timeout: 10000 });
      };

      await pm.tracesPage.runSqlQuery(stored, null);
      await pm.tracesPage.expectSpansFoundCount(TRACES);
      await carrySelectFromTracesView();
      await pm.tracesPage.expectQueryEditorValue(typed);
      await sqlMode.undoButton.click();
      await pm.tracesPage.expectQueryEditorValue(stored);
      await pm.tracesPage.expectSqlMode(true);

      await carrySelectFromTracesView();
      const shownAt = Date.now();
      await pm.tracesPage.toggleSqlModeFromToolbar();
      await expect(sqlMode.undoButton).toHaveCount(0, { timeout: 3000 });
      // An info toast lives 5 s, so closing sooner proves SQL off closed it.
      expect(Date.now() - shownAt).toBeLessThan(4500);
      await pm.tracesPage.expectSqlMode(false);
    },
  );

  test(
    "B85 (ENT#3759, #17859): turning SQL Mode off right after a field-list tick leaves no Undo behind",
    { tag: tags("3759", "@P3") },
    async () => {
      await pm.tracesPage.runSqlQuery(`SELECT * FROM "${stream}"`, null);
      await pm.tracesPage.expectSpansFoundCount(SPANS);
      expect(await pm.tracesPage.expandTraceField("service_name", 20000)).toBe(
        true,
      );
      await pm.tracesPage.toggleSidebarValue("service_name", "svc-c");
      await pm.tracesPage.expectQueryEditorValue(
        `SELECT * FROM "${stream}" WHERE service_name = 'svc-c'`,
      );
      const tickedAt = Date.now();

      await pm.tracesPage.toggleSqlModeFromToolbar();

      await expect(sqlMode.undoButton).toHaveCount(0, { timeout: 1000 });
      // Checked inside the 5 s an old tick Undo toast lived, so a regressed toast would still show.
      expect(Date.now() - tickedAt).toBeLessThan(4500);
      await pm.tracesPage.expectSqlMode(false);
    },
  );

  test(
    "B33 (ENT#3759, #17859): picking a traces stream in the command palette with SQL Mode on runs that stream",
    { tag: tags("3759", "@P3") },
    async ({ request }) => {
      const other = TracesSqlModeFixesPage.uniqueStream("pick");
      extraStreams.push(other);
      const otherSpans = await TracesSqlModeFixesPage.seedTraces(
        request,
        other,
        { traces: 4 },
      );
      // The page applies a picked stream only if its stream list, loaded on open, holds it.
      await pm.tracesPage.openSpansTab(stream, "15m");
      await pm.tracesPage.runSqlQuery(`SELECT * FROM "${stream}"`, null);
      await pm.tracesPage.expectSpansFoundCount(SPANS);
      const sent = sqlMode.trackSearches();

      await sqlMode.pickStreamInCommandPalette(other);

      await pm.tracesPage.expectSpansFoundCount(otherSpans);
      expect(sent.some((sql) => sql.includes(`SELECT * FROM "${other}"`))).toBe(
        true,
      );
      await pm.tracesPage.expectSqlMode(false);
    },
  );

  test(
    "B34 (ENT#3759, #17912): ORDER BY with equal values gets a trace_id, span_id tie-break, so pages do not repeat spans",
    { tag: tags("3759", "@P2") },
    async () => {
      const query = `SELECT * FROM "${stream}" ORDER BY http_status_code`;
      const answered = sqlMode.trackSearchResponses((sql) =>
        sql.includes("ORDER BY http_status_code"),
      );
      await pm.tracesPage.runSqlQuery(query, null);
      await pm.tracesPage.expectSpansFoundCount(SPANS);
      await expect
        .poll(() => answered.filter((a) => a.from === 0).length)
        .toBeGreaterThan(0);

      await pm.tracesPage.getPaginationPage(2).click();
      await expect
        .poll(() => answered.filter((a) => a.from > 0).length, {
          timeout: 20000,
        })
        .toBeGreaterThan(0);

      for (const { sql } of answered) {
        expect(sql).toMatch(
          /ORDER BY http_status_code\s*,\s*trace_id ASC\s*,\s*span_id ASC/,
        );
      }
      const first = answered.find((a) => a.from === 0).spanIds;
      const second = answered.find((a) => a.from > 0).spanIds;
      expect(first.length).toBeGreaterThan(0);
      expect(second.length).toBeGreaterThan(0);
      expect(first.filter((id) => second.includes(id))).toEqual([]);
    },
  );

  test(
    "B35 (ENT#3759, #17912): a histogram() column shows the user's time zone in the same format as other time columns",
    { tag: tags("3759", "@P2") },
    async ({ page }) => {
      await page
        .context()
        .addInitScript(() => localStorage.setItem("timezone", "Asia/Kolkata"));
      await pm.tracesPage.openSpansTab(stream, "15m");
      await pm.tracesPage.runSqlQuery(
        `SELECT histogram(_timestamp, '1 hour') AS t, max(_timestamp) AS last_seen, count(*) AS n FROM "${stream}" GROUP BY t ORDER BY t`,
        null,
      );
      await expect(sqlMode.resultRows().first()).toBeVisible({
        timeout: 30000,
      });

      await expect(sqlMode.resultCell(0, "last_seen")).toHaveText(
        /^\s*\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}\s*$/,
      );
      // Asia/Kolkata is UTC+5:30, so an hour bucket starts at minute 30 there.
      await expect(sqlMode.resultCell(0, "t")).toHaveText(
        /^\s*\d{4}-\d{2}-\d{2} \d{2}:30:00\.000\s*$/,
      );
    },
  );

  test(
    "B39 (ENT#3759, #17912): Cmd+Enter during a run restarts it with the new SQL",
    { tag: tags("3759", "@P3") },
    async () => {
      const aliased = (n) =>
        `SELECT service_name, count(*) AS n${n} FROM "${stream}" GROUP BY service_name`;
      await pm.tracesPage.runSqlQuery(aliased(0), null);
      await expect(sqlMode.resultHeader("n0")).toBeVisible({ timeout: 30000 });
      await sqlMode.delaySearches(1500);
      const sent = sqlMode.trackSearches();

      for (const n of [1, 2, 3]) {
        await pm.tracesPage.setQueryEditorValue(aliased(n));
        await sqlMode.pressRunShortcut();
      }

      await expect(sqlMode.resultHeader("n3")).toBeVisible({ timeout: 30000 });
      for (const n of [1, 2, 3]) {
        expect(sent.some((sql) => sql.includes(`AS n${n} `))).toBe(true);
      }
      await expect(sqlMode.resultHeader("n1")).toHaveCount(0);
      await expect(sqlMode.resultHeader("n2")).toHaveCount(0);
    },
  );

  test(
    "B40 (ENT#3759, #17912): EXPLAIN ... LIMIT 1 shows its 2 plan rows with no First 1 row footer",
    { tag: tags("3759", "@P3") },
    async ({ page }) => {
      await pm.tracesPage.runSqlQuery(
        `EXPLAIN SELECT service_name FROM "${stream}" LIMIT 1`,
        null,
      );
      await expect(sqlMode.resultRows()).toHaveCount(2, { timeout: 30000 });
      await sqlMode.expectRowsCount("2 rows");
      await expect(page.getByText(/First \d+ rows?/)).toHaveCount(0);

      await pm.tracesPage.setQueryEditorValue(
        `SELECT service_name FROM "${stream}" LIMIT 2`,
      );
      await pm.tracesPage.clickRunQuery();
      await expect(sqlMode.resultCap).toContainText("First 2 rows", {
        timeout: 30000,
      });
    },
  );

  test(
    "B42 (ENT#3759, #17912): Did you mean suggests the right field for an aliased column and keeps the alias",
    { tag: tags("3759", "@P2") },
    async () => {
      await pm.tracesPage.runSqlQuery(
        `SELECT a.servce_name FROM "${stream}" a`,
        null,
      );
      await expect(pm.tracesPage.getSqlSuggestionFixCard()).toContainText(
        "Did you mean service_name?",
        { timeout: 30000 },
      );

      await pm.tracesPage.getSqlSuggestionFixCard().click();

      await pm.tracesPage.expectQueryEditorValue(
        `SELECT a.service_name FROM "${stream}" a`,
      );
      await expect(sqlMode.resultRows().first()).toBeVisible({
        timeout: 30000,
      });
      await expect(pm.tracesPage.getSqlErrorState()).toHaveCount(0);
    },
  );

  test(
    "B46 (ENT#3759, #17912): the chart caption of a JOIN says the WHERE on the joined table is not applied",
    { tag: tags("3759", "@P2") },
    async () => {
      await pm.tracesPage.runSqlQuery(
        `SELECT a.trace_id, b.service_name AS down FROM "${stream}" a JOIN "${stream}" b ` +
          "ON a.span_id = b.reference_parent_span_id WHERE b.service_name = 'svc-b' LIMIT 50",
        null,
      );
      await expect(sqlMode.resultRows().first()).toBeVisible({
        timeout: 30000,
      });

      await sqlMode.waitForRedChartsState();
      const caption = await pm.tracesPage.openRedRateCaption();
      await expect(caption).toContainText("WHERE on the joined table");
      await expect(caption).toContainText("join not applied");
    },
  );

  test(
    "B66 (ENT#3759, #18068): the SQL Mode syntax guide shows trace examples with the real stream name",
    { tag: tags("3759", "@P3") },
    async () => {
      await pm.tracesPage.toggleSqlModeFromToolbar();
      await pm.tracesPage.expectSqlMode(true);

      await sqlMode.openSyntaxGuide();

      await expect(sqlMode.syntaxGuideMenu).toContainText(
        `SELECT * FROM "${stream}" WHERE span_status = 'ERROR'`,
      );
      await expect(sqlMode.syntaxGuideMenu).not.toContainText(
        "extract_ip(log)",
      );
      await expect(sqlMode.syntaxGuideMenu).not.toContainText(
        "stream='stderr'",
      );
    },
  );
});
