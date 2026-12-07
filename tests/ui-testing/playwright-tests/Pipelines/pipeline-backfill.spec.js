import { test, expect } from "../baseFixtures.js";
const path = require('path');
const PageManager = require('../../pages/page-manager.js');
const testLogger = require('../utils/test-logger.js');

test.describe.configure({ mode: "parallel" });

// Use stored authentication state from global setup instead of logging in each test
const authFile = path.join(__dirname, '../utils/auth/user.json');
test.use({
  storageState: authFile,
  contextOptions: {
    slowMo: 1000
  }
});

async function getBuildType(page) {
  const baseUrl = (process.env.INGESTION_URL || process.env.ZO_BASE_URL).replace(/\/+$/, "");
  const response = await page.request.get(`${baseUrl}/api/${process.env["ORGNAME"]}/config`);
  return (await response.json()).build_type;
}

test.describe("Pipeline Backfill upgrade screen", { tag: ['@all', '@pipelines', '@backfill', '@pipelinesBackfill'] }, () => {
  test("should show the upgrade screen for the backfill page on an OSS build", {
    tag: ['@pipelinesBackfill', '@pipelines', '@oss', '@P2', '@all']
  }, async ({ page }) => {
    await page.goto(`${process.env.ZO_BASE_URL}/web/?org_identifier=${process.env["ORGNAME"]}`);
    const buildType = await getBuildType(page);
    test.skip(buildType !== "opensource", `Runs only on an OSS backend (build: ${buildType})`);

    await page.goto(
      `${process.env.ZO_BASE_URL}/web/pipeline/pipelines/backfill?org_identifier=${process.env["ORGNAME"]}`
    );
    await expect(page).toHaveURL(/\/enterprise-locked\?feature=pipelineBackfill/);
    await expect(page.locator('[data-test="enterprise-feature-locked"]')).toBeVisible({ timeout: 15000 });
  });
});

test.describe("Pipeline editor Remote destination lock", { tag: ['@all', '@pipelines', '@pipelinesRemoteLock'] }, () => {
  test("Remote destination is locked in the editor palette on an OSS build and opens the upgrade dialog", {
    tag: ['@pipelinesRemoteLock', '@pipelines', '@oss', '@P2', '@all']
  }, async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    const pm = new PageManager(page);
    const buildType = await pm.pipelinesPage.getBuildType();
    test.skip(buildType !== "opensource", `Runs only on an OSS backend (build: ${buildType})`);

    await pm.pipelinesPage.openPipelineMenu();
    await pm.pipelinesPage.addPipeline();
    const remote = pm.pipelinesPage.paletteNode('remote_stream', 'output');
    await expect(remote).toBeVisible({ timeout: 15000 });
    await expect(remote).toHaveAttribute('draggable', 'false');

    await pm.pipelinesPage.clickPaletteNode('remote_stream', 'output');
    await expect(pm.pipelinesPage.enterpriseUpgradeDialog).toBeVisible({ timeout: 10000 });
    await expect(pm.pipelinesPage.remoteStreamOutputNode).toHaveCount(0);
  });
});
