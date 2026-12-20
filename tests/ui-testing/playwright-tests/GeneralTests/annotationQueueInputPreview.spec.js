const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { itemFixture, stubWorkbenchApi } = require('../utils/queue-workbench-fixtures.js');

// No API seeds a canned input preview, so the workbench endpoints are stubbed.
const WORKBENCH_ENT_ONLY =
    'AI Queue Workbench is an enterprise-only feature — absent in the OSS build';

test.describe("LLM Annotation Queue Input Preview testcases", { tag: '@enterprise' }, () => {
    test.describe.configure({ mode: 'parallel' });
    let pm;
    let buildType;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        if (buildType === undefined) {
            const res = await page.request.get(`${process.env['ZO_BASE_URL'].replace(/\/+$/, '')}/config`);
            expect(res.ok(), `GET /config answered HTTP ${res.status()}`).toBe(true);
            buildType = (await res.json()).build_type;
        }
        test.skip(buildType === 'opensource', WORKBENCH_ENT_ONLY);
        testLogger.info('Test setup completed');
    });

    test("renders the input preview as the primary label with the ref id demoted to secondary text", {
        tag: ['@annotationQueueInputPreview', '@rendering', '@P0', '@all'],
    }, async ({ page }) => {
        const items = [
            itemFixture({ id: 'item-preview-1', refId: 'trace-a', inputPreview: 'How do I rotate keys?' }),
            itemFixture({ id: 'item-preview-2', refId: 'trace-b', inputPreview: 'Why is the chart flat?' }),
        ];
        await stubWorkbenchApi(page, { queueId: 'fixture-queue-1', items });

        testLogger.info('Opening the Queue Workbench with two previewed items');
        expect(await pm.queueWorkbenchPage.gotoWorkbench('fixture-queue-1'), `the Queue Workbench did not render on a ${buildType} build`).toBe(true);

        await pm.queueWorkbenchPage.expectNavPreviewText(0, 'How do I rotate keys?');
        await pm.queueWorkbenchPage.expectNavItemContainsText(0, 'trace-a');
        await pm.queueWorkbenchPage.expectNavPreviewText(1, 'Why is the chart flat?');

        testLogger.info('Test completed');
    });

    test("falls back to the ref id when no input preview was captured", {
        tag: ['@annotationQueueInputPreview', '@rendering', '@fallback', '@P0', '@all'],
    }, async ({ page }) => {
        const items = [
            itemFixture({ id: 'item-null-1', refId: 'trace-a', inputPreview: null }),
        ];
        await stubWorkbenchApi(page, { queueId: 'fixture-queue-2', items });

        testLogger.info('Opening the Queue Workbench with a null-preview item');
        expect(await pm.queueWorkbenchPage.gotoWorkbench('fixture-queue-2'), `the Queue Workbench did not render on a ${buildType} build`).toBe(true);

        await pm.queueWorkbenchPage.expectNavItemContainsText(0, 'trace-a');
        await pm.queueWorkbenchPage.expectNavPreviewAbsent(0);

        testLogger.info('Test completed');
    });

    test("backfills the navigator with the preview returned by the detail endpoint for an older item", {
        tag: ['@annotationQueueInputPreview', '@backfill', '@P1', '@all'],
    }, async ({ page }) => {
        const listItem = itemFixture({ id: 'item-old-1', refId: 'trace-old', inputPreview: null });
        const detailItem = itemFixture({
            id: 'item-old-1',
            refId: 'trace-old',
            inputPreview: 'Why is the chart flat?',
        });
        await stubWorkbenchApi(page, {
            queueId: 'fixture-queue-3',
            items: [listItem],
            detailItem,
        });

        testLogger.info('Opening the Queue Workbench with a null-preview item whose detail carries a preview');
        expect(await pm.queueWorkbenchPage.gotoWorkbench('fixture-queue-3'), `the Queue Workbench did not render on a ${buildType} build`).toBe(true);

        await pm.queueWorkbenchPage.expectNavPreviewText(0, 'Why is the chart flat?');
        await pm.queueWorkbenchPage.expectNavItemContainsText(0, 'trace-old');

        testLogger.info('Test completed');
    });

    test("renders the empty state when the queue has no items", {
        tag: ['@annotationQueueInputPreview', '@emptyState', '@P2', '@all'],
    }, async ({ page }) => {
        await stubWorkbenchApi(page, { queueId: 'fixture-queue-4', items: [] });

        testLogger.info('Opening the Queue Workbench with an empty queue');
        expect(await pm.queueWorkbenchPage.gotoWorkbench('fixture-queue-4'), `the Queue Workbench did not render on a ${buildType} build`).toBe(true);

        await pm.queueWorkbenchPage.expectEmptyQueueVisible();
        await pm.queueWorkbenchPage.expectNavItemAbsent(0);

        testLogger.info('Test completed');
    });
});
