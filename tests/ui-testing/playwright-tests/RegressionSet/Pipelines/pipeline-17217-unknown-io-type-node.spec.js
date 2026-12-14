const {
  test,
  expect,
  navigateToBase,
} = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { ingestTestData } = require("../../utils/data-ingestion.js");

const NEVER_MATCHES = "e2e-17217-never-matches";

const CONDITION = {
  filterType: "group",
  logicalOperator: "AND",
  groupId: `group-${Date.now()}`,
  conditions: [
    {
      filterType: "condition",
      column: "kubernetes_container_name",
      operator: "!=",
      value: NEVER_MATCHES,
      values: [],
      logicalOperator: "AND",
      id: `cond-${Date.now()}`,
    },
  ],
};

// openobserve#17217: a condition node saved with io_type "intermediate" drew as an empty box that never opened.
test.describe("Pipeline node with an unknown io_type (#17217)", () => {
  let pm;
  let sourceStream;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterEach(async () => {
    if (sourceStream) {
      await pm.apiCleanup
        .cleanupPipelines([sourceStream])
        .catch((e) => testLogger.warn(`Pipeline cleanup failed: ${e.message}`));
      const deleted = await pm.apiCleanup.deleteStream(sourceStream);
      if (deleted.code && deleted.code !== 200)
        testLogger.warn(
          `Source stream cleanup failed: ${JSON.stringify(deleted)}`,
        );
      sourceStream = undefined;
    }
  });

  test(
    'an "intermediate" condition node shows its rule and opens its form',
    {
      tag: ["@bug-17217", "@P3", "@regression", "@pipelinesRegression"],
    },
    async ({ page }) => {
      const suffix = Math.random().toString(36).substring(2, 8);
      sourceStream = `e2e_17217_src_${suffix}`;
      const pipelineName = `e2e-17217-${suffix}`;
      await ingestTestData(page, sourceStream);
      const result = await pm.pipelinesPage.createPipeline(
        pipelineName,
        sourceStream,
        `e2e_17217_dest_${suffix}`,
        CONDITION,
        "intermediate",
      );
      expect(
        result.status,
        `pipeline creation must succeed: ${JSON.stringify(result.data)}`,
      ).toBe(200);

      await pm.pipelinesPage.openPipelineMenu();
      await pm.pipelinesPage.openPipelineForEdit(pipelineName);
      await pm.pipelinesPage.expectConditionNodeShows(NEVER_MATCHES);
      await pm.pipelinesPage.clickConditionNode();
      await pm.pipelinesPage.verifyConditionDialogOpen();
      await pm.pipelinesPage.verifyConditionValueInputValue(NEVER_MATCHES, 0);
    },
  );
});
