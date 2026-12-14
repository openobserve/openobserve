const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const {
  ingestOtlpTraces,
  waitForStreamRows,
  deleteStream,
} = require("../../utils/traces-api.js");
const {
  simpleTracesPayload,
} = require("../../../pages/tracesPages/tracesFixtures.js");
const { pinAutoQuery } = require("../../utils/dashboard-auto-run-fixtures.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const ORG = getOrgIdentifier() || "default";
const RID = Math.random().toString(36).slice(2, 8);
const TRACES_STREAM = `e2e_17289_${RID}`;
const SPANS = 2;

test.describe("A stream_type in a Logs link is not remembered (#17289)", () => {
  let pm;

  test.beforeAll(async ({ request }) => {
    await ingestOtlpTraces(
      request,
      TRACES_STREAM,
      simpleTracesPayload(RID, `svc-17289-${RID}`, SPANS),
    );
    await waitForStreamRows(request, TRACES_STREAM, SPANS);
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, TRACES_STREAM, { type: "traces" });
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test(
    "plain /web/logs reopens on logs after a stream_type=traces link",
    { tag: ["@bug-17289", "@P2", "@regression", "@logsRegression"] },
    async ({ page }) => {
      // The type was saved only while auto-run is on, so the bug needs it on regardless of the server default.
      await pinAutoQuery(page, true);
      await pm.logsPage.clearPersistedStreamSelection();
      const persistedType = () =>
        page.evaluate(
          (org) => localStorage.getItem(`oo_logs_stream_type_${org}`),
          ORG,
        );

      await page.goto(
        pm.logsPage.logsLink(TRACES_STREAM, {
          streamType: "traces",
          period: "15m",
          refresh: "0",
          sql_mode: "false",
        }),
      );
      await pm.logsPage.waitForSearchResultRows(60000);
      expect(new URL(page.url()).searchParams.get("stream_type")).toBe(
        "traces",
      );
      expect(await persistedType()).toBeNull();

      await pm.logsPage.navigateToHome();
      await page.waitForURL((u) => !u.pathname.includes("/logs"), {
        timeout: 15000,
      });
      const streamList = page.waitForRequest((request) => {
        const url = new URL(request.url());
        // Other panels prefetch the metrics list, so only a logs or traces list shows the picker's type.
        return (
          url.pathname === `/api/${ORG}/streams` &&
          ["logs", "traces"].includes(url.searchParams.get("type"))
        );
      });
      await page.goto(`/web/logs?org_identifier=${ORG}`);
      expect(new URL((await streamList).url()).searchParams.get("type")).toBe(
        "logs",
      );
      expect(await persistedType()).toBeNull();
    },
  );
});
