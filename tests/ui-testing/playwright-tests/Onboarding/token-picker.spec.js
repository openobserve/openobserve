const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { getAuthHeaders, getOrgIdentifier } = require('../utils/cloud-auth.js');

const baseUrl = () => process.env.ZO_BASE_URL.replace(/\/$/, '');

test.describe('Code block token link opens the header token picker', () => {
    test.describe.configure({ mode: 'serial' });
    // Tokens have no DELETE route, so one fixed name is reused and re-enabled rather than one left per run.
    const tokenName = 'e2e_tp_picker';
    let tokenValue = '';

    test.beforeAll(async ({ request }) => {
        const orgId = getOrgIdentifier();
        const tokensUrl = `${baseUrl()}/api/${orgId}/ingestion-tokens`;
        const res = await request.post(tokensUrl, {
            headers: getAuthHeaders(),
            data: { name: tokenName, description: 'token picker e2e' },
        });
        if (res.ok()) {
            tokenValue = (await res.json())?.data?.token ?? '';
        } else {
            const createBody = await res.text();
            expect(createBody, `create ${tokenName} answered HTTP ${res.status()}`).toMatch(/already exists/);
            const enable = await request.patch(`${tokensUrl}/${encodeURIComponent(tokenName)}`, {
                headers: getAuthHeaders(),
                data: { enabled: true },
            });
            expect(enable.ok(), `re-enable ${tokenName} answered HTTP ${enable.status()}`).toBeTruthy();
            const list = await request.get(tokensUrl, { headers: getAuthHeaders() });
            expect(list.ok(), `list ingestion tokens answered HTTP ${list.status()}`).toBeTruthy();
            const tokens = (await list.json())?.data ?? [];
            tokenValue = tokens.find((t) => t?.name === tokenName)?.token ?? '';
        }
        expect(tokenValue).not.toBe('');
    });

    test.afterAll(async ({ request }) => {
        const orgId = getOrgIdentifier();
        await request.patch(`${baseUrl()}/api/${orgId}/ingestion-tokens/${encodeURIComponent(tokenName)}`, {
            headers: getAuthHeaders(),
            data: { enabled: false },
        }).catch(() => {});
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
