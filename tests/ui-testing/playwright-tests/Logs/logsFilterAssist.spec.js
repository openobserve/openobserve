// Logs filter typed in the query editor: the filter assist's lists, tick lists for IN, and the tidy-up before a run.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { ingestRows, waitForSearchable, deleteStreamOrFail } = require('../utils/auto-run-helpers.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');
const { uniqueSuffix } = require('../utils/unique-suffix.js');
const { EDITOR_HOSTS, editorText, menuState, waitForMenu } = require('../utils/suggest-menu-helpers.js');

const ORG = getOrgIdentifier() || 'default';
const HOST = EDITOR_HOSTS.logs;
// Recent rows, so the values lookup over the last hour sees every one of them.
const ROWS = Array.from({ length: 30 }, (_, i) => ({
    _timestamp: Date.now() * 1000 - 60e6 - i * 10e6,
    code: i % 5 === 0 ? 500 : i % 5 === 1 ? 503 : 200,
    level: i % 3 === 0 ? 'error' : 'info',
}));

/** Moves the highlight down the open list until `label` is highlighted; a closed list would move the caret instead. */
async function highlight(page, label) {
    await expect.poll(async () => (await menuState(page)).rows, { timeout: 10000 }).toContain(label);
    for (let i = 0; i < 12; i++) {
        if ((await menuState(page)).focused === label) return;
        await page.keyboard.press('ArrowDown');
    }
    expect((await menuState(page)).focused, `${label} highlighted`).toBe(label);
}

/** Waits for the open list to highlight `label`. */
async function expectHighlighted(page, label) {
    await expect.poll(async () => (await menuState(page)).focused, { timeout: 10000 }).toBe(label);
}

test.describe('Logs filter assist', () => {
    let STREAM;
    let pm;

    test.beforeAll(async ({ request }, workerInfo) => {
        STREAM = `e2e_filter_assist_w${workerInfo.workerIndex}_${uniqueSuffix()}`;
        await ingestRows(request, ORG, STREAM, ROWS);
        await waitForSearchable(request, ORG, STREAM, ROWS.length);
    });

    test.afterAll(async ({ request }) => {
        await deleteStreamOrFail(request, ORG, STREAM);
    });

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        await pm.logsPage.openLogsWithParams(STREAM, { period: '1h', sql_mode: 'false', quick_mode: 'false' });
        await pm.logsPage.waitForStreamFieldsLoaded('code');
        await pm.logsPage.runQueryAndWaitForResults();
        await pm.logsPage.seedQueryEditorForTyping('');
    });

    test.afterEach(async ({}, testInfo) => {
        testLogger.testEnd(testInfo.title, testInfo.status);
    });

    test('Enter walks a field, an operator and a value, then AND is highlighted', {
        tag: ['@all', '@logs', '@filterAssist', '@P0'],
    }, async ({ page }) => {
        await page.keyboard.type('lev', { delay: 60 });
        await expectHighlighted(page, 'level');
        await page.keyboard.press('Enter');

        await expectHighlighted(page, '=');
        await page.keyboard.press('Enter');

        await expect.poll(async () => (await menuState(page)).rows).toEqual(expect.arrayContaining(['error', 'info']));
        await page.keyboard.type('err', { delay: 60 });
        await expectHighlighted(page, 'error');
        await page.keyboard.press('Enter');

        const joins = await waitForMenu(page);
        expect(joins.rows.slice(0, 2)).toEqual(['AND', 'OR']);
        expect(joins.focused).toBe('AND');
        expect(await editorText(page, HOST)).toBe("level = 'error' ");
    });

    test('an IN list ticks values with Enter, Tab closes it, and the search runs code IN (500, 503)', {
        tag: ['@all', '@logs', '@filterAssist', '@P1'],
    }, async ({ page }) => {
        const sqls = pm.logsPage.trackResultSearchSql();
        await page.keyboard.type('code ', { delay: 60 });
        await expectHighlighted(page, '=');
        await highlight(page, 'IN');
        await page.keyboard.press('Enter');

        await expect.poll(async () => (await menuState(page)).rows).toEqual(expect.arrayContaining(['500', '503']));
        await highlight(page, '500');
        await page.keyboard.press('Enter');
        await expect.poll(() => editorText(page, HOST)).toBe('code IN (500, ) ');
        await highlight(page, '503');
        await page.keyboard.press('Enter');
        await expect.poll(() => editorText(page, HOST)).toBe('code IN (500, 503, ) ');
        await page.keyboard.press('Tab');
        await expect.poll(() => editorText(page, HOST)).toBe('code IN (500, 503) ');

        expect(await pm.logsPage.runQueryAndReadHitsCount()).toBe(ROWS.filter((r) => r.code !== 200).length);
        expect(sqls.at(-1)).toMatch(/code IN \(500, 503\)/);
    });

    test('a tick list the caret leaves loses its trailing comma, and Run drops a dangling AND', {
        tag: ['@all', '@logs', '@filterAssist', '@P1'],
    }, async ({ page }) => {
        const sqls = pm.logsPage.trackResultSearchSql();
        await page.keyboard.type('code ', { delay: 60 });
        await highlight(page, 'IN');
        await page.keyboard.press('Enter');
        await highlight(page, '500');
        await page.keyboard.press('Enter');
        await expect.poll(() => editorText(page, HOST)).toBe('code IN (500, ) ');

        await page.keyboard.press('End');
        await expect.poll(() => editorText(page, HOST)).toBe('code IN (500) ');
        await page.keyboard.type('AND', { delay: 60 });
        await expect.poll(() => editorText(page, HOST)).toBe('code IN (500) AND');

        expect(await pm.logsPage.runQueryAndReadHitsCount()).toBe(ROWS.filter((r) => r.code === 500).length);
        expect(sqls.at(-1)).toMatch(/code IN \(500\)/);
        expect(sqls.at(-1)).not.toMatch(/\bAND\s*$/i);
        expect((await editorText(page, HOST)).trim()).toBe('code IN (500)');
    });
});
