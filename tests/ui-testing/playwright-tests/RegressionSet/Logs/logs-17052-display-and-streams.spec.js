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
  trackSearches,
  yesterdayAtUs,
  localDateYmd,
} = require("../../utils/auto-run-helpers.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");
const { uniqueSuffix } = require("../../utils/unique-suffix.js");
const { pinAutoQuery } = require("../../utils/dashboard-auto-run-fixtures.js");

const ORG = getOrgIdentifier() || "default";
const SERVICES = ["api", "web"];
const ROWS = 20;
const OTHER_ROWS = 5;
// The fields only one of the two streams has; the rest are shared.
const STREAM_ONLY = ["latency_ms", "msg", "txt_empty", "txt_null"];
const OTHER_ONLY = ["other_only"];
const SUMMARY_EVENTS = 12345;

test.describe("Logs display, field list, pickers and Streams formats (#17052)", () => {
  // Tests run fully parallel and beforeAll runs once per worker, so each worker seeds its own streams.
  let SUFFIX;
  let STREAM;
  let OTHER;
  let pm;

  test.beforeAll(async ({ request }, workerInfo) => {
    SUFFIX = `w${workerInfo.workerIndex}_${uniqueSuffix()}`;
    STREAM = `e2e_17052_disp_${SUFFIX}`;
    OTHER = `e2e_17052_other_${SUFFIX}`;
    const nowUs = Date.now() * 1000;
    const rows = Array.from({ length: ROWS }, (_, i) => ({
      _timestamp: nowUs - 60e6 - i * 1e6,
      service: SERVICES[i % SERVICES.length],
      msg: `message number ${i}`,
      latency_ms: 10 + i,
      txt_null: "null",
      txt_empty: "",
    }));
    const otherRows = Array.from({ length: OTHER_ROWS }, (_, i) => ({
      _timestamp: nowUs - 60e6 - i * 1e6,
      service: "db",
      other_only: `o${i}`,
    }));
    await ingestRows(request, ORG, STREAM, rows);
    await ingestRows(request, ORG, OTHER, otherRows);
    await waitForSearchable(request, ORG, STREAM, ROWS);
    await waitForSearchable(request, ORG, OTHER, OTHER_ROWS);
  });

  test.afterAll(async ({ request }) => {
    await deleteStreamOrFail(request, ORG, STREAM);
    await deleteStreamOrFail(request, ORG, OTHER);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test(
    '#17052 P3: the JSON view tells an empty string, the text "null" and a real null apart',
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "15m",
        sql_mode: "false",
        quick_mode: "false",
      });
      // A query function is the only way a hit carries a real null; the server drops null columns.
      await pm.logsPage.ensureVrlEditorOpen();
      await pm.logsPage.expectVrlEditorReady();
      await pm.logsPage.setVrlFunction(".real_null = null\n.");
      await pm.logsPage.runQueryAndWaitForResults();
      // The expanded row shows the hit as returned; the detail drawer flattens nulls away.
      await pm.logsPage.expandFirstResultRow();

      expect(await pm.logsPage.getExpandedRowJsonValue("txt_null")).toEqual({
        text: '"null"',
        isNull: false,
      });
      expect(await pm.logsPage.getExpandedRowJsonValue("txt_empty")).toEqual({
        text: '""',
        isNull: false,
      });
      expect(await pm.logsPage.getExpandedRowJsonValue("real_null")).toEqual({
        text: "null",
        isNull: true,
      });
    },
  );

  test(
    "#17052 P3: number fields from SQL and from a query function are listed with the number type, not String",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "15m",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.ensureVrlEditorOpen();
      await pm.logsPage.expectVrlEditorReady();
      await pm.logsPage.setVrlFunction(".msg_len = length(string!(.msg))\n.");
      await pm.logsPage.runQueryAndWaitForResults();
      const numberIcon = await pm.logsPage.getFieldTypeIconMarkup("latency_ms");
      const textIcon = await pm.logsPage.getFieldTypeIconMarkup("service");
      expect(
        numberIcon,
        "a schema Int64 and a Utf8 field show different icons",
      ).not.toBe(textIcon);
      expect(await pm.logsPage.getFieldTypeIconMarkup("msg_len")).toBe(
        numberIcon,
      );

      await pm.logsPage.openLogsWithSqlQuery(
        STREAM,
        `SELECT service, count(*) AS cnt FROM "${STREAM}" GROUP BY service`,
        "15m",
      );
      await pm.logsPage.runQueryAndWaitForResults();
      expect(await pm.logsPage.getFieldTypeIconMarkup("cnt")).toBe(numberIcon);
      expect(await pm.logsPage.getFieldTypeIconMarkup("service")).toBe(
        textIcon,
      );
    },
  );

  test(
    "#17052 P3: multi-stream field group headers keep each stream's spelling and count its fields",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithParams(`${STREAM},${OTHER}`, {
        period: "15m",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.runQueryAndWaitForResults();
      // innerText, unlike textContent, carries CSS text-transform, so a capitalised header fails.
      const rendered = (name) =>
        pm.logsPage
          .fieldListGroupHeader(name)
          .evaluate((el) => el.innerText.replace(/\s+/g, " ").trim())
          .catch(() => "");
      await expect
        .poll(() => rendered(STREAM), { timeout: 15000 })
        .toBe(`${STREAM} (${STREAM_ONLY.length})`);
      await expect
        .poll(() => rendered(OTHER))
        .toBe(`${OTHER} (${OTHER_ONLY.length})`);
    },
  );

  test(
    "#17052 P3: the stream picker is a multi-select listbox whose options report their selection",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithParams(STREAM, {
        period: "15m",
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.openStreamPicker();
      await pm.logsPage.filterStreamPicker(SUFFIX);
      await expect(pm.logsPage.streamPickerListbox()).toHaveAttribute(
        "aria-multiselectable",
        "true",
      );
      await expect(
        pm.logsPage.streamPickerOptionByRole(STREAM),
      ).toHaveAttribute("aria-selected", "true");
      const other = pm.logsPage.streamPickerOptionByRole(OTHER);
      await expect(other).toHaveAttribute("aria-selected", "false");
      await pm.logsPage.tickStreamPickerOption(OTHER);
      await expect(other).toHaveAttribute("aria-selected", "true");
    },
  );

  test(
    "#17052 P3: the time picker refuses a start after the end, keeps the applied range and sends no search",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async ({ page }) => {
      await pinAutoQuery(page, true);
      await pm.logsPage.setAutoRunBeforeLoad(true);
      await pm.logsPage.openLogsWithParams(STREAM, {
        from: String(yesterdayAtUs(10)),
        to: String(yesterdayAtUs(11)),
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.runQueryAndWaitForResults();
      const appliedLabel = await pm.logsPage.getDateTimeButtonText();
      await pm.logsPage.openAbsoluteTimePicker();
      const start = pm.logsPage.dateTimeStartInput();
      await expect(start).toHaveValue("10:00:00");
      const searches = trackSearches(page);

      await start.fill("12:00:00");
      await start.blur();
      await expect(pm.logsPage.dateTimeGateMessage()).toHaveText(
        "Start must be before end.",
      );
      expect(await pm.logsPage.getDateTimeButtonText()).toBe(appliedLabel);

      // A search for the rejected range would be sent before this valid one, so it shows as an extra request.
      await start.fill("10:30:00");
      await start.blur();
      await expect(pm.logsPage.dateTimeGateMessage()).toBeHidden();
      await expect
        .poll(() => searches.hits().length, { timeout: 15000 })
        .toBe(1);
      expect(
        searches.hits().map((s) => [s.startTime, s.endTime]),
        "one search, for the valid range only",
      ).toEqual([[yesterdayAtUs(10, 30), yesterdayAtUs(11)]]);
    },
  );

  test(
    "#17052 P3: the time picker's Start time and End time inputs have accessible names",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      await pm.logsPage.openLogsWithParams(STREAM, {
        from: String(yesterdayAtUs(10)),
        to: String(yesterdayAtUs(11)),
        sql_mode: "false",
        quick_mode: "false",
      });
      await pm.logsPage.openAbsoluteTimePicker();
      await expect(pm.logsPage.dateTimeStartInputByLabel()).toHaveValue(
        "10:00:00",
      );
      await expect(pm.logsPage.dateTimeEndInputByLabel()).toHaveValue(
        "11:00:00",
      );
    },
  );

  test(
    "#17052 P3: the stream detail shows its first and last event as plain date and time",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      await pm.streamsPage.mockStreamDocTimes(
        STREAM,
        yesterdayAtUs(10) + 123456,
        yesterdayAtUs(11, 30) + 654321,
      );
      await pm.streamsPage.navigateToStreamsPage(process.env.ZO_BASE_URL, ORG);
      await pm.streamsPage.searchStream(STREAM);
      await pm.streamsPage.openStreamDetailDrawer(STREAM);
      const range = await pm.streamsPage.getStreamDetailTimeRange();
      const ymd = localDateYmd(yesterdayAtUs(10));
      expect(range).not.toMatch(/\d{2}:\d{2}:\d{2}:\d+/);
      expect(range).toContain(`${ymd} 10:00:00 → ${ymd} 11:30:00`);
    },
  );

  test(
    "#17052 P3: the Streams summary groups the event count with thousands separators",
    { tag: ["@bug-17052", "@P3", "@regression", "@logsRegression"] },
    async () => {
      await pm.streamsPage.mockOrgSummaryEventCount(SUMMARY_EVENTS);
      await pm.streamsPage.navigateToStreamsPage(process.env.ZO_BASE_URL, ORG);
      await expect(pm.streamsPage.summaryEventsTile()).toContainText("12,345", {
        timeout: 30000,
      });
    },
  );
});
