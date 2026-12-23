const {
  test,
  expect,
  navigateToBase,
} = require("../utils/enhanced-baseFixtures.js");
const testLogger = require("../utils/test-logger.js");
const PageManager = require("../../pages/page-manager.js");
const { compositeAlert } = require("../utils/alerts-api-helpers.js");

// Each test seeds its own destination, so the parallel workers never share state.
const uniqueSeed = () =>
  `e2e_dest_open_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

test.describe("Alert Destination Usage: open a consumer from the dialog", () => {
  test.describe.configure({ mode: "parallel" });
  let pm;
  let folderId = null;
  let streamName = null;
  let templateName = null;
  let destinationName = null;
  let pipelineId = null;
  let compositeId = null;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    folderId = null;
    streamName = null;
    templateName = null;
    destinationName = null;
    pipelineId = null;
    compositeId = null;
  });

  test.afterEach(async () => {
    // Consumers go first: a destination is refused while used, and children are refused while a composite uses them.
    if (compositeId) await pm.apiCleanup.deleteAlert(compositeId, folderId);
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

  async function seedDestination(count) {
    const seed = uniqueSeed();
    const folder = await pm.apiCleanup.createAlertFolder(`${seed}_folder`);
    folderId = folder.folderId;
    const seeded = await pm.apiCleanup.seedAlertsInFolder(folderId, count, seed);
    destinationName = seeded.destinationName;
    templateName = seeded.templateName;
    streamName = seeded.streamName;
    return { seed, ...seeded };
  }

  async function createPipelineSendingTo(name, destination) {
    const stamp = Date.now();
    const payload = {
      pipeline_id: "", version: 0, enabled: false, org: pm.apiCleanup.org,
      name, description: "destination usage open-consumer fixture",
      source: { source_type: "realtime" }, paused_at: null,
      nodes: [
        { id: `in-${stamp}`, position: { x: 100, y: 100 }, io_type: "input",
          data: { node_type: "stream", stream_type: "logs", stream_name: streamName, org_id: pm.apiCleanup.org } },
        { id: `out-${stamp}`, position: { x: 500, y: 300 }, io_type: "output",
          data: { node_type: "remote_stream", org_id: pm.apiCleanup.org, destination_name: destination } },
      ],
      edges: [{ id: `e-${stamp}`, source: `in-${stamp}`, target: `out-${stamp}`, type: "custom", animated: true, updatable: true }],
    };
    const res = await pm.apiCleanup._fetch(`${pm.apiCleanup.baseUrl}/api/${pm.apiCleanup.org}/pipelines`, {
      method: "POST",
      headers: { Authorization: pm.apiCleanup.authHeader, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(`create pipeline: HTTP ${res.status} ${await res.text()}`);
    return (await res.json()).id;
  }

  async function openDialogFor(name) {
    await pm.alertDestinationsPage.navigateToDestinations();
    await pm.alertDestinationsPage.waitForDestinationListReady();
    await pm.alertDestinationsPage.searchDestinations(name);
    await pm.alertDestinationsPage.openImpactDialog(name);
  }

  // The row opens its target with window.open, so the original tab must stay on the dialog.
  async function clickRowForPopup(page, rowName) {
    const [popup] = await Promise.all([
      page.waitForEvent("popup"),
      pm.alertDestinationsPage.getAlertRow(rowName).click(),
    ]);
    await popup.waitForLoadState("domcontentloaded");
    return popup;
  }

  test(
    "should open the pipeline editor in a new tab from a pipeline row",
    { tag: ["@alert-destination-usage", "@all"] },
    async ({ page }) => {
      const seeded = await seedDestination(1);
      const pipelineName = `${seeded.seed}_pipe`;
      pipelineId = await createPipelineSendingTo(pipelineName, destinationName);

      await openDialogFor(destinationName);
      await expect(pm.alertDestinationsPage.getAlertRow(pipelineName)).toBeVisible({ timeout: 15000 });
      const popup = await clickRowForPopup(page, pipelineName);

      const url = new URL(popup.url());
      expect(url.pathname).toContain("/pipeline/pipelines/edit");
      expect(url.searchParams.get("id")).toBe(pipelineId);
      expect(url.searchParams.get("name")).toBe(pipelineName);
      await expect(popup.getByText(pipelineName).first()).toBeVisible({ timeout: 30000 });
      await expect(pm.alertDestinationsPage.getImpactBody()).toBeVisible();
      await popup.close();
    },
  );

  test(
    "should open the composite alert detail in a new tab from a composite row",
    { tag: ["@alert-destination-usage", "@all"] },
    async ({ page }) => {
      const seeded = await seedDestination(2);
      const children = await pm.apiCleanup.fetchAlertsInFolder(folderId);
      const compositeName = `${seeded.seed}_comp`;
      const res = await pm.apiCleanup._fetch(
        `${pm.apiCleanup.baseUrl}/api/v2/${pm.apiCleanup.org}/alerts?folder=${folderId}`,
        {
          method: "POST",
          headers: { Authorization: pm.apiCleanup.authHeader, "Content-Type": "application/json" },
          body: JSON.stringify(
            compositeAlert(compositeName, children.map((c) => c.alert_id), { destinations: [destinationName] }),
          ),
        },
      );
      expect(res.ok, await res.clone().text()).toBe(true);
      compositeId = (await res.json()).id;
      expect(compositeId).toBeTruthy();

      await openDialogFor(destinationName);
      await expect(pm.alertDestinationsPage.getAlertRow(compositeName)).toBeVisible({ timeout: 15000 });
      const popup = await clickRowForPopup(page, compositeName);

      const url = new URL(popup.url());
      expect(url.pathname).toContain(`/alerts/detail/${compositeId}`);
      expect(url.searchParams.get("folder")).toBe(folderId);
      await expect(popup.getByText(compositeName).first()).toBeVisible({ timeout: 30000 });
      await expect(pm.alertDestinationsPage.getImpactBody()).toBeVisible();
      await popup.close();
    },
  );
});
