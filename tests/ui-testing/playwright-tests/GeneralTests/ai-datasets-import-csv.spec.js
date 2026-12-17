const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");

const CSV =
  "input,expected_output\nWhat is two plus two?,four\nCapital of France?,Paris\n";
const INPUTS = ["What is two plus two?", "Capital of France?"];

// A dataset that ever held items cannot be deleted (its versions are append-only), so each test uses a unique name instead of cleaning up.
test.describe(
  "AI Observability Datasets: Import Dataset from CSV",
  { tag: "@enterprise" },
  () => {
    let pm;

    test.beforeEach(async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      await navigateToBase(page);
      pm = new PageManager(page);
      await pm.aiDatasetsPage.gotoList();
    });

    test(
      "creates the dataset named after the file, imports its rows and opens it",
      {
        tag: ["@aiDatasets", "@P2", "@all"],
      },
      async () => {
        const stem = `ui-import-${Date.now().toString(36)}`;
        await pm.aiDatasetsPage.openImportDrawer();
        await pm.aiDatasetsPage.chooseCsv(`${stem}.csv`, CSV);
        await pm.aiDatasetsPage.expectName(stem);
        await pm.aiDatasetsPage.submit();

        const id = await pm.aiDatasetsPage.expectDetailOpened();
        await pm.aiDatasetsPage.expectDetailItems(INPUTS);
        const dataset = await pm.aiDatasetsPage.getDatasetViaApi(id);
        expect(dataset.name).toBe(stem);
        expect(dataset.itemCount).toBe(INPUTS.length);
      },
    );

    test(
      "keeps a name the user typed when a CSV is chosen after it",
      {
        tag: ["@aiDatasets", "@P2", "@all"],
      },
      async () => {
        const typed = `ui-typed-${Date.now().toString(36)}`;
        await pm.aiDatasetsPage.openImportDrawer();
        await pm.aiDatasetsPage.typeName(typed);
        await pm.aiDatasetsPage.chooseCsv("some-other-name.csv", CSV);
        await pm.aiDatasetsPage.expectName(typed);
        await pm.aiDatasetsPage.submit();

        const id = await pm.aiDatasetsPage.expectDetailOpened();
        expect(await pm.aiDatasetsPage.findDatasetIdByNameViaApi(typed)).toBe(
          id,
        );
      },
    );

    test(
      "refuses to import without a CSV file",
      {
        tag: ["@aiDatasets", "@P2", "@all"],
      },
      async () => {
        const name = `ui-nofile-${Date.now().toString(36)}`;
        await pm.aiDatasetsPage.openImportDrawer();
        await pm.aiDatasetsPage.typeName(name);
        await pm.aiDatasetsPage.submit();

        await pm.aiDatasetsPage.expectFileRequired();
        expect(
          await pm.aiDatasetsPage.findDatasetIdByNameViaApi(name),
        ).toBeNull();
      },
    );
  },
);
