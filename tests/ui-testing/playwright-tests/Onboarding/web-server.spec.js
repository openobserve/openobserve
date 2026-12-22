const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const { getAuthHeaders } = require('../utils/cloud-auth.js');
const { withFreshOrg } = require('../utils/first-event-helpers.js');
const { ingestBase } = require('../utils/ingest-url.js');

const baseUrl = () => process.env.ZO_BASE_URL.replace(/\/$/, '');
const ingestionBase = () => (process.env.INGESTION_URL || process.env.ZO_BASE_URL).replace(/\/$/, '');

// Every credential the guide could substitute: each enabled ingestion token and the org passcode.
async function orgSecrets(request, orgId) {
    const headers = getAuthHeaders();
    const secrets = [];
    const tokens = await request.get(`${baseUrl()}/api/${orgId}/ingestion-tokens`, { headers });
    if (tokens.ok()) {
        const body = await tokens.json();
        const list = Array.isArray(body) ? body : body.data ?? [];
        for (const t of list) if (t.enabled && t.token) secrets.push(t.token);
    }
    const passcode = await request.get(`${baseUrl()}/api/${orgId}/passcode`, { headers });
    if (passcode.ok()) {
        const value = (await passcode.json())?.data?.passcode;
        if (value) secrets.push(value);
    }
    return secrets;
}

const SERVERS = [
    { server: 'nginx', label: 'nginx', install: true },
    { server: 'apache', label: 'Apache', install: true },
    { server: 'iis', label: 'IIS', install: false },
];

test.describe('Web server guides', () => {
    test.describe.configure({ mode: 'serial' });

    for (const { server, label, install } of SERVERS) {
        test(`${label} shows the Fluent Bit config with the bar waiting on the ${server} stream`, {
            tag: ['@onboarding', '@ingestion', '@all', '@P1'],
        }, async ({ page, request }, testInfo) => {
            testLogger.testStart(testInfo.title, testInfo.file);
            await navigateToBase(page);
            await withFreshOrg(page, `ws_${server}`, async (orgId) => {
                await page.goto(`${baseUrl()}/web/ingestion/servers/${server}?org_identifier=${orgId}`);

                const pre = page.locator(`[data-test="ingestion-${server}-config-code-block-pre"]`);
                await expect(pre).toBeVisible({ timeout: 20000 });
                const shown = (await pre.textContent()) ?? '';
                expect(shown).toContain('[INPUT]');
                expect(shown).toContain('Name              tail');
                expect(shown).toContain(`URI               /api/${orgId}/${server}/_json`);
                expect(shown).toContain('HTTP_Passwd');
                expect(shown).toContain('•');
                expect(shown).not.toContain('Access Key');
                await expect(page.locator(`[data-test="ingestion-${server}-config-code-block-token-link"]`)).toContainText('org token');
                await expect(page.locator(`[data-test="ingestion-${server}-install-code-block"]`)).toHaveCount(install ? 1 : 0);

                const bar = page.locator('[data-test="first-event-status"]');
                await expect(bar).toHaveCount(1);
                await expect(bar).toHaveAttribute('data-state', 'waiting');
                // a stream left by an earlier run turns the wording to new data since the watch start
                await expect(bar).toContainText(new RegExp(`Waiting for (logs|new data) in ${server}`));
                await expect(page.locator('[data-test="first-event-status-troubleshoot-btn"]')).toBeVisible();

                await page.locator(`[data-test="ingestion-${server}-config-code-block-copy-btn"]`).click();
                const copied = await page.evaluate(() => navigator.clipboard.readText());
                expect(copied).not.toContain('•');
                expect(copied).toContain(`URI               /api/${orgId}/${server}/_json`);
                const secrets = await orgSecrets(request, orgId);
                expect(secrets.length).toBeGreaterThan(0);
                expect(secrets.some((secret) => copied.includes(`HTTP_Passwd       ${secret}`))).toBe(true);
            });
            testLogger.info('Web server guide verified', { server });
        });
    }

    test('the nginx bar turns green when a record reaches the nginx stream', {
        tag: ['@onboarding', '@ingestion', '@all', '@P1'],
    }, async ({ page, request }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        await withFreshOrg(page, 'ws_green', async (orgId) => {
            await page.goto(`${baseUrl()}/web/ingestion/servers/nginx?org_identifier=${orgId}`);
            const bar = page.locator('[data-test="first-event-status"]');
            await expect(bar).toHaveAttribute('data-state', 'waiting', { timeout: 20000 });
            const res = await request.post(`${ingestBase(ingestionBase())}/api/${orgId}/nginx/_json`, {
                headers: getAuthHeaders(),
                data: [{ log: `GET /health 200 e2e-${Date.now()}` }],
            });
            expect(res.ok()).toBeTruthy();
            await expect(bar).toHaveAttribute('data-state', 'received', { timeout: 15000 });
        });
    });
});
