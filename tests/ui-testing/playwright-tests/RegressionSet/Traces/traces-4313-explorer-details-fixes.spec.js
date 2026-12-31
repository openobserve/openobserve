const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  TracesExplorerFixesPage,
  span,
  seedSpans,
  createTracesView,
  removeView,
  fetchView,
  findViewIdByName,
} = require("../../../pages/tracesPages/tracesExplorerFixesPage.js");
const {
  hexId,
  uniqueTraceStream,
  deleteTraceStream,
} = require("../../../pages/tracesPages/tracesFixtures.js");
const { orgId, streamFieldNames } = require("../../utils/traces-api.js");
const {
  ensureOrg,
  otherMemberOrg,
} = require("../../utils/regression-seed-api.js");
const {
  isCloudEnvironment,
} = require("../../../pages/cloudPages/cloud-env.js");

const TAGS_4313 = ["@bug-4313", "@P2", "@regression", "@tracesRegression"];
const TAGS_3759 = ["@bug-3759", "@P2", "@regression", "@tracesRegression"];
const TAGS_3126 = ["@bug-3126", "@P2", "@regression", "@tracesRegression"];
const OTHER_ORG_NAME = "e2e_live_mode_org_switch";

test.describe("Traces explorer, saved views and trace details fixes (ENT#4313, ENT#3759, ENT#3126)", () => {
  let pm;
  let fx;
  let stream;
  const viewIds = [];
  const uiViewNames = [];

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    fx = new TracesExplorerFixesPage(page);
    stream = uniqueTraceStream("x4313");
  });

  test.afterEach(async ({ page }, testInfo) => {
    // Every cleanup step runs even if an earlier one throws; the first error is rethrown after all of them.
    const errors = [];
    const attempt = async (fn) => {
      try {
        await fn();
      } catch (e) {
        errors.push(e);
      }
    };
    // A view saved through the UI is found by name, so one whose test failed mid-way is still removed.
    for (const name of uiViewNames.splice(0)) {
      await attempt(async () => {
        const id = await findViewIdByName(page.request, name);
        if (id && !viewIds.includes(id)) viewIds.push(id);
      });
    }
    for (const id of viewIds.splice(0)) {
      if (id) await attempt(() => removeView(page.request, id));
    }
    await attempt(() => deleteTraceStream(page.request, stream));
    testLogger.testEnd(testInfo.title, testInfo.status);
    if (errors.length) throw errors[0];
  });

  test(
    "B15 (ENT#4313, #18521): ticking a value of a field named like a SQL word writes a quoted identifier and finds its spans",
    { tag: TAGS_4313 },
    async ({ page }) => {
      const spans = [];
      for (let i = 0; i < 5; i++) {
        spans.push(
          span({
            service: "svc-b15",
            name: `op-${i}`,
            attrs: { order: i < 2 ? "o0" : "o1", group: i < 3 ? "g0" : "g1" },
          }),
        );
      }
      await seedSpans(page.request, stream, spans);
      await fx.open(stream);
      await pm.tracesPage.toggleSqlModeFromToolbar();
      await pm.tracesPage.expectSqlMode(true);
      for (const [field, value, count] of [
        ["order", "o0", 2],
        ["group", "g1", 2],
      ]) {
        await pm.tracesPage.setQueryEditorValue(`SELECT * FROM "${stream}"`);
        await pm.tracesPage.clickRunQuery();
        await fx.expectCount("5 Spans Found");
        expect(
          await pm.tracesPage.expandTraceField(field, 20000),
          `the ${field} field must be listed`,
        ).toBe(true);
        expect(
          await pm.tracesPage.selectFieldValue(field, value),
          `${field} must list ${value}`,
        ).toBe(true);
        await pm.tracesPage.expectQueryEditorValue(
          `SELECT * FROM "${stream}" WHERE "${field}" = '${value}'`,
        );
        await pm.tracesPage.clickRunQuery();
        await fx.expectCount(`${count} Spans Found`);
        await expect(
          fx.getRedSqlPanels(),
          "the RED charts must read the quoted filter",
        ).toBeVisible();
        await expect(fx.getRedFrame()).toHaveCount(0);
        await expect(pm.tracesPage.getSqlErrorState()).toHaveCount(0);
        await pm.tracesPage.expandTraceField(field, 5000);
      }
    },
  );

  test(
    "B18 (ENT#4313, #18521): a filter ending in a semicolon runs like the same filter without it",
    { tag: TAGS_4313 },
    async ({ page }) => {
      await seedSpans(page.request, stream, [
        ...[0, 1, 2].map((i) => span({ service: "svc-b18-a", name: `a-${i}` })),
        ...[0, 1].map((i) => span({ service: "svc-b18-b", name: `b-${i}` })),
      ]);
      const sent = fx.recordSearches();
      const listFilters = fx.recordTraceListFilters(stream);
      await fx.open(stream);
      await fx.expectCount("5 Spans Found");
      await pm.tracesPage.setQueryEditorValue("service_name='svc-b18-a';");
      await pm.tracesPage.clickRunQuery();
      await fx.expectCount("3 Spans Found");
      await expect(fx.getSearchError()).toHaveCount(0);
      await expect(fx.getQueryErrorState()).toHaveCount(0);
      const filtered = sent.filter((r) => r.sql.includes("svc-b18-a"));
      expect(
        filtered.length,
        "the filtered search must be sent",
      ).toBeGreaterThan(0);
      expect(
        filtered.filter((r) => r.sql.includes(";")),
        "no search may carry the semicolon",
      ).toEqual([]);

      await pm.tracesPage.switchToTracesMode();
      await pm.tracesPage.setQueryEditorValue("service_name='svc-b18-a';");
      await pm.tracesPage.clickRunQuery();
      await fx.expectCount("3 traces with a matching span");
      await expect(fx.getSearchError()).toHaveCount(0);
      await expect(fx.getQueryErrorState()).toHaveCount(0);
      expect(
        listFilters.filter((f) => f.includes("svc-b18-a")),
        "the trace list must be fetched with the filter",
      ).not.toEqual([]);
      expect(
        listFilters.filter((f) => f.includes(";")),
        "the trace list must not send the semicolon",
      ).toEqual([]);
    },
  );

  test(
    "B29 (ENT#4313, #18521): the Errors chart adds an OR filter once, in brackets",
    { tag: TAGS_4313 },
    async ({ page }) => {
      await seedSpans(page.request, stream, [
        span({ service: "svc-b29-a", name: "a", error: true }),
        span({ service: "svc-b29-b", name: "b", error: true }),
        span({ service: "svc-b29-c", name: "c", error: true }),
      ]);
      await fx.open(stream);
      await fx.expectCount("3 Spans Found");
      const sent = fx.recordSearches();
      await pm.tracesPage.setQueryEditorValue(
        "service_name='svc-b29-a' OR service_name='svc-b29-b'",
      );
      await pm.tracesPage.clickRunQuery();
      await fx.expectCount("2 Spans Found");
      const errorsSql = () =>
        sent
          .filter(
            (r) =>
              r.sql.includes(`FROM "${stream}" WHERE span_status = 'ERROR'`) &&
              r.sql.includes("svc-b29-a"),
          )
          .map((r) => r.sql);
      // The unfiltered chart search of the first load can land late, so only the filtered run's searches count.
      await expect
        .poll(() => errorsSql().length, {
          timeout: 30000,
          message: "the Errors chart must search with the filter",
        })
        .toBeGreaterThan(0);
      for (const sql of errorsSql()) {
        expect(sql).toContain(
          "span_status = 'ERROR' AND (service_name='svc-b29-a' OR service_name='svc-b29-b')",
        );
        expect(
          sql.split("svc-b29-b").length - 1,
          "the filter must appear once",
        ).toBe(1);
      }
    },
  );

  test(
    "B23 (ENT#4313, #18521): a failed query shows the server's reason in the Traces view and in Group by",
    { tag: TAGS_4313 },
    async ({ page }) => {
      await seedSpans(
        page.request,
        stream,
        [0, 1].map((i) =>
          span({ service: "svc-b23", name: `consume order ${i}` }),
        ),
      );
      await fx.open(stream, { tab: "traces" });
      await pm.tracesPage.switchToTracesMode();
      await fx.expectCount("2 traces with a matching span");
      await pm.tracesPage.setQueryEditorValue(
        "CAST(operation_name AS BIGINT) > 1",
      );
      await pm.tracesPage.clickRunQuery();
      await expect(fx.getNoEventsQueryError()).toContainText("Failed to cast", {
        timeout: 30000,
      });

      await pm.tracesPage.switchToSpansMode();
      await pm.tracesPage.setQueryEditorValue("");
      await pm.tracesPage.clickRunQuery();
      await fx.expectCount("2 Spans Found");
      await pm.tracesPage.pickGroupBy("service_name");
      await expect(pm.tracesPage.getGroupsValues().first()).toHaveText(
        "svc-b23",
        { timeout: 30000 },
      );
      await pm.tracesPage.setQueryEditorValue(
        "CAST(operation_name AS BIGINT) > 1",
      );
      await pm.tracesPage.clickRunQuery();
      await expect(fx.getGroupsError()).toBeVisible({ timeout: 30000 });
      await expect(fx.getGroupsError()).toContainText("consume order");
    },
  );

  test(
    "B45 (ENT#4313, #18521): the saved view delete confirm starts on Cancel, names the action Delete and Enter keeps the view",
    { tag: TAGS_4313 },
    async ({ page }) => {
      await seedSpans(page.request, stream, [
        span({ service: "svc-b45", name: "op" }),
      ]);
      const name = `e2e_b45_${hexId(4)}`;
      const viewId = await createTracesView(page.request, name, stream);
      viewIds.push(viewId);
      await fx.open(stream);
      await fx.openSavedViewsList();
      await fx.getSavedViewButton("delete", viewId).click();
      await expect(fx.getDialogSecondary()).toBeFocused({ timeout: 10000 });
      await expect(fx.getDialogSecondary()).toHaveText("Cancel");
      await expect(fx.getDialogPrimary()).toHaveText("Delete");
      await page.keyboard.press("Enter");
      await expect(fx.getOpenDialog()).toHaveCount(0, { timeout: 10000 });
      expect(
        await fetchView(page.request, viewId),
        "Enter must not delete the view",
      ).not.toBeNull();
    },
  );

  test(
    "B64 (ENT#4313, #18521): an in-app link with only stream and time clears the old filter and searches the whole stream",
    { tag: TAGS_4313 },
    async ({ page }) => {
      await seedSpans(page.request, stream, [
        ...[0, 1, 2].map((i) => span({ service: "svc-b64-a", name: `a-${i}` })),
        ...[0, 1].map((i) => span({ service: "svc-b64-b", name: `b-${i}` })),
      ]);
      await fx.open(stream);
      await fx.expectCount("5 Spans Found");
      await pm.tracesPage.setQueryEditorValue("service_name='svc-b64-b'");
      await pm.tracesPage.clickRunQuery();
      await fx.expectCount("2 Spans Found");
      await fx.routerPush(`/?org_identifier=${orgId()}`);
      await expect(page).not.toHaveURL(/\/traces/);
      const sent = fx.recordSearches();
      const nowUs = Date.now() * 1000;
      await fx.routerPush(
        `/traces?org_identifier=${orgId()}&stream=${stream}&from=${nowUs - 15 * 60e6}&to=${nowUs + 60e6}`,
      );
      await fx.expectCount("5 Spans Found");
      await pm.tracesPage.expectQueryEditorValue("");
      const listSearches = sent.filter((r) =>
        r.sql.startsWith(`SELECT * FROM "${stream}"`),
      );
      expect(
        listSearches.length,
        "the link must run its own search",
      ).toBeGreaterThan(0);
      expect(
        listSearches.filter((r) => r.sql.includes("svc-b64-b")),
        "the old filter must not be searched",
      ).toEqual([]);
    },
  );

  test(
    "B65 (ENT#4313, #18521): at 900 px wide the query editor keeps its height and takes typing",
    { tag: TAGS_4313 },
    async ({ page }) => {
      const filter = "service_name = 'svc-b65'";
      await seedSpans(page.request, stream, [
        span({ service: "svc-b65", name: "op" }),
      ]);
      await page.setViewportSize({ width: 900, height: 800 });
      await fx.open(stream, { query: filter });
      await fx.expectCount("1 Spans Found");
      for (const step of ["first load", "reload"]) {
        if (step === "reload") {
          await page.reload();
          await expect(fx.getQueryEditorBox()).toBeVisible({ timeout: 30000 });
        }
        await expect
          .poll(
            async () =>
              (await fx.getQueryEditorBox().boundingBox())?.height ?? 0,
            {
              timeout: 15000,
              message: `the editor must stay at least 36 px tall after ${step}`,
            },
          )
          .toBeGreaterThanOrEqual(36);
        await expect(fx.getVisibleEditorLines().first()).toHaveText(filter);
      }
      await fx.typeIntoEditorEnd(" AND 1=1");
      await pm.tracesPage.expectQueryEditorValue(`${filter} AND 1=1`);
    },
  );
  test(
    "OSS15972 (#15972, #16106): editing a run filter in the Traces view marks Run query as not applied",
    { tag: ["@bug-15972", "@P2", "@regression", "@tracesRegression"] },
    async ({ page }) => {
      await seedSpans(page.request, stream, [
        span({ service: "svc-15972", name: "ok" }),
        span({ service: "svc-15972", name: "bad", error: true }),
      ]);
      await fx.open(stream, { tab: "traces" });
      await pm.tracesPage.switchToTracesMode();
      await pm.tracesPage.setQueryEditorValue("service_name='svc-15972'");
      await pm.tracesPage.clickRunQuery();
      await fx.expectCount("2 traces with a matching span");
      await expect(fx.getRunButton()).not.toHaveAttribute(
        "data-run-pending",
        "true",
      );
      await pm.tracesPage.setQueryEditorValue(
        "service_name='svc-15972' and span_status='ERROR'",
      );
      await expect(fx.getRunButton()).toHaveAttribute(
        "aria-label",
        "Run query, changes not applied yet",
        { timeout: 10000 },
      );
      await expect(fx.getRunButton()).toHaveAttribute(
        "data-run-pending",
        "true",
      );
      await expect(
        fx.getCountBadge(),
        "the old rows stay until Run",
      ).toContainText("2 traces with a matching span");
    },
  );

  test(
    "B17 (ENT#3759, #17326): browser Back and Forward bring back the earlier search, not only its address",
    { tag: TAGS_3759 },
    async ({ page }) => {
      await seedSpans(page.request, stream, [
        ...[0, 1, 2].map((i) => span({ service: "svc-b17-a", name: `a-${i}` })),
        ...[0, 1].map((i) => span({ service: "svc-b17-b", name: `b-${i}` })),
      ]);
      await fx.open(stream);
      await fx.expectCount("5 Spans Found");
      await pm.tracesPage.setQueryEditorValue("service_name='svc-b17-a'");
      await pm.tracesPage.clickRunQuery();
      await fx.expectCount("3 Spans Found");
      await pm.tracesPage.setQueryEditorValue("service_name='svc-b17-b'");
      await pm.tracesPage.clickRunQuery();
      await fx.expectCount("2 Spans Found");

      const sent = fx.recordSearches();
      await page.goBack();
      await pm.tracesPage.expectQueryEditorValue("service_name='svc-b17-a'");
      await fx.expectCount("3 Spans Found");
      expect(
        sent.some((r) => r.sql.includes("svc-b17-a")),
        "Back must search the earlier filter",
      ).toBe(true);

      await page.goForward();
      await pm.tracesPage.expectQueryEditorValue("service_name='svc-b17-b'");
      await fx.expectCount("2 Spans Found");
    },
  );

  test(
    "B58 (ENT#3759, #18094): a plain filter view saves as version 1 and a Scope Root view as version 2",
    { tag: TAGS_3759 },
    async ({ page }) => {
      const traceId = hexId(16);
      const rootSpanId = hexId(8);
      await seedSpans(page.request, stream, [
        span({
          service: "svc-b58",
          name: "root op",
          traceId,
          spanId: rootSpanId,
          durationMs: 30,
        }),
        span({
          service: "svc-b58",
          name: "child op",
          traceId,
          parentSpanId: rootSpanId,
          durationMs: 10,
        }),
      ]);
      await fx.open(stream);
      await pm.tracesPage.setQueryEditorValue("service_name='svc-b58'");
      await pm.tracesPage.clickRunQuery();
      await fx.expectCount("2 Spans Found");

      const plainName = `e2e_b58_plain_${hexId(4)}`;
      uiViewNames.push(plainName);
      await fx.createSavedViewFromMoreMenu(plainName);
      const plainId = await findViewIdByName(page.request, plainName);
      viewIds.push(plainId);
      expect(plainId, "the plain view must be saved").not.toBeNull();
      const plain = (await fetchView(page.request, plainId)).data;
      expect(
        plain.version,
        "a plain filter view must stay readable by v1.2.0",
      ).toBe(1);
      expect(Object.keys(plain)).not.toEqual(
        expect.arrayContaining(["sqlMode"]),
      );
      expect(Object.keys(plain)).not.toEqual(expect.arrayContaining(["scope"]));
      expect(Object.keys(plain)).not.toEqual(
        expect.arrayContaining(["groupBy"]),
      );
      expect(plain.editorValue).toBe("service_name='svc-b58'");

      await pm.tracesPage.pickScope("root");
      await expect(pm.tracesPage.getScopeValue()).toHaveAttribute(
        "data-test",
        "traces-scope-option-root",
      );
      const rootName = `e2e_b58_root_${hexId(4)}`;
      uiViewNames.push(rootName);
      await fx.createSavedViewFromMoreMenu(rootName);
      const rootId = await findViewIdByName(page.request, rootName);
      viewIds.push(rootId);
      expect(rootId, "the Scope Root view must be saved").not.toBeNull();
      const root = (await fetchView(page.request, rootId)).data;
      expect(root.version).toBe(2);
      expect(root.scope).toBe("root");
    },
  );

  test(
    "B13 (ENT#3702, #17307): the star of a favorite saved view reads Unfavorite <name>",
    { tag: ["@bug-3702", "@P3", "@regression", "@tracesRegression"] },
    async ({ page }) => {
      await seedSpans(page.request, stream, [
        span({ service: "svc-b13", name: "op" }),
      ]);
      const name = `e2e_b13_${hexId(4)}`;
      const viewId = await createTracesView(page.request, name, stream);
      viewIds.push(viewId);
      await fx.open(stream);
      await fx.openSavedViewsList();
      const star = fx.getSavedViewButton("favorite", viewId);
      await expect(star).toHaveAttribute("aria-label", `Favorite ${name}`);
      await star.click();
      await expect(fx.getSavedViewButton("favorite", viewId)).toHaveAttribute(
        "aria-label",
        `Unfavorite ${name}`,
        {
          timeout: 10000,
        },
      );
    },
  );

  test(
    "B75 (ENT#3759, #18094): a Traces view recent search opened from Spans comes back as the Traces view",
    { tag: TAGS_3759 },
    async ({ page }) => {
      const traceId = hexId(16);
      const rootId = hexId(8);
      await seedSpans(page.request, stream, [
        span({
          service: "svc-b75",
          name: "GET /b75",
          traceId,
          spanId: rootId,
          durationMs: 50,
          error: true,
        }),
        span({
          service: "svc-b75-db",
          name: "SELECT b75",
          traceId,
          parentSpanId: rootId,
          durationMs: 20,
        }),
        span({ service: "svc-b75-other", name: "other" }),
      ]);
      const filter = `service_name='svc-b75' and span_status='ERROR'`;
      await fx.open(stream, { tab: "traces" });
      await pm.tracesPage.switchToTracesMode();
      await pm.tracesPage.setQueryEditorValue(filter);
      await pm.tracesPage.clickRunQuery();
      await fx.expectCount("1 trace with a matching span");
      await pm.tracesPage.switchToSpansMode();
      await fx.openRecentSearches();
      await fx.getRecentSearchRow(filter).click();
      await expect(page).toHaveURL(/[?&]tab=traces(&|$)/, { timeout: 15000 });
      await pm.tracesPage.expectTracesModeActive();
      await fx.expectCount("1 trace with a matching span");
      await pm.tracesPage.expectQueryEditorValue(filter);
      await expect(
        fx.getResultHeaderCells().filter({ hasText: "Service Latency" }),
      ).toHaveCount(1);
      await expect(pm.tracesPage.getTraceResultRows()).toHaveCount(1);
      await expect(
        pm.tracesPage.getTraceResultRows().first(),
      ).not.toContainText("UNSET");
      expect(page.url()).not.toMatch(/[?&]columns=/);
    },
  );

  test(
    "B28 (ENT#3759, #18094): opening an operation from Services Catalog drops Scope Root and lists its spans",
    { tag: TAGS_3759 },
    async ({ page }) => {
      const spans = [];
      for (let i = 0; i < 3; i++) {
        const traceId = hexId(16);
        const rootId = hexId(8);
        spans.push(
          span({
            service: "svc-b28-front",
            name: "GET /checkout",
            traceId,
            spanId: rootId,
            durationMs: 40,
          }),
        );
        spans.push(
          span({
            service: "svc-b28-pay",
            name: "POST /charge",
            traceId,
            parentSpanId: rootId,
            durationMs: 20,
          }),
        );
      }
      await seedSpans(page.request, stream, spans);
      await fx.open(stream);
      await fx.expectCount("6 Spans Found");
      await pm.tracesPage.pickScope("root");
      await fx.expectCount("3 Spans Found");
      await fx.openServicesCatalogTab();
      await fx.getCatalogServiceLink("svc-b28-pay").click();
      await fx.getSidePanelOperation("POST /charge").click();
      await expect(pm.tracesPage.getScopeValue()).toHaveAttribute(
        "data-test",
        "traces-scope-option-all",
        { timeout: 15000 },
      );
      await fx.expectCount("3 Spans Found");
      await expect(pm.tracesPage.getTraceResultRows()).toHaveCount(3);
    },
  );

  test(
    "B5 (ENT#3126, #16282): switching org and back with Auto Run off sends no search",
    { tag: TAGS_3126 },
    async ({ page }) => {
      const otherOrg = isCloudEnvironment()
        ? await otherMemberOrg()
        : await ensureOrg(OTHER_ORG_NAME);
      const org = orgId();
      await seedSpans(page.request, stream, [
        span({ service: "svc-b5", name: "op" }),
      ]);
      await pm.tracesPage.pinAutoQueryEnabled(true);
      await pm.tracesPage.storeAutoRunOffWithLastStream(stream);
      await page.reload();
      await pm.tracesPage.navigateToTraces();
      await pm.tracesPage.expectSelectedStream(stream);
      await pm.tracesPage.expectSearchNotStartedState();
      await pm.tracesPage.runTraceSearch();
      await expect(pm.tracesPage.getTraceResultRows().first()).toBeVisible({
        timeout: 30000,
      });
      const searches = await pm.tracesPage.countSearchStreams(
        async () => {
          for (let i = 0; i < 2; i++) {
            await pm.logsAutoRefreshPage.switchOrg(otherOrg);
            await expect(fx.getRunButton()).toBeVisible({ timeout: 30000 });
            await pm.logsAutoRefreshPage.switchOrg(org);
            await expect(fx.getRunButton()).toBeVisible({ timeout: 30000 });
          }
        },
        () => pm.tracesPage.expectSelectedStream(stream),
      );
      expect(searches, "with Auto Run off an org switch must not search").toBe(
        0,
      );
    },
  );

  test(
    "B7 (ENT#3126, #15917): moving the mouse on and off the RED charts throws no setIndex error",
    { tag: TAGS_3126 },
    async ({ page }) => {
      const failures = [];
      page.on("pageerror", (error) => failures.push(error.message));
      page.on("console", (msg) => {
        if (msg.type() === "error" && /setIndex/.test(msg.text()))
          failures.push(msg.text());
      });
      await seedSpans(
        page.request,
        stream,
        [0, 1, 2, 3, 4, 5].map((i) =>
          span({
            service: "svc-b7",
            name: `op-${i}`,
            endAgoMs: 60000 + i * 90000,
            error: i % 2 === 0,
          }),
        ),
      );
      await fx.open(stream);
      await fx.expectCount("6 Spans Found");
      await expect(fx.getRedPanelCanvas("Rate")).toBeVisible({
        timeout: 30000,
      });
      await expect(fx.getRedPanelCanvas("Errors")).toBeVisible({
        timeout: 30000,
      });
      for (let round = 0; round < 3; round++) {
        await fx.hoverRedPanelAndLeave("Rate");
        await fx.hoverRedPanelAndLeave("Errors");
      }
      await expect(fx.getRedPanelCanvas("Rate")).toBeVisible();
      expect(
        failures,
        `chart mouse-out errors: ${failures.join(" | ")}`,
      ).toEqual([]);
    },
  );

  test(
    "B3 (ENT#3126, #16282): Tree View gives each copy of a shared service its own error and latency",
    { tag: TAGS_3126 },
    async ({ page }) => {
      const traceId = hexId(16);
      const id = Object.fromEntries(
        ["fe", "feApi", "api", "apiDb", "db1", "feW", "wk", "wkDb", "db2"].map(
          (k) => [k, hexId(8)],
        ),
      );
      const s = (
        service,
        name,
        spanId,
        parentSpanId,
        kind,
        durationMs,
        error = false,
        attrs = {},
      ) =>
        span({
          service,
          name,
          traceId,
          spanId,
          parentSpanId,
          kind,
          durationMs,
          error,
          attrs,
        });
      await seedSpans(page.request, stream, [
        s("frontend", "GET /home", id.fe, "", 2, 900),
        s("frontend", "call api", id.feApi, id.fe, 3, 500, false, {
          "peer.service": "api",
        }),
        s("frontend", "call worker", id.feW, id.fe, 3, 350, false, {
          "peer.service": "worker",
        }),
        s("api", "GET /api/items", id.api, id.feApi, 2, 480, true),
        s("api", "db query", id.apiDb, id.api, 3, 450, true, {
          "peer.service": "database",
        }),
        s("worker", "GET /work", id.wk, id.feW, 2, 330),
        s("worker", "db query", id.wkDb, id.wk, 3, 40, false, {
          "peer.service": "database",
        }),
        s("database", "SELECT items", id.db1, id.apiDb, 2, 430, true),
        s("database", "SELECT jobs", id.db2, id.wkDb, 2, 30),
      ]);
      const nowUs = Date.now() * 1000;
      await pm.tracesPage.navigateToTraceDetailsUrl({
        traceId,
        stream,
        fromUs: nowUs - 15 * 60e6,
        toUs: nowUs + 5 * 60e6,
      });
      await pm.tracesPage.openTraceGraphView("tree");
      let nodes = null;
      await expect
        .poll(
          async () => {
            nodes = await fx.readTraceGraphTreeNodes();
            return (nodes || []).filter((n) => n.name === "database").length;
          },
          {
            timeout: 30000,
            message: "Tree View must draw database under both callers",
          },
        )
        .toBe(2);
      const dbUnderApi = nodes.find(
        (n) => n.name === "database" && n.parent === "api",
      );
      const dbUnderWorker = nodes.find(
        (n) => n.name === "database" && n.parent === "worker",
      );
      expect(dbUnderApi, "database must sit under api").toBeTruthy();
      expect(dbUnderWorker, "database must sit under worker").toBeTruthy();
      expect(
        fx.isErrorBorder(dbUnderApi.border),
        "the failing branch's database is drawn as an error",
      ).toBe(true);
      expect(
        fx.isErrorBorder(dbUnderWorker.border),
        "the healthy branch's database must not borrow the error",
      ).toBe(false);
      expect(dbUnderApi.value, "each copy keeps its own latency").not.toEqual(
        dbUnderWorker.value,
      );
    },
  );

  test(
    "B6 (ENT#3126, #16282): Services Catalog lists a stream whose client spans carry only peer.service",
    { tag: TAGS_3126 },
    async ({ page }) => {
      const spans = [];
      for (let i = 0; i < 4; i++) {
        const traceId = hexId(16);
        const rootId = hexId(8);
        spans.push(
          span({
            service: "peer-caller",
            name: "handle job",
            traceId,
            spanId: rootId,
            durationMs: 300,
          }),
        );
        spans.push(
          span({
            service: "peer-caller",
            name: "call peer-target",
            traceId,
            parentSpanId: rootId,
            kind: 3,
            durationMs: 200,
            attrs: { "peer.service": "peer-target" },
          }),
        );
      }
      await seedSpans(page.request, stream, spans);
      const fields = await streamFieldNames(page.request, stream);
      expect(
        fields,
        "Precondition: ingest infers a service name from peer.service",
      ).toContain("infer_service_name");
      expect(
        fields,
        "Precondition: the stream has no inferred service system",
      ).not.toContain("infer_service_system");
      await fx.open(stream);
      await fx.expectCount("8 Spans Found");
      await fx.openServicesCatalogTab();
      await expect(fx.getCatalogServiceLink("peer-caller")).toBeVisible({
        timeout: 30000,
      });
      await expect(fx.getCatalogError()).toHaveCount(0);
      await expect(fx.getCatalogEmpty()).toHaveCount(0);
    },
  );
});
