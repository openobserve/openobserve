const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const { request: pwRequest } = require('@playwright/test');
const PageManager = require('../../pages/page-manager.js');
const testLogger = require('../utils/test-logger.js');
const { getAuthHeaders, getOrgIdentifier, isCloudEnvironment } = require('../utils/cloud-auth.js');

test.describe.configure({ mode: 'serial' });

const apiBase = () => `${process.env.ZO_BASE_URL.replace(/\/$/, '')}/api/${getOrgIdentifier()}`;
const uniqueEmail = () => `sa_rm_${Date.now()}x${Math.floor(Math.random() * 100000)}@sa.internal`;

test.describe("Service account remove access", () => {
    test.skip(isCloudEnvironment(), 'Service accounts tab not available on cloud UI');

    let created = [];

    const createViaApi = async (page) => {
        const email = uniqueEmail();
        const resp = await page.request.post(`${apiBase()}/service_accounts`, {
            headers: getAuthHeaders(),
            data: { email, first_name: 'Remove', last_name: 'Access' },
        });
        expect(resp.status()).toBe(200);
        created.push(email);
        return { email, token: (await resp.json()).token };
    };

    const listEmails = async (page) => {
        const resp = await page.request.get(`${apiBase()}/service_accounts`, { headers: getAuthHeaders() });
        expect(resp.status()).toBe(200);
        return ((await resp.json()).data ?? []).map((a) => a.email);
    };

    // Basic auth with the account's own token and no session cookie, so a 401 reflects the account itself.
    const statusAs = async (email, token) => {
        const ctx = await pwRequest.newContext({
            extraHTTPHeaders: { Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}` },
        });
        try {
            return (await ctx.get(`${apiBase()}/users`)).status();
        } finally {
            await ctx.dispose();
        }
    };

    const openRow = async (page, email) => {
        await navigateToBase(page);
        const pm = new PageManager(page);
        await pm.iamPage.gotoIamPage();
        await pm.iamPage.iamPageServiceAccountsTab();
        await pm.iamPage.searchServiceAccount(email);
        await pm.iamPage.verifyServiceAccountInList(email);
        return pm.iamPage;
    };

    const deleteDialogOk = (page) =>
        page.locator('[data-test="service-accounts-list-delete-dialog"] [data-test="o-dialog-primary-btn"]');
    const deleteDialogCancel = (page) =>
        page.locator('[data-test="service-accounts-list-delete-dialog"] [data-test="o-dialog-secondary-btn"]');

    const expectToast = (page, variant, text) =>
        expect(
            page.locator(`[data-test-variant="${variant}"] [data-test="o-toast-message"]`).filter({ hasText: text })
        ).toBeVisible({ timeout: 15000 });

    test.afterEach(async ({ page }) => {
        for (const email of [...created].reverse()) {
            await page.request
                .delete(`${apiBase()}/service_accounts/${email}`, { headers: getAuthHeaders() })
                .catch(() => {});
        }
        created = [];
    });

    test("D1 delete removes the row, the API entry and the account's own access", async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        const { email, token } = await createViaApi(page);
        expect(await statusAs(email, token)).toBe(200);

        const iam = await openRow(page, email);
        await iam.deletedServiceAccount(email);
        const deleteResp = page.waitForResponse(
            (r) => r.request().method() === 'DELETE' && r.url().includes(`/service_accounts/${email}`)
        );
        await deleteDialogOk(page).click();
        expect((await deleteResp).status()).toBe(200);
        await expectToast(page, 'success', 'Service account deleted successfully.');

        await iam.verifyServiceAccountNotInList(email);
        expect(await listEmails(page)).not.toContain(email);
        expect(await statusAs(email, token)).toBe(401);
    });

    test("D2 cancel keeps the account and its access", async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        const { email, token } = await createViaApi(page);

        let deleteCalls = 0;
        page.on('request', (r) => {
            if (r.method() === 'DELETE' && r.url().includes(`/service_accounts/${email}`)) deleteCalls++;
        });
        const iam = await openRow(page, email);
        await iam.deletedServiceAccount(email);
        await expect(deleteDialogOk(page)).toBeVisible();
        await deleteDialogCancel(page).click();
        await expect(deleteDialogOk(page)).toBeHidden();

        await iam.verifyServiceAccountInList(email);
        await expect(page.locator('[data-test="o-toast-message"]')).toHaveCount(0);
        expect(deleteCalls).toBe(0);
        expect(await listEmails(page)).toContain(email);
        expect(await statusAs(email, token)).toBe(200);
    });

    test("D3 server error shows an error toast and keeps the row", async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        const { email, token } = await createViaApi(page);

        const iam = await openRow(page, email);
        let deleteCalls = 0;
        await page.route(`**/service_accounts/${email}`, (route) => {
            if (route.request().method() !== 'DELETE') return route.continue();
            deleteCalls++;
            return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'forced failure' }) });
        });
        await iam.deletedServiceAccount(email);
        await deleteDialogOk(page).click();

        await expectToast(page, 'error', 'forced failure');
        expect(deleteCalls).toBe(1);
        await expect(page.locator('[data-test-variant="success"]')).toHaveCount(0);
        await iam.verifyServiceAccountInList(email);
        expect(await listEmails(page)).toContain(email);
        expect(await statusAs(email, token)).toBe(200);
    });
});
