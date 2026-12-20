const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const PageManager = require('../../pages/page-manager.js');
const testLogger = require('../utils/test-logger.js');
const { isCloudEnvironment } = require('../utils/cloud-auth.js');
const {
    createServiceAccountTracker,
    listServiceAccountEmails,
    statusAsServiceAccount,
} = require('../utils/service-account-api.js');

test.describe.configure({ mode: 'parallel' });

const DELETED_TOAST = 'Service account deleted successfully.';

test.describe("Service account remove access", () => {
    test.skip(isCloudEnvironment(), 'Service accounts tab not available on cloud UI');

    const accounts = createServiceAccountTracker();

    test.afterEach(async () => {
        await accounts.cleanup();
    });

    test("D1 delete removes the row, the API entry and the account's own access", async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        const { email, token } = await accounts.seed();
        expect(await statusAsServiceAccount(email, token)).toBe(200);

        await navigateToBase(page);
        const iam = new PageManager(page).iamPage;
        await iam.openServiceAccountRow(email);
        await iam.deletedServiceAccount(email);
        expect(await iam.confirmDeleteServiceAccount(email)).toBe(200);
        await iam.expectToast('success', DELETED_TOAST);

        await iam.verifyServiceAccountNotInList(email);
        expect(await listServiceAccountEmails()).not.toContain(email);
        await expect.poll(() => statusAsServiceAccount(email, token), { timeout: 10000 }).toBe(401);
    });

    test("D2 cancel keeps the account and its access", async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        const { email, token } = await accounts.seed();

        await navigateToBase(page);
        const iam = new PageManager(page).iamPage;
        await iam.openServiceAccountRow(email);
        const deletes = iam.trackDeleteRequests(email);
        await iam.deletedServiceAccount(email);
        await iam.cancelDeleteServiceAccount();

        await iam.verifyServiceAccountInList(email);
        await iam.expectNoToast(DELETED_TOAST);
        await expect.poll(() => deletes.count, { timeout: 2000 }).toBe(0);
        deletes.dispose();
        expect(await listServiceAccountEmails()).toContain(email);
        expect(await statusAsServiceAccount(email, token)).toBe(200);
    });

    test("D3 server error shows an error toast and keeps the row", async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        const { email, token } = await accounts.seed();

        await navigateToBase(page);
        const iam = new PageManager(page).iamPage;
        await iam.openServiceAccountRow(email);
        const failed = await iam.failDeleteRequests(email, 'forced failure');
        await iam.deletedServiceAccount(email);
        await iam.confirmDeleteServiceAccount(email);

        await iam.expectToast('error', 'forced failure');
        expect(failed.count).toBe(1);
        await iam.expectNoToast(DELETED_TOAST);
        await iam.verifyServiceAccountInList(email);
        expect(await listServiceAccountEmails()).toContain(email);
        expect(await statusAsServiceAccount(email, token)).toBe(200);
    });
});
