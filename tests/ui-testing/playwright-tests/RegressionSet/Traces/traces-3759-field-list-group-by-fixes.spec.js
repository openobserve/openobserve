const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  ingestSpansAndWait,
  deleteTraceStream,
} = require("../../../pages/tracesPages/tracesFixtures.js");
const {
  TracesFieldListFixesPage,
  uniqueFieldListStream,
  fieldListSpans,
  SEEDED,
} = require("../../../pages/tracesPages/tracesFieldListFixesPage.js");

const TAGS = ["@P2", "@regression", "@tracesRegression"];
const DATE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/;

test.describe("Traces field list, Scope and Group by fixes (ENT#3759)", () => {
  const stream = uniqueFieldListStream();
  let pm;
  let fl;

  test.beforeAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    await ingestSpansAndWait(request, stream, fieldListSpans());
    await request.dispose();
  });

  test.afterAll(async ({ playwright }) => {
    const request = await playwright.request.newContext();
    await deleteTraceStream(request, stream);
    await request.dispose();
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    fl = new TracesFieldListFixesPage(page);
  });

  test.afterEach(async ({}, testInfo) => {
    testLogger.testEnd(testInfo.title, testInfo.status);
  });

  async function groupBy(field) {
    await fl.openSpans(stream);
    await fl.run();
    await fl.expectSpansFound(
      SEEDED.total,
      "Precondition: the span list loaded",
    );
    await fl.regression.untilSearchesSettle(() =>
      pm.tracesPage.pickGroupBy(field),
    );
    await expect(pm.tracesPage.getGroupsTable()).toBeVisible({
      timeout: 20000,
    });
  }

  async function expectCondition(expected) {
    await expect
      .poll(() => fl.editorCondition(), { timeout: 10000 })
      .toEqual(expected);
  }

  async function includeOrExcludeGroup(value, item) {
    await pm.tracesPage.openGroupsRowMenu(value);
    await pm.tracesPage.getGroupsMenuItem(item).click();
  }

  test(
    "B2 (ENT#3759, #17858): values of a query with a subquery say they cover the whole stream",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      await fl.openSpans(
        stream,
        `SELECT * FROM "${stream}" WHERE trace_id IN (SELECT trace_id FROM "${stream}" GROUP BY trace_id HAVING count(*) > 1)`,
        { sql: true },
      );
      await fl.run();
      await fl.expandField("service_name");
      await expect(fl.valueCount("service_name", "cart")).toHaveText(
        String(SEEDED.byService.cart),
        { timeout: 20000 },
      );
      await expect(fl.valuesCaption()).toHaveAttribute(
        "aria-label",
        "Counts ignore your filters and cover the whole stream in the current range",
      );
    },
  );

  test(
    "B3 (ENT#3759, #17326): field values load for a query with a table alias, and a tick filters it",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      // Every cart span lasts under 15 ms, so its values must drop out under the aliased WHERE.
      for (const sql of [
        `SELECT a.* FROM "${stream}" a WHERE a.duration > 15000`,
        `SELECT "t1".* FROM "${stream}" AS "t1" WHERE "t1".duration > 15000`,
      ]) {
        await fl.openSpans(stream, sql, { sql: true });
        await fl.run();
        await fl.expandField("service_name");
        for (const service of ["frontend", "payment", "mail"]) {
          await expect(fl.valueCount("service_name", service)).toHaveText(
            String(SEEDED.byService[service]),
            { timeout: 20000 },
          );
        }
        await expect(fl.valueRow("service_name", "cart")).toHaveCount(0);
        await expect(fl.valuesLoadError()).toHaveCount(0);
        await fl.toggleValue("service_name", "payment");
        await expect
          .poll(() => fl.editorText(), { timeout: 10000 })
          .toBe(`${sql} AND service_name = 'payment'`);
        await fl.run();
        await fl.expectSpansFound(SEEDED.byService.payment);
      }
    },
  );

  test(
    "B9 (ENT#3759, #17326): a second Exclude in Group by keeps the first one",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      await groupBy("service_name");
      await includeOrExcludeGroup("cart", "exclude-term");
      await expectCondition("service_name!='cart'");
      await includeOrExcludeGroup("mail", "exclude-term");
      await expectCondition(
        expect.stringMatching(
          /^\(?service_name!='cart' and service_name!='mail'\)?$/,
        ),
      );
      await fl.run();
      await expect(pm.tracesPage.getGroupByValue()).toContainText(
        "Grouped by service_name",
      );
      await expect
        .poll(async () => (await fl.groupValues()).sort(), { timeout: 20000 })
        .toEqual(["frontend", "payment"]);
    },
  );

  test(
    "B10 (ENT#3759, #17326): a filter ending in a comment still narrows to Root spans",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      await fl.openSpans(stream, "service_name='frontend' -- note");
      await fl.run();
      await fl.expectSpansFound(SEEDED.byService.frontend);
      const sent = pm.tracesPage.trackSearchSql();
      await fl.regression.untilSearchesSettle(() =>
        pm.tracesPage.pickScope("root"),
      );
      await expect
        .poll(
          () =>
            sent.some((sql) =>
              sql.includes(
                "(service_name='frontend') AND (reference_parent_span_id IS NULL",
              ),
            ),
          { timeout: 15000 },
        )
        .toBe(true);
      await fl.expectSpansFound(SEEDED.rootsByService.frontend);
      await expect(pm.tracesPage.getSearchErrorMessage()).toHaveCount(0);
    },
  );

  test(
    "B11 (ENT#3759, #17326): Reset in Group by clears the count and asks for a run",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      await groupBy("service_name");
      await expect(fl.getCountBadge().first()).toBeVisible();
      const searches = await pm.tracesPage.countSearchStreams(
        () => pm.tracesPage.resetAllFilters(),
        async () => {
          await expect(fl.getCountBadge()).toHaveCount(0, { timeout: 15000 });
          await expect(fl.getNotStartedState()).toBeVisible();
        },
      );
      expect(searches, "Reset must not start a search").toBe(0);
    },
  );

  test(
    "B16 + B83 (ENT#3759, #17326, #17858): a tick on a JOIN, CTE or comma join is refused and unticks",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      const queries = [
        `SELECT a.* FROM "${stream}" a JOIN "${stream}" b ON a.span_id = b.span_id`,
        `WITH x AS (SELECT * FROM "${stream}") SELECT * FROM x`,
        `SELECT a.* FROM "${stream}" a, "${stream}" b WHERE a.span_id = b.span_id`,
      ];
      const refusal = pm.tracesPage.getToastMessage(
        "In SQL mode, put the condition in your WHERE clause",
      );
      await fl.openSpans(stream, queries[0], { sql: true });
      for (const sql of queries) {
        // An identical open toast absorbs the next one, so the last round's must be gone first.
        await expect(refusal).toHaveCount(0, { timeout: 15000 });
        await pm.tracesPage.setQueryEditorValue(sql);
        await fl.run();
        if (!(await fl.valueRow("service_name", "cart").count())) {
          await fl.expandField("service_name");
        }
        await fl.toggleValue("service_name", "cart");
        await expect(refusal.first()).toBeVisible();
        await expect(fl.valueCheckbox("service_name", "cart")).toHaveAttribute(
          "aria-checked",
          "false",
        );
        expect(await fl.editorText()).toBe(sql);
        await fl.run();
        await expect(fl.valueCheckbox("service_name", "cart")).toHaveAttribute(
          "aria-checked",
          "false",
        );
        expect(await fl.editorText()).toBe(sql);
      }
    },
  );

  test(
    "B22 (ENT#3759, #17365): SQL Mode offers no plus button on trace_id and span_id",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      await fl.openSpans(stream);
      await fl.fieldRow("trace_id").hover();
      await expect(fl.addFilterButton("trace_id")).toBeVisible({
        timeout: 15000,
      });
      await fl.openSpans(stream, `SELECT * FROM "${stream}"`, { sql: true });
      for (const field of ["trace_id", "span_id"]) {
        await fl.fieldRow(field).hover();
        // The column toggle proves the row's hover actions rendered.
        await expect(fl.columnToggleButton(field)).toBeVisible({
          timeout: 15000,
        });
        await expect(fl.addFilterButton(field)).toHaveCount(0);
      }
    },
  );

  test(
    "B26 + B82 (ENT#3759, #17365, #18066): Shift+F10 opens a group row menu, and Enter on Exclude stays grouped",
    { tag: ["@bug-3759", ...TAGS] },
    async ({ page }) => {
      await groupBy("service_name");
      const row = pm.tracesPage.getGroupsRowByValue("cart");
      await row.focus();
      await expect(row).toBeFocused();
      await page.keyboard.press("Shift+F10");
      for (const item of ["include-term", "exclude-term", "open-traces"]) {
        await expect(pm.tracesPage.getGroupsMenuItem(item)).toBeVisible();
      }
      await expect(
        pm.tracesPage.getGroupsMenuItem("include-term"),
      ).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(
        pm.tracesPage.getGroupsMenuItem("exclude-term"),
      ).toBeFocused();
      await page.keyboard.press("Enter");
      await expectCondition("service_name!='cart'");
      await expect(pm.tracesPage.getGroupByValue()).toContainText(
        "Grouped by service_name",
      );
      await expect(pm.tracesPage.getGroupsTable()).toBeVisible();
    },
  );

  test(
    "B48 (ENT#3759, #17963): open field counts are marked old after a Scope change and refresh to Root counts",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      await fl.openSpans(stream);
      await fl.run();
      await fl.expandField("service_name");
      await expect(fl.valueCount("service_name", "frontend")).toHaveText(
        String(SEEDED.byService.frontend),
        { timeout: 20000 },
      );
      await fl.regression.untilSearchesSettle(() =>
        pm.tracesPage.pickScope("root"),
      );
      await fl.expectSpansFound(SEEDED.rootsByService.frontend);
      await expect(fl.staleRefreshButton("service_name")).toHaveAttribute(
        "aria-label",
        "Counts are from an earlier run. Refresh counts",
        { timeout: 15000 },
      );
      await fl.staleRefreshButton("service_name").click();
      await expect(fl.valueCount("service_name", "frontend")).toHaveText(
        String(SEEDED.rootsByService.frontend),
        { timeout: 20000 },
      );
      await expect(fl.valueRow("service_name", "cart")).toHaveCount(0);
      await expect(fl.staleRefreshButton("service_name")).toHaveCount(0);
    },
  );

  test(
    "B55 (ENT#3759, #18066): sorting Group by on Error % orders the groups by error rate",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      await groupBy("http_status_code");
      await expect
        .poll(() => fl.groupValues(), { timeout: 20000 })
        .toHaveLength(3);
      const sent = pm.tracesPage.trackSearchSql();
      const header = fl.groupsHeader("error_pct");
      for (let i = 0; i < 3; i++) {
        if ((await header.getAttribute("aria-sort")) === "descending") break;
        await fl.regression.untilSearchesSettle(() =>
          fl.groupsSortTrigger("Error %").click(),
        );
      }
      await expect(header).toHaveAttribute("aria-sort", "descending");
      await expect
        .poll(() => fl.groupValues(), { timeout: 20000 })
        .toEqual(["500", "404", "200"]);
      expect(sent.some((sql) => /ORDER BY error_pct DESC/.test(sql))).toBe(
        true,
      );
    },
  );

  test(
    "B56 (ENT#3759, #18066): a slow Group by can be cancelled and its late answer is not drawn",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      test.skip(
        (await fl.buildType()) === "opensource",
        "The search Cancel button is enterprise-only (SearchBar.vue isEnterprise gate)",
      );
      await fl.openSpans(stream);
      await fl.run();
      await fl.expectSpansFound(SEEDED.total);
      const hold = await fl.holdGroupBySearches();
      await pm.tracesPage.pickGroupBy("service_name");
      await expect.poll(() => hold.held.length, { timeout: 15000 }).toBe(1);
      await expect(fl.getCancelButton()).toBeVisible();
      await fl.getCancelButton().click();
      await expect(fl.getCancelledState()).toBeVisible({ timeout: 10000 });
      await hold.release();
      await expect(pm.tracesPage.getRunQueryButton()).toBeVisible();
      await fl.expectStaysCancelledWithoutGroups(3000);
    },
  );

  test(
    "B57 (ENT#3759, #18066): Group by duration and start_time show formatted values",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      await groupBy("duration");
      await expect(fl.groupRows()).toHaveCount(SEEDED.total, {
        timeout: 20000,
      });
      const first = fl.groupRows().first();
      const value = (await fl.groupRowValue(first).innerText()).trim();
      expect(value).toMatch(/^\d+(\.\d+)?ms$/);
      await expect(fl.groupRowCell(first, "p50")).toHaveText(value);

      await pm.tracesPage.pickGroupBy("start_time");
      await expect(pm.tracesPage.getGroupByValue()).toContainText(
        "Grouped by start_time",
      );
      await expect
        .poll(() => fl.groupValues(), { timeout: 20000 })
        .toHaveLength(SEEDED.total);
      for (const v of await fl.groupValues()) expect(v).toMatch(DATE_TIME);
    },
  );

  test(
    "B79 (ENT#3759, #17857): Include and Exclude on an empty cell write an empty-string condition",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      await fl.openSpans(stream, "customer = ''");
      await fl.run();
      await fl.expectSpansFound(SEEDED.emptyCustomer);
      await fl.addColumn("customer");
      await fl.cellAction("customer", "", "include");
      await expectCondition("customer=''");
      await fl.run();
      await fl.expectSpansFound(SEEDED.emptyCustomer);
      await fl.cellAction("customer", "", "exclude");
      await expectCondition("customer!=''");
    },
  );

  test(
    "B80 (ENT#3759, #17857): ticking the blank value in SQL Mode writes IS NULL OR empty",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      const sql = `SELECT * FROM "${stream}"`;
      await fl.openSpans(stream, sql, { sql: true });
      await fl.run();
      await fl.expandField("customer");
      await fl.toggleValue("customer", "__null__");
      await expect
        .poll(() => fl.editorText(), { timeout: 10000 })
        .toBe(`${sql} WHERE (customer IS NULL OR customer = '')`);
      await fl.run();
      await fl.expectSpansFound(SEEDED.nullOrEmptyCustomer);
    },
  );

  test(
    "B81 (ENT#3759, #17858): ticks after a typed OR filter keep both values",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      await fl.openSpans(
        stream,
        "service_name='cart' OR service_name='payment'",
      );
      await fl.run();
      await fl.expectSpansFound(
        SEEDED.byService.cart + SEEDED.byService.payment,
      );
      await fl.expandField("service_name");
      await expect(fl.valueCheckbox("service_name", "cart")).toHaveAttribute(
        "aria-checked",
        "true",
        { timeout: 20000 },
      );
      await fl.toggleValue("service_name", "cart");
      await expectCondition("service_name='payment'");
      await fl.toggleValue("service_name", "mail");
      await expectCondition("(service_name='payment' or service_name='mail')");
      await fl.run();
      await fl.expectSpansFound(
        SEEDED.byService.payment + SEEDED.byService.mail,
      );
    },
  );

  test(
    "B87 (ENT#3759, #17857): two Includes in Group by join with OR, and Exclude after Include replaces it",
    { tag: ["@bug-3759", ...TAGS] },
    async () => {
      await groupBy("service_name");
      await includeOrExcludeGroup("cart", "include-term");
      await expectCondition("service_name='cart'");
      await expect(pm.tracesPage.getGroupsTable()).toBeVisible();
      await includeOrExcludeGroup("payment", "include-term");
      await expectCondition("(service_name='cart' or service_name='payment')");
      await expect(pm.tracesPage.getGroupByValue()).toContainText(
        "Grouped by service_name",
      );

      await groupBy("service_name");
      await includeOrExcludeGroup("cart", "include-term");
      await expectCondition("service_name='cart'");
      await includeOrExcludeGroup("cart", "exclude-term");
      await expectCondition("service_name!='cart'");
    },
  );
});
