// ingestionTokensPage.js — Page object for IAM > Ingestion Tokens page.
// PR #11691: Org-level ingestion tokens (prefix o2oi_).
import { expect } from '@playwright/test';
import { openNavFlyoutChild } from '../commonActions.js';
import { getAuthHeaders, getOrgIdentifier } from '../../playwright-tests/utils/cloud-auth.js';

const tokensApiUrl = (path = '') => {
    const base = (process.env.ZO_BASE_URL || 'http://localhost:5080').replace(/\/+$/, '');
    return `${base}/api/${getOrgIdentifier()}/ingestion-tokens${path}`;
};

export async function setIngestionTokenEnabled(request, name, enabled) {
    return await request.patch(tokensApiUrl(`/${encodeURIComponent(name)}`), {
        headers: getAuthHeaders(),
        data: { enabled },
    });
}

/** Creates the org token `name`, or re-enables it when it already exists, and resolves to its value ('' when the answer carries none). */
export async function ensureEnabledIngestionToken(request, name, description) {
    const res = await request.post(tokensApiUrl(), { headers: getAuthHeaders(), data: { name, description } });
    if (res.ok()) return (await res.json())?.data?.token ?? '';
    const createBody = await res.text();
    expect(createBody, `create ${name} answered HTTP ${res.status()}`).toMatch(/already exists/);
    const enable = await setIngestionTokenEnabled(request, name, true);
    expect(enable.ok(), `re-enable ${name} answered HTTP ${enable.status()}`).toBeTruthy();
    const list = await request.get(tokensApiUrl(), { headers: getAuthHeaders() });
    expect(list.ok(), `list ingestion tokens answered HTTP ${list.status()}`).toBeTruthy();
    const tokens = (await list.json())?.data ?? [];
    return tokens.find((t) => t?.name === name)?.token ?? '';
}

export class IngestionTokensPage {
    constructor(page) {
        this.page = page;

        // ============================================================
        // IAM navigation
        // ============================================================
        this.ingestionTokensTab = page.locator('[data-test="iam-ingestion-tokens-tab"]');

        // ============================================================
        // Token list page
        // ============================================================
        this.titleHeading = page.locator('[data-test="ingestion-tokens-title-text"]');
        this.createTokenButton = page.locator('[data-test="add-ingestion-token"]');
        this.searchInput = page.locator('[data-test="ingestion-tokens-search-input-field"]');

        // ============================================================
        // Create Token dialog (ODialog — no custom data-test, uses ODialog built-ins)
        // ============================================================
        this.dialogPrimaryBtn = page.locator('[data-test="o-dialog-primary-btn"]');
        this.dialogSecondaryBtn = page.locator('[data-test="o-dialog-secondary-btn"]');
        this.dialogCloseBtn = page.locator('[data-test="o-dialog-close-btn"]');
        this.nameInputError = page.locator('[data-test="ingestion-token-name-input-error"]');

        // "Manage Tokens" entry point (rendered on the Ingestion page)
        this.manageTokensButton = page.getByRole('button', { name: /Manage Tokens/i });

        // ============================================================
        // Toast notifications (OToast)
        // ============================================================
        this.toastMessages = page.locator('[data-test="o-toast-message"]');

        // ============================================================
        // Per-row runtime factories — resolved by token name.
        // ============================================================
        this.tokenToggleByName = (name) =>
            page.locator(`[data-test="ingestion-token-${name}-toggle"]`);
        this.tokenCellByName = (name) =>
            page.locator(`[data-test="o2-table-row-${name}"]`);
        // OTable keys `o2-table-row-*` by index, so a token's row is found by its exact name cell.
        this.tokenRowByName = (name) =>
            page.locator('tbody [data-test^="o2-table-row-"]').filter({ has: page.getByText(name, { exact: true }) });
        this.revealToggleInRow = (name, column = 'token') =>
            this.tokenRowByName(name).locator(`[data-test="o2-table-cell-${column}"] [data-test="o-code-cell-reveal"]`);
        this.credentialCellInRow = (name, column) =>
            this.tokenRowByName(name).locator(`[data-test="o2-table-cell-${column}"]`);

        // ============================================================
        // Table
        // ============================================================
        this.tokenTable = page.locator('table');
        this.tokenTableRows = page.locator('table tbody tr');

        // ============================================================
        // Revealed token dialog
        // ============================================================
        // The <code> block now shows the ready-to-use "Basic base64(name:token)"
        // credential (not the raw token).
        this.revealedTokenCode = page.locator('[role="dialog"] code');
    }

    // ----- navigation -----

