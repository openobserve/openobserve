const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");

// OSS refuses a remote_stream pipeline node with a 400, so this runs on enterprise only.
const uniqueSeed = () =>
  `e2e_dest_pipe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

test.describe("Alert Destination Usage: open a pipeline consumer from the dialog", () => {
  let pm;
  let folderId = null;
  let streamName = null;
  let templateName = null;
  let destinationName = null;
  let pipelineId = null;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    folderId = null;
    streamName = null;
    templateName = null;
    destinationName = null;
    pipelineId = null;
  });

  test.afterEach(async () => {
    // The pipeline goes first: a destination is refused while a pipeline uses it.
    if (pipelineId) await pm.apiCleanup.deletePipeline(pipelineId);
    if (folderId) {
      const alerts = await pm.apiCleanup.fetchAlertsInFolder(folderId);
      for (const alert of alerts) {
        await pm.apiCleanup.deleteAlert(alert.alert_id, folderId);
      }
    }
    if (destinationName) await pm.apiCleanup.deleteAlertDestination(destinationName);
    if (templateName) await pm.apiCleanup.deleteAlertTemplate(templateName);
    if (folderId) await pm.apiCleanup.deleteFolder(folderId);
    if (streamName) await pm.apiCleanup.deleteStream(streamName);
  });

  test(
    "should open the pipeline editor in a new tab from a pipeline row",
    { tag: ["@alert-destination-usage", "@all"] },
    async ({ page }) => {
      const seed = uniqueSeed();
      const folder = await pm.apiCleanup.createAlertFolder(`${seed}_folder`);
      folderId = folder.folderId;
      // seedAlertsInFolder fills the sink before creating anything, so a part-way failure still cleans up.
      const sink = {};
      try {
        await pm.apiCleanup.seedAlertsInFolder(folderId, 1, seed, { sink });
      } finally {
        ({ destinationName, templateName, streamName } = sink);
      }

      const pipelineName = `${seed}_pipe`;
      const stamp = Date.now();
      pipelineId = await pm.apiCleanup.createPipelineFromPayload({
        pipeline_id: "", version: 0, enabled: false, org: pm.apiCleanup.org,
        name: pipelineName, description: "destination usage open-consumer fixture",
        source: { source_type: "realtime" }, paused_at: null,
        nodes: [
          { id: `in-${stamp}`, position: { x: 100, y: 100 }, io_type: "input",
            data: { node_type: "stream", stream_type: "logs", stream_name: streamName, org_id: pm.apiCleanup.org } },
          { id: `out-${stamp}`, position: { x: 500, y: 300 }, io_type: "output",
            data: { node_type: "remote_stream", org_id: pm.apiCleanup.org, destination_name: destinationName } },
        ],
        edges: [{ id: `e-${stamp}`, source: `in-${stamp}`, target: `out-${stamp}`, type: "custom", animated: true, updatable: true }],
      });

      await pm.alertDestinationsPage.navigateToDestinations();
      await pm.alertDestinationsPage.waitForDestinationListReady();
      await pm.alertDestinationsPage.searchDestinations(destinationName);
      await pm.alertDestinationsPage.openImpactDialog(destinationName);
      await expect(pm.alertDestinationsPage.getAlertRow(pipelineName)).toBeVisible({ timeout: 15000 });

      // The row opens its target with window.open, so the original tab must stay on the dialog.
      const [popup] = await Promise.all([
        page.waitForEvent("popup"),
        pm.alertDestinationsPage.getAlertRow(pipelineName).click(),
      ]);
      await popup.waitForLoadState("domcontentloaded");

      const url = new URL(popup.url());
      expect(url.pathname).toContain("/pipeline/pipelines/edit");
      expect(url.searchParams.get("id")).toBe(pipelineId);
      expect(url.searchParams.get("name")).toBe(pipelineName);
      await pm.alertDestinationsPage.expectPopupPipelineLoaded(popup);
      await expect(pm.alertDestinationsPage.getImpactBody()).toBeVisible();
      await popup.close();
    },
  );
});
