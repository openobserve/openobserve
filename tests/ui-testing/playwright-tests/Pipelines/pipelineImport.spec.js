import { test, expect } from "../baseFixtures";
import { PipelinesEP } from "../../pages/pipelinesPages/pipelinesEP";
import { IngestionPage } from '../../pages/generalPages/ingestionPage';
import { PipelineDestinations } from '../../pages/pipelinesPages/pipelineDestinations';
import testLogger from '../utils/test-logger.js';
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { isCloudEnvironment } = require('../../pages/cloudPages/cloud-env.js');
const { pipelinesWithMissingFunctions } = require('../utils/pipeline-import-fixtures.js');

test.describe.configure({ mode: 'parallel' });

const IMPORT_ORG = process.env["ORGNAME"] || "default";
// Names in the shared org carry a test-owned prefix and a UUID, so cleanup.spec sweeps only what this spec creates.
const testName = (kind) => `pw_pipeimport_${kind}_${randomUUID().replaceAll('-', '')}`;

// Use stored authentication state from global setup instead of logging in each test
const authFile = path.join(__dirname, '../utils/auth/user.json');
test.use({
  storageState: authFile,
  contextOptions: {
    slowMo: 1000
  }
});

test.describe("Pipeline Import", { tag: ['@enterprise', '@pipelines', '@pipelinesImport'] }, () => {
    let pipelinesEP, ingestionPage, pipelineDestinations, importPrerequisites;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        importPrerequisites = undefined;
        // Auth is handled via storageState - no login needed
        ingestionPage = new IngestionPage(page);
        pipelinesEP = new PipelinesEP(page);
        pipelineDestinations = new PipelineDestinations(page);

        // Ingest test data via API
        await ingestionPage.ingestion();
        await ingestionPage.ingestionJoin();

        // Navigate to base URL after data ingestion (required for storageState)
        await page.goto(`${process.env["ZO_BASE_URL"]}/web/?org_identifier=${process.env["ORGNAME"]}`);
        // Best-effort: a loaded ENT runner never lets this page idle, and every test navigates away from it at once
        await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    });

    // cleanup.spec sweeps these function and destination names only in "default".
    test.afterEach(async () => {
        if (IMPORT_ORG !== "default" && importPrerequisites) {
            await pipelinesEP.deleteImportPrerequisites(IMPORT_ORG, importPrerequisites);
        }
    });

    test("Import RealTime Pipeline from URL, download and delete imported pipeline", async ({ page }) => {
        test.skip(isCloudEnvironment(), 'Pipeline import not functional on cloud — imported pipelines do not appear in list');

        const randomPipeline = testName('realurl');
        const randomFirstFunction = testName('fn1');
        const randomSecondFunction = testName('fn2');


        await pipelinesEP.gotoPipelinesPageEP();
        await pipelinesEP.openFunctionStreamTab();
        await pipelinesEP.createFirstFunction(randomFirstFunction);
        await pipelinesEP.createSecondFunction(randomSecondFunction);
        await pipelinesEP.goToHomePage();
        await pipelinesEP.gotoPipelinesPageEP();
        await pipelinesEP.importPipeline();
        // A stream feeds at most one realtime pipeline, so the hosted JSON's shared "default" source is swapped for this test's own.
        const realtimeUrl = 'https://raw.githubusercontent.com/ShyamOOAI/pipelines/refs/heads/main/im_real_pipeline';
        await page.route(realtimeUrl, async (route) => {
            const response = await route.fetch();
            const json = await response.json();
            for (const node of [json.source, ...json.nodes.filter((n) => n.io_type === 'input').map((n) => n.data)]) {
                node.stream_name = `${randomPipeline}_src`;
            }
            await route.fulfill({ response, json });
        });
        await pipelinesEP.importPipelineJson(realtimeUrl);
        await page.waitForTimeout(5000);
        await pipelinesEP.importJsonButtonPipeline();
        await pipelinesEP.fillPipelineDetails(randomPipeline, randomFirstFunction, randomSecondFunction);
        await pipelinesEP.importJsonButtonPipeline();
        // Wait for pipeline to appear in the list after import
        await pipelinesEP.waitForPipelineInList(randomPipeline);
        // Download Pipeline
        await pipelinesEP.downloadPipeline(randomPipeline);

        // Delete Pipeline
        await pipelinesEP.deletePipeline(randomPipeline);
        await page.waitForTimeout(2000);
        await pipelinesEP.validateTextMessage('Pipeline deleted successfully');

    });

    test("Validate Cancel on Import Pipeline", async ({ page }) => {
        await pipelinesEP.gotoPipelinesPageEP();
        await pipelinesEP.importPipeline();
        await pipelinesEP.cancelImportPipeline();
    });

    test("Validate JSON string is empty on Import Pipeline", async ({ page }) => {
        await pipelinesEP.gotoPipelinesPageEP();
        await pipelinesEP.importPipeline();
        await pipelinesEP.importJsonButtonPipeline();
        await page.waitForTimeout(1000);
        await pipelinesEP.validateTextMessage('JSON string is empty');
    });

    test("Import RealTime Pipeline from JSON file, download and delete imported pipeline", async ({ page }) => {
        test.skip(isCloudEnvironment(), 'Pipeline import not functional on cloud — imported pipelines do not appear in list');

        const randomPipeline = testName('realfile');
        const randomFirstFunction = testName('fn1');
        const randomSecondFunction = testName('fn2');


        await pipelinesEP.gotoPipelinesPageEP();
        await pipelinesEP.openFunctionStreamTab();
        await pipelinesEP.createFirstFunction(randomFirstFunction);
        await pipelinesEP.createSecondFunction(randomSecondFunction);
        await pipelinesEP.goToHomePage();
        await pipelinesEP.gotoPipelinesPageEP();
        await pipelinesEP.importPipeline();
        // A stream feeds at most one realtime pipeline, so this import reads its own source too.
        const realtimeJson = fs.readFileSync(path.join(__dirname, '../../../test-data/pipelineRealTime.json'), 'utf8')
            .replaceAll('"stream_name":"default"', `"stream_name":"${randomPipeline}_src"`);
        await pipelinesEP.setFileInput({ name: 'pipelineRealTime.json', mimeType: 'application/json', buffer: Buffer.from(realtimeJson) });
        await page.waitForTimeout(5000);
        await pipelinesEP.importJsonButtonPipeline();
        await pipelinesEP.fillPipelineDetails(randomPipeline, randomFirstFunction, randomSecondFunction);
        await pipelinesEP.importJsonButtonPipeline();
        // Wait for pipeline to appear in the list after import
        await pipelinesEP.waitForPipelineInList(randomPipeline);
        // Download Pipeline
        await pipelinesEP.downloadPipeline(randomPipeline);

        // Delete Pipeline
        await pipelinesEP.deletePipeline(randomPipeline);
        await page.waitForTimeout(1000);
        await pipelinesEP.validateTextMessage('Pipeline deleted successfully');

    });

    test("Import Scheduled Pipeline from URL, download and delete imported pipeline", async ({ page }) => {
        test.skip(isCloudEnvironment(), 'Pipeline import not functional on cloud — imported pipelines do not appear in list');

        const randomPipeline = testName('scheurl');
        const randomFirstFunction = testName('fn1');
        const randomPipelineDestination = testName('dest');
        importPrerequisites = { functionName: randomFirstFunction, destinationName: randomPipelineDestination };
        
        await pipelineDestinations.navigateToManagement();
        await pipelineDestinations.navigateToPipelineDestinations();    
        await pipelineDestinations.addDestination(randomPipelineDestination, 'https://example.com');
        await pipelineDestinations.verifyDestinationAdded();
        await pipelinesEP.gotoPipelinesPageEP();
        await pipelinesEP.openFunctionStreamTab();
        await pipelinesEP.createFirstFunction(randomFirstFunction);
        await pipelinesEP.goToHomePage();
        await pipelinesEP.gotoPipelinesPageEP();
        await pipelinesEP.importPipeline();
        await pipelinesEP.importPipelineJson('https://raw.githubusercontent.com/ShyamOOAI/pipelines/refs/heads/main/scheduledPipeline');
        await page.waitForTimeout(5000);
        await pipelinesEP.importJsonButtonPipeline();

        await pipelinesEP.fillScheduledPipelineDetails(randomPipeline, randomFirstFunction, randomPipelineDestination);
        await pipelinesEP.importJsonButtonPipeline();
        // Wait for pipeline to appear in the list after import
        await pipelinesEP.waitForPipelineInList(randomPipeline);

        // Verify cron expression is displayed in the Frequency column (bug fix verification)
        await pipelinesEP.expectScheduledPipelineCronDisplayed(randomPipeline);

        await pipelinesEP.downloadPipeline(randomPipeline);
        await pipelinesEP.deletePipeline(randomPipeline);
        await page.waitForTimeout(1000);
        await pipelinesEP.validateTextMessage('Pipeline deleted successfully');

    });

    test("Import Scheduled Pipeline from JSON file, download and delete imported pipeline", async ({ page }) => {
        test.skip(isCloudEnvironment(), 'Pipeline import not functional on cloud — imported pipelines do not appear in list');

        const randomPipeline = testName('schefile');
        const randomFirstFunction = testName('fn1');
        const randomPipelineDestination = testName('dest');
        importPrerequisites = { functionName: randomFirstFunction, destinationName: randomPipelineDestination };
        
        await pipelineDestinations.navigateToManagement();
        await pipelineDestinations.navigateToPipelineDestinations();    
        await pipelineDestinations.addDestination(randomPipelineDestination, 'https://example.com');
        await pipelineDestinations.verifyDestinationAdded();
        await pipelinesEP.gotoPipelinesPageEP();
        await pipelinesEP.openFunctionStreamTab();
        await pipelinesEP.createFirstFunction(randomFirstFunction);
        await pipelinesEP.goToHomePage();
        await pipelinesEP.gotoPipelinesPageEP();
        await pipelinesEP.importPipeline();
        const fileContentPathScheduledPipeline = "../test-data/pipelineScheduled.json";
        await pipelinesEP.setFileInput(fileContentPathScheduledPipeline);
        await page.waitForTimeout(5000);
        await pipelinesEP.importJsonButtonPipeline();

        await pipelinesEP.fillScheduledPipelineDetails(randomPipeline, randomFirstFunction, randomPipelineDestination);
        await pipelinesEP.importJsonButtonPipeline();
        // Wait for pipeline to appear in the list after import
        await pipelinesEP.waitForPipelineInList(randomPipeline);

        // Verify cron expression is displayed in the Frequency column (bug fix verification)
        await pipelinesEP.expectScheduledPipelineCronDisplayed(randomPipeline);

        await pipelinesEP.downloadPipeline(randomPipeline);
        await pipelinesEP.deletePipeline(randomPipeline);
        await page.waitForTimeout(1000);
        await pipelinesEP.validateTextMessage('Pipeline deleted successfully');

    });

    test("Import with many missing-function errors keeps the error list scrolling and Import/Cancel reachable (ENT#1447)", {
        tag: ['@bug-ent1447', '@P3', '@regression'],
    }, async ({ page }) => {
        const pageErrors = [];
        page.on('pageerror', (e) => pageErrors.push(e.message));
        const run = Date.now().toString(36);

        await pipelinesEP.gotoPipelinesPageEP();
        await pipelinesEP.importPipeline();
        await pipelinesEP.setFileInput({
            name: `ovnb1447_${run}.json`,
            mimeType: 'application/json',
            buffer: Buffer.from(JSON.stringify(pipelinesWithMissingFunctions(run))),
        });
        await pipelinesEP.waitForImportEditorToContain(`ovnb1447_${run}_0`);
        await pipelinesEP.importJsonButtonPipeline();
        await pipelinesEP.expectImportErrorsShown(2);

        // Pre-fix the error list grew the page instead of scrolling inside its panel, pushing the actions away.
        const { scrollHeight, clientHeight } = await pipelinesEP.getImportErrorReportScroll();
        expect(scrollHeight, 'the error list must overflow its own panel').toBeGreaterThan(clientHeight);
        const pageOverflow = await pipelinesEP.getPageOverflow();
        expect(pageOverflow.x, 'page must not scroll sideways').toBeLessThanOrEqual(0);
        expect(pageOverflow.y, 'page must not grow with the error list').toBeLessThanOrEqual(0);
        await pipelinesEP.expectImportActionsUsableInViewport();

        await pipelinesEP.cancelImportPipeline();
        await pipelinesEP.expectImportPipelineButtonVisible();
        expect(pageErrors, 'no uncaught page errors').toEqual([]);
    });
});