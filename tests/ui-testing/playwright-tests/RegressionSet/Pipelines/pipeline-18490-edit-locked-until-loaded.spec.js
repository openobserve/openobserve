// Copyright 2026 OpenObserve Inc.

// #18490: a pipeline opened for edit by its URL is locked until the saved pipeline loads, then saves it.

const { test, expect, navigateToBase } = require("../../utils/enhanced-baseFixtures.js");
const testLogger = require("../../utils/test-logger.js");
const PageManager = require("../../../pages/page-manager.js");
const { ingestTestData } = require("../../utils/data-ingestion.js");

const MARKER = "e2e-18490-never-matches";
const CONDITION = {
  filterType: "group",
  logicalOperator: "AND",
  groupId: `group-${Date.now()}`,
  conditions: [
    {
      filterType: "condition",
      column: "kubernetes_container_name",
      operator: "!=",
      value: MARKER,
      values: [],
      logicalOperator: "AND",
      id: `cond-${Date.now()}`,
    },
  ],
};

test.describe("Pipeline edit is locked until loaded (#18490)", { tag: ["@bug-18490", "@P2", "@regression", "@pipelinesRegression"] }, () => {
  let pm;
  let sourceStream;
  let pipelineName;
  let hold;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    const suffix = Math.random().toString(36).substring(2, 8);
    sourceStream = `e2e_18490_src_${suffix}`;
    pipelineName = `e2e-18490-${suffix}`;
    hold = null;
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterEach(async () => {
    hold?.release();
    await pm.apiCleanup
      .cleanupPipelines([sourceStream])
      .catch((e) => testLogger.warn(`Pipeline cleanup failed: ${e.message}`));
    await pm.apiCleanup
      .deleteStream(sourceStream)
      .catch((e) => testLogger.warn(`Stream cleanup failed: ${e.message}`));
  });

  test("the editor is locked while the pipeline loads, then shows it and saves an edit", async ({ page }) => {
    await ingestTestData(page, sourceStream);
    const created = await pm.pipelinesPage.createPipeline(pipelineName, sourceStream, `e2e_18490_dest_${pipelineName}`, CONDITION, "intermediate");
    expect(created.status, `pipeline creation must succeed: ${JSON.stringify(created.data)}`).toBe(200);

    hold = await pm.pipelinesPage.openEditorHoldingLoad(pipelineName);
    await pm.pipelinesPage.expectEditorLocked();

    hold.release();
    await pm.pipelinesPage.expectEditorUnlocked();
    await pm.pipelinesPage.expectConditionNodeShows(MARKER);

    const update = await pm.pipelinesPage.saveDescriptionViaJsonEditor("saved after load");
    expect(update.status(), await update.text()).toBe(200);

    const saved = (await pm.apiCleanup.fetchPipelines()).find((p) => p.name === pipelineName);
    expect(saved.description).toBe("saved after load");
    expect(saved.nodes).toHaveLength(3);
  });
});
