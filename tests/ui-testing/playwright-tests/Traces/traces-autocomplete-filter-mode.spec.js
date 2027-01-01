/**
 * Traces filter editor: the filter assist's chain, values and AND/OR lead, as on the Logs filter.
 *
 * The assist opens its own lists with the first row highlighted, whatever ZO_EDITOR_SUGGEST_MODE is.
 */

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const { ingestTraces } = require('../utils/trace-ingestion.js');
const {
    EDITOR_HOSTS,
    openTracesStream,
    seedEditor,
    focusEditorAtEnd,
    editorText,
    waitForMenu,
    waitForMenuRow,
} = require('../utils/suggest-menu-helpers.js');

const HOST = EDITOR_HOSTS.traces;
const SERVICES = /^(api-gateway|order-service|payment-service|user-service|profile-service|auth-service)$/;

test.describe('Traces autocomplete in filter mode', () => {
    test.describe.configure({ mode: 'serial' });
    const orgName = process.env['ORGNAME'] || 'default';
    let ingested = false;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        if (!ingested) {
            const result = await ingestTraces(page, 10);
            expect(result.successful, 'traces ingested').toBeGreaterThan(0);
            ingested = true;
        }
        await openTracesStream(page, orgName);
    });

    test('a field and a space open the operators, not the field list', {
        tag: ['@all', '@autosuggestions', '@traces', '@filtermode'],
    }, async ({ page }) => {
        await seedEditor(page, HOST, 'service_name');
        await page.keyboard.type(' ');
        const menu = await waitForMenu(page);
        expect(menu.rows[0]).toBe('=');
        expect(menu.focused).toBe('=');
        expect(menu.rows).toContain('IS NOT NULL');
        for (const field of ['_timestamp', 'duration', 'span_status']) {
            expect(menu.rows, `field ${field} offered after a field`).not.toContain(field);
        }
    });

    test('field = typed right after the page loads offers the seen values and writes them quoted', {
        tag: ['@all', '@autosuggestions', '@traces', '@values'],
    }, async ({ page }) => {
        await focusEditorAtEnd(page, HOST);
        await page.keyboard.type('service_name = ', { delay: 10 });
        const menu = await waitForMenuRow(page, SERVICES, 10000);
        expect(menu, 'a service value in the first value menu').not.toBeNull();
        expect(menu.rows.filter((r) => SERVICES.test(r)).length).toBeGreaterThan(0);
        const picked = menu.focused;
        expect(picked, 'the first value is highlighted').toMatch(SERVICES);
        await page.keyboard.press('Enter');
        await expect.poll(() => editorText(page, HOST)).toBe(`service_name = '${picked}' `);
    });

    test('after a complete condition, AND and OR lead, AND highlighted', {
        tag: ['@all', '@autosuggestions', '@traces', '@lead'],
    }, async ({ page }) => {
        await seedEditor(page, HOST, "service_name = 'x'");
        await page.keyboard.type(' ');
        const menu = await waitForMenu(page);
        expect(menu.rows.slice(0, 2)).toEqual(['AND', 'OR']);
        expect(menu.focused).toBe('AND');
        expect(await editorText(page, HOST)).toBe("service_name = 'x' ");
    });

    test('a field after AND opens the operators too', {
        tag: ['@all', '@autosuggestions', '@traces', '@filtermode'],
    }, async ({ page }) => {
        await seedEditor(page, HOST, "service_name = 'x' AND span_status");
        await page.keyboard.type(' ');
        const menu = await waitForMenu(page);
        expect(menu.rows).toContain('=');
        expect(menu.rows).not.toContain('_timestamp');
    });
});
