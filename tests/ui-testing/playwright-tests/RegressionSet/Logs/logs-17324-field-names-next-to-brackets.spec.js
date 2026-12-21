const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const {
  LogsFieldValuesPage,
} = require("../../../pages/logsPages/logsFieldValuesPage.js");
const {
  ingestRows,
  waitForSearchable,
} = require("../../utils/auto-run-helpers.js");
const { deleteStream } = require("../../utils/traces-api.js");
const { getOrgIdentifier } = require("../../utils/cloud-auth.js");

const ORG = getOrgIdentifier() || "default";
const STREAM = `e2e_17324_${Math.random().toString(36).slice(2, 8)}`;
const ROWS = [
  { order: 500, level: "error" },
  { order: 500, level: "error" },
  { order: 200, level: "info" },
  { order: 200, level: "info" },
];

test.describe("Field values quote a reserved-word field next to a bracket (#17324)", () => {
  let fieldValues;

  test.beforeAll(async ({ request }) => {
    const nowUs = Date.now() * 1000;
    await ingestRows(
      request,
      ORG,
      STREAM,
      ROWS.map((row, i) => ({ ...row, _timestamp: nowUs - (i + 1) * 1e6 })),
    );
    await waitForSearchable(request, ORG, STREAM, ROWS.length);
  });

  test.afterAll(async ({ request }) => {
    await deleteStream(request, STREAM, { type: "logs" });
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    fieldValues = new LogsFieldValuesPage(page);
  });

  test(
    "an (order = 500) filter still lists the level values of the matching rows",
    { tag: ["@bug-17324", "@P3", "@regression", "@logsRegression"] },
    async () => {
      // Unquoted, a reserved word right after "(" does not parse as a column name.
      await fieldValues.openLogs(ORG, STREAM, "(order = 500)");
      await fieldValues.expandField("level");
      await fieldValues.expectValueCheckboxVisible("level", "error");
      expect(await fieldValues.waitForStableValues("level")).toEqual(["error"]);
    },
  );
});