    async gotoIamPage() {
        await openNavFlyoutChild(this.page, 'iam');
    }

    async gotoIngestionTokensTab() {
        await this.ingestionTokensTab.click();
        await this.titleHeading.waitFor({ state: 'visible', timeout: 10000 });
    }

    async clickManageTokens() {
        await this.manageTokensButton.click();
    }

    // ----- create token -----

    async clickCreateToken() {
        await this.createTokenButton.click();
    }

    async fillTokenName(name) {
        // Migration: the label now uses the `required` prop (the `*` is
        // aria-hidden), so the input's accessible name is "Name" not "Name *".
        // Target it by data-test instead of role-name.
        await this.page.locator('[data-test="ingestion-token-name-input"] input').fill(name);
    }

    async fillTokenDescription(desc) {
        await this.page.locator('[data-test="ingestion-token-description-input"] input').fill(desc);
    }

    async clickCreate() {
        await this.dialogPrimaryBtn.click();
    }

    async clickCancel() {
        await this.dialogSecondaryBtn.click();
    }

    // ----- revealed token dialog -----

    async closeRevealedDialog() {
        // Click the "Close" button in the currently open dialog.
        // ODialog renders a secondary button labelled "Close" via :secondary-button-label.
        // Scope by the visible dialog heading to avoid stale dialogs.
        const dialog = this.page.locator('[role="dialog"]').last();
        await dialog.locator('button[data-test="o-dialog-secondary-btn"]').click();
        await this.page.waitForTimeout(500);
    }

    // Copies the ready-to-use "Basic base64(name:token)" credential (primary btn).
    async clickCopyToken() {
        await this.page
            .getByRole('button', { name: 'Copy Authorization header' })
            .click();
    }

    // Copies the raw o2oi_ token (secondary btn).
    async clickCopyRawToken() {
        await this.page.getByRole('button', { name: 'Copy raw token' }).click();
    }

    // ----- toggle -----

    async toggleToken(name) {
        const toggle = this.tokenToggleByName(name);
        // Token list loads async after reload and is client-paginated (20/page); re-apply the name filter until the row surfaces so a slow list load or search re-mount can't leave the toggle off-page.
        await expect.poll(async () => {
            await this.searchInput.fill(name);
            return await toggle.isVisible().catch(() => false);
        }, { timeout: 20000, intervals: [500, 1000, 1500, 2000, 3000] }).toBe(true);
        await toggle.click();
    }

    // ----- assertions -----

    async verifySuccessMessage(expectedMessage) {
        await expect
            .poll(async () => {
                const texts = await this.toastMessages.allTextContents();
                return texts.some((text) => text.includes(expectedMessage));
            }, { timeout: 15000 })
            .toBe(true);
    }

    async verifyTokenExists(name) {
        await expect(this.tokenToggleByName(name)).toBeVisible({ timeout: 10000 });
    }

    async verifyTokenNotExists(name) {
        await expect(this.tokenToggleByName(name)).not.toBeVisible({ timeout: 5000 });
    }

    async verifyTitleVisible() {
        await expect(this.titleHeading).toBeVisible({ timeout: 10000 });
    }

    async createTokenViaApi(name, { splunkToken = false } = {}) {
        const response = await this.page.request.post(tokensApiUrl(), {
            headers: getAuthHeaders(),
            data: { name, description: 'masking regression', splunk_token: splunkToken },
        });
        expect(response.status(), await response.text()).toBe(200);
        return (await response.json()).data;
    }

    // There is no token delete API; disabling keeps a leftover row from authenticating anything.
    async disableTokenViaApi(name) {
        return await setIngestionTokenEnabled(this.page.request, name, false);
    }

    async expectRowMasked(name, credential) {
        const row = this.tokenRowByName(name);
        await expect(row).toBeVisible({ timeout: 15000 });
        await expect(row).toContainText('Basic ••••••••••••');
        await expect(row).not.toContainText(credential);
    }

    async toggleAuthorizationReveal(name) {
        await this.revealToggleInRow(name, 'token').click();
    }

    async toggleSplunkReveal(name) {
        await this.revealToggleInRow(name, 'splunk_token').click();
    }

    async expectSplunkMasked(name, splunkToken) {
        const cell = this.credentialCellInRow(name, 'splunk_token');
        await expect(cell).toContainText('••••••••••••');
        await expect(cell).not.toContainText(splunkToken);
    }

    async expectSplunkRevealed(name, splunkToken) {
        await expect(this.credentialCellInRow(name, 'splunk_token')).toContainText(splunkToken);
    }
}
