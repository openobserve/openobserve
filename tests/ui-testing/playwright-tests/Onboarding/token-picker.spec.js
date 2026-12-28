const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { ensureEnabledIngestionToken, setIngestionTokenEnabled } = require('../../pages/iamPages/ingestionTokensPage.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');

test.describe('Code block token link opens the header token picker', () => {
    test.describe.configure({ mode: 'serial' });
    // Tokens have no DELETE route, so one fixed name is reused and re-enabled rather than one left per run.
    const tokenName = 'e2e_tp_picker';
    let tokenValue = '';

    test.beforeAll(async ({ request }) => {
        tokenValue = await ensureEnabledIngestionToken(request, tokenName, 'token picker e2e');
        expect(tokenValue).not.toBe('');
    });

    test.afterAll(async ({ request }) => {
        await setIngestionTokenEnabled(request, tokenName, false).catch(() => {});
    });

    test('switching the token updates name, mask and copied token without reload', {
        tag: ['@onboarding', '@ingestion', '@all', '@P1'],
    }, async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        const orgId = getOrgIdentifier();
        await navigateToBase(page);
        const pm = new PageManager(page);
        await pm.ingestionConfigPage.navigateToIntegration('/ingestion/custom/logs/curl', orgId);
        await pm.ingestionConfigPage.expectCodeBlockVisible('curl');

        const before = await pm.ingestionConfigPage.getTokenLinkText('curl');
        expect(before).toMatch(/^org token · /);
        const maskedBefore = await pm.ingestionConfigPage.getCodeBlockText('curl');

        let navigations = 0;
        page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) navigations += 1; });

        await pm.ingestionConfigPage.clickTokenLink('curl');
        await pm.ingestionConfigPage.expectTokenPickerOpen();
        await pm.ingestionConfigPage.chooseToken(tokenName);

        await expect.poll(() => pm.ingestionConfigPage.getTokenLinkText('curl')).toBe(`org token · ${tokenName}`);
        const maskedAfter = await pm.ingestionConfigPage.getCodeBlockText('curl');
        expect(maskedAfter).not.toBe(maskedBefore);
        expect(maskedAfter).toContain(tokenValue.slice(0, 4));
        expect(maskedAfter).not.toContain(tokenValue);

        await pm.ingestionConfigPage.clickCodeBlockCopyBtn('curl');
        await pm.ingestionConfigPage.expectToastText(`Copied with org token ${tokenName}`);
        expect(await pm.ingestionConfigPage.readClipboard()).toContain(tokenValue);
        expect(navigations).toBe(0);

        testLogger.info('Token picker verified');
    });
});
