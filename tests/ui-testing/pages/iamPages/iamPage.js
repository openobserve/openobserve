// iamPage.js
import { expect } from '@playwright/test';
import { openNavFlyoutChild } from '../commonActions.js';


export class IamPage {
    constructor(page) {
        this.page = page;

        // ============================================================
        // IAM navigation locators
        // ============================================================
        this.serviceAccountsTab = page.locator('[data-test="iam-service-accounts-tab"]');

        // Org switcher (navbar trigger + popover rows matched by data-test-org-identifier)
        this.orgSelect = page.locator('[data-test="navbar-organizations-select"]');
        this.orgSelectDefaultOption = page.locator('[data-test="organization-menu-item-label-item-label"][data-test-org-identifier="default"]');
        this.orgSelectMultiOption = page.locator('[data-test="organization-menu-item-label-item-label"][data-test-org-identifier="defaulttestmulti"]');
        this.orgMenuList = page.locator('[data-test="organization-menu-list"]');
        this.orgMenuCreateButton = page.locator('[data-test="organization-menu-create-btn"]');

        // Add / Update service account ODrawer (carries the dialog title)
        this.addServiceAccountDialog = page.locator('[data-test="add-service-account-dialog"]');

        // ============================================================
        // Service Account list / dialog locators
        // ============================================================
        // After ODialog migration, ServiceAccountsList delete/refresh dialogs
        // use ODialog's built-in primary/secondary buttons. Only one dialog is
        // open at a time, so we target by the common slug rather than the
        // (different) parent slugs of delete vs. refresh dialogs.
        this.addServiceAccountButton = page.locator('[data-test="service-accounts-add-btn"]');
        // Service accounts list client-side search (OInput → auto-derived `-field`).
        this.serviceAccountSearchInput = page.locator('[data-test="iam-service-accounts-search-input-field"]');
        // Service accounts are created from a NAME (lowercase slug); the UI
        // synthesizes the identifier as `<name>.<org>@sa.internal`
        // (see AddServiceAccount.schema.ts).
        this.nameInput = page.locator('[data-test="iam-add-service-account-name-input-field"]');
        this.nameInputError = page.locator('[data-test="iam-add-service-account-name-input-error"]');
        this.descriptionInput = page.locator('[data-test="iam-add-service-account-description-input-field"]');
        // Add/Edit service account dialog footer uses ODialog's built-in
        // primary/secondary buttons; scope to the dialog to avoid colliding
        // with other dialogs' generic o-dialog-*-btn slugs.
        this.saveButton = page.locator('[data-test="add-service-account-dialog"] [data-test="o-dialog-primary-btn"]');
        this.cancelButton = page.locator('[data-test="add-service-account-dialog"] [data-test="o-dialog-secondary-btn"]');

        // Service accounts list tab (for readiness waits)
        this.serviceAccountsTab = page.locator('[data-test="iam-service-accounts-tab"]');

        // Token reveal screen (post-creation): credential snippet + grant nudge
        this.tokenStep1 = page.locator('[data-test="service-accounts-token-step-1"]');
        this.tokenAddToRoleLink = page.locator('[data-test="service-accounts-list-token-add-to-role"]');
        this.tokenAddToGroupLink = page.locator('[data-test="service-accounts-list-token-add-to-group"]');
        this.tokenDoneButton = page.locator('[data-test="service-accounts-token-done-btn"]');

        // Token dialog (post-creation popup with tabs for curl/header/env)
        this.tokenDialog = page.locator('[data-test="service-accounts-list-token-dialog"]');
        this.tokenCopyButton = page.locator('[data-test="service-accounts-list-token-copy-btn"]');
        this.tokenTabCurl = this.tokenDialog.locator('[data-test="o-tab"]', { hasText: 'cURL' });
        this.tokenTabHeader = this.tokenDialog.locator('[data-test="o-tab"]', { hasText: 'Header' });
        this.tokenTabEnv = this.tokenDialog.locator('[data-test="o-tab"]', { hasText: 'Environment Variable' });
        this.tokenDialogCloseButton = this.tokenDialog.locator('[data-test="o-dialog-close-btn"]');

        // Confirmation dialog (delete + refresh share the same ODialog primary / secondary buttons)
        this.confirmOkButton = page.locator('[data-test="o-dialog-primary-btn"]');
        this.confirmCancelButton = page.locator('[data-test="o-dialog-secondary-btn"]');
        this.deleteDialogOkButton = page.locator('[data-test="service-accounts-list-delete-dialog"] [data-test="o-dialog-primary-btn"]');
        this.deleteDialogCancelButton = page.locator('[data-test="service-accounts-list-delete-dialog"] [data-test="o-dialog-secondary-btn"]');

        // System SRE Agent row markers (used for SRE Agent System Account Protection test)
        this.systemAccountLabel = page.locator('[data-test="service-accounts-system-account-label"]');
        this.systemManagedBadge = page.locator('[data-test="service-accounts-system-managed-badge"]');

        // Column headers (new identifier + created columns)
        this.identifierColumnHeader = page.locator('[data-test="o2-table-header-email"]');
        this.createdColumnHeader = page.locator('[data-test="o2-table-header-created_at"]');
        this.createdByColumnHeader = page.locator('[data-test="o2-table-header-created_by"]');

        // Toast notifications (OToast renders [data-test="o-toast-<variant>"] with
        // [data-test="o-toast-message"] inside).
        this.toastMessages = page.locator('[data-test="o-toast-message"]');

        // ============================================================
        // Selection gutter (OTable select cell / select-all)
        // ============================================================
        this.selectAllHeaderCell   = page.locator('th[data-test="o2-table-th-select"]');
        this.selectAllCheckboxBtn  = page.locator('[data-test="o2-table-select-all"] button[role="checkbox"]');
        this.deleteSelectedBtn     = page.locator('[data-test="service-accounts-list-delete-accounts-btn"]');

        // ============================================================
        // Per-email runtime factories. Walks from the email-cell up to the
        // ancestor row, then drills back down to the action buttons that
        // share the row scope.
        // ============================================================
        this.emailCellByEmail = (emailName) =>
            page.locator(`[data-test="service-accounts-email-${emailName}"]`);
        this.rowByEmail = (emailName) =>
            this.emailCellByEmail(emailName).locator(
                "xpath=ancestor::*[starts-with(@data-test,'o2-table-row-')]"
            );
        this.deleteButtonByEmail = (emailName) =>
            this.rowByEmail(emailName).locator('[data-test="service-accounts-delete"]');
        this.refreshButtonByEmail = (emailName) =>
            this.rowByEmail(emailName).locator('[data-test="service-accounts-refresh"]');
        this.updateButtonByEmail = (emailName) =>
            this.rowByEmail(emailName).locator('[data-test="service-accounts-edit"]');
        this.selectCellByEmail = (emailName) =>
            this.rowByEmail(emailName).locator('td[data-test="o2-table-select-cell"]');
        this.checkboxByEmail = (emailName) =>
            this.selectCellByEmail(emailName).locator('button[role="checkbox"]');

        // System account row (resolved via the static system-account label).
        this.systemAccountRow = this.systemAccountLabel.locator(
            "xpath=ancestor::*[starts-with(@data-test,'o2-table-row-')]"
        );
        this.systemRowDeleteButton = this.systemAccountRow.locator('[data-test="service-accounts-delete"]');
        this.systemRowUpdateButton = this.systemAccountRow.locator('[data-test="service-accounts-edit"]');
        this.systemRowSelectCell = this.systemAccountRow.locator('td[data-test="o2-table-select-cell"]');
        this.systemRowCheckbox = this.systemRowSelectCell.locator('button[role="checkbox"]');
    }

    // The unauthenticated /config is what the store's zoConfig.build_type is loaded from.
    async detectBuildType() {
        const base = (process.env.ZO_BASE_URL || 'http://localhost:5080').replace(/\/+$/, '');
        const response = await this.page.request.get(`${base}/config`);
        return (await response.json()).build_type;
    }

    async gotoIamPage() {
        await openNavFlyoutChild(this.page, 'iam');
        // An org switch issued before this navigation commits reuses the old path and cancels it.
        await expect(this.page).toHaveURL(/\/iam/, { timeout: 15000 });
    }


    async iamPageDefaultOrg() {
        await this.orgSelect.click();
        await this.orgSelectDefaultOption.first().click();
    }

    async iamPageDefaultMultiOrg() {
        await this.orgSelect.click();
        await this.orgSelectMultiOption.first().click();
    }

    async favoriteOrg(identifier) {
        await this.orgSelect.click();
        const star = this.page.locator(`[data-test="organization-menu-item-favorite"][data-test-org-identifier="${identifier}"]`);
        await this.page.locator(`[data-test="organization-menu-item-label-item-label"][data-test-org-identifier="${identifier}"]`).hover();
        if ((await star.getAttribute('aria-pressed')) !== 'true') await star.click();
        await expect(star).toHaveAttribute('aria-pressed', 'true');
    }

    async openSwitcherWithShortcut() {
        await this.page.evaluate(() => document.activeElement?.blur());
        await this.page.keyboard.press('g');
        await this.page.keyboard.press('o');
        await expect(this.orgMenuList).toBeVisible();
    }

    async openCreateFromSwitcher() {
        await this.orgSelect.click();
        await this.orgMenuCreateButton.click();
        await expect(this.page).toHaveURL(/\/iam\/organizations/, { timeout: 15000 });
    }

    async iamPageURLValidation() {
        // TODO: Fix this test
        // await expect(this.page).not.toHaveURL(/default/);
    }

    async iamURLValidation() {

        await expect(this.page).toHaveURL(/iam/);

    }


    async iamPageServiceAccountsTab() {

        await this.serviceAccountsTab.click();

    }

    async iamPageAddServiceAccount() {

        await this.addServiceAccountButton.click();

    }


    async iamPageAddServiceAccountNameValidation() {

        await this.saveButton.click();

        // OInput error message renders with data-test="<parent>-error".
        // An empty name fails the slug rule (serviceAccounts.nameInvalid);
        // the trailing char count is org-dependent, so match the fixed prefix.
        await expect(this.nameInputError).toBeVisible({ timeout: 10000 });
        await expect(this.nameInputError).toContainText('Use lowercase letters, numbers and hyphens');


    }

    async enterNameServiceAccount(name) {

        await this.nameInput.click();
        await this.nameInput.fill(name);

    }

    /**
     * The identifier the UI synthesizes for a service account name:
     * `<name>.<org>@sa.internal` (lowercased) — this is what list rows and
     * API endpoints are keyed by.
     */
    serviceAccountEmailFor(name) {
        const orgName = process.env.ORGNAME || 'default';
        return `${name}.${orgName}@sa.internal`.toLowerCase();
    }

    async enterFirstLastNameServiceAccount() {


        await this.descriptionInput.click();
        await this.descriptionInput.fill('Test');

    }

    async clickCancelServiceAccount() {

        await this.cancelButton.click();


    }

    async clickSaveServiceAccount() {
        await this.saveButton.click();
    }


    async verifySuccessMessage(expectedMessage) {
        // OToast renders [data-test="o-toast-<variant>"] with a child
        // [data-test="o-toast-message"]. Multiple toasts can stack briefly;
        // poll for the expected message to appear among the rendered toast
        // messages (data-test selector only, no filter({ hasText })).
        await expect
            .poll(async () => (await this.toastMessages.allTextContents()).some((text) => text.includes(expectedMessage)),
                { timeout: 15000 }
            )
            .toBe(true);
    }

    async validateServiceAccountToken() {

        await expect(this.tokenDialog).toBeVisible();
        // Token reveal dialog title (serviceAccounts.tokenReveal.step1Title)
        await expect(this.tokenDialog).toContainText('Copy your token');

    }

    /**
     * Assert the post-creation token reveal dialog has closed.
     */
    async verifyTokenDialogClosed() {
        await expect(this.tokenDialog).toBeHidden({ timeout: 10000 });
    }

    /**
     * Assert the Add/Update service account drawer has closed (e.g. after Cancel).
     */
    async verifyServiceAccountDrawerClosed() {
        await expect(this.addServiceAccountDialog).toBeHidden({ timeout: 10000 });
    }

    /**
     * Filter the service accounts list by the given text (client-side global filter).
     */
    async searchServiceAccount(text) {
        await this.serviceAccountSearchInput.waitFor({ state: 'visible', timeout: 15000 });
        await this.serviceAccountSearchInput.click();
        await this.serviceAccountSearchInput.fill(text);
    }

    /**
     * Assert a service account row (keyed by its synthesized email) is present.
     */
    async verifyServiceAccountInList(emailName) {
        await expect(this.emailCellByEmail(emailName).first()).toBeVisible({ timeout: 15000 });
    }

    /**
     * Assert a service account row (keyed by its synthesized email) is absent.
     */
    async verifyServiceAccountNotInList(emailName) {
        await expect(this.emailCellByEmail(emailName)).toHaveCount(0, { timeout: 15000 });
    }

    async waitResEmailServiceAccount(emailName) {
        const orgName = process.env.ORGNAME || 'default';
        await this.page.waitForResponse(
            (response) =>
                response.url().includes(`/api/${orgName}/service_accounts/${emailName}`) && response.status() === 200
        );

    }

    async clickCopyToken() {

        // ODialog renders via reka-ui's DialogPortal, so scope by the token
        // dialog's own data-test attribute instead.
        await this.tokenCopyButton.click();

    }

    /**
     * Copies the raw service-account token from the reveal dialog and returns it,
     * stripping any "Basic " prefix. Mirrors the clipboard read used in
     * Streams/ingestionTokens.spec.js (the reveal dialog's copy button writes
     * the raw `serviceToken`, not the Basic credential).
     */
    async captureServiceAccountToken() {
        await this.page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
        await this.clickCopyToken();
        const token = await this.page.evaluate(() => navigator.clipboard.readText());
        return (token || '').replace(/^Basic\s+/i, '');
    }



    async clickServiceAccountPopUpClosed() {

        // The post-creation token popup is an ODialog. Close it via the
        // built-in × button scoped to the token dialog instance.
        await this.tokenDialogCloseButton.click();

    }

    async reloadServiceAccountPage(emailName) {
        await this.page.reload();
        // Avoid waitForLoadState('networkidle') — deployed envs continuously poll
        // RUM/analytics so the network never idles. Use a known element instead.
        await this.serviceAccountsTab.waitFor({ state: 'visible', timeout: 10000 });
    }

    /**
     * Full create flow for one service account (no navigation — caller must
     * already be on the Service Accounts tab). Returns the synthetic email.
     */
    async createServiceAccount(name) {
        const email = this.serviceAccountEmailFor(name);
        await this.iamPageAddServiceAccount();
        await this.enterNameServiceAccount(name);
        await this.clickSaveServiceAccount();
        await this.verifySuccessMessage('Service account created successfully.');
        await this.clickServiceAccountPopUpClosed();
        await this.reloadServiceAccountPage();
        await this.waitForSelectCell(email);
        return email;
    }

    async deletedServiceAccount(emailName) {
        // First check if this is a system account that shouldn't be deleted
        const isSystemAccount = emailName.includes('o2-sre-agent');
        if (isSystemAccount) {
            throw new Error(`Cannot delete system account: ${emailName}. System accounts are protected.`);
        }

        const deleteButtonLocator = this.deleteButtonByEmail(emailName);

        // Wait for the delete button to be visible and enabled
        await deleteButtonLocator.waitFor({ state: 'visible', timeout: 30000 });

        // Verify the button is not disabled before clicking
        await expect(deleteButtonLocator).toBeEnabled();

        // Click the delete button
        await deleteButtonLocator.click({ force: true });
    }

    async requestServiceAccountOk(emailName) {
        // Wait for the confirmation button to be visible and click it
        await this.confirmOkButton.waitFor({ state: 'visible', timeout: 10000 });
        await this.confirmOkButton.click({ force: true });
        // Wait for the confirm dialog primary button to detach (dialog closed)
        // rather than a fixed timeout buffer.
        await this.confirmOkButton.waitFor({ state: 'hidden', timeout: 10000 });
    }



    async openServiceAccountRow(emailName) {
        await this.gotoIamPage();
        await this.iamPageServiceAccountsTab();
        await this.searchServiceAccount(emailName);
        await this.verifyServiceAccountInList(emailName);
    }

    async confirmDeleteServiceAccount(emailName) {
        const deleteResp = this.page.waitForResponse(
            (r) => r.request().method() === 'DELETE' && r.url().includes(`/service_accounts/${emailName}`)
        );
        await this.deleteDialogOkButton.click();
        return (await deleteResp).status();
    }

    async cancelDeleteServiceAccount() {
        await expect(this.deleteDialogOkButton).toBeVisible();
        await this.deleteDialogCancelButton.click();
        await expect(this.deleteDialogOkButton).toBeHidden();
    }

    // Returns a live counter of DELETE requests the UI sends for this account.
    trackDeleteRequests(emailName) {
        const tracker = { count: 0 };
        this.page.on('request', (r) => {
            if (r.method() === 'DELETE' && r.url().includes(`/service_accounts/${emailName}`)) tracker.count++;
        });
        return tracker;
    }

    // Answers the account's DELETE with a 500 and returns a live counter of intercepted calls.
    async failDeleteRequests(emailName, message) {
        const tracker = { count: 0 };
        await this.page.route(`**/service_accounts/${emailName}`, (route) => {
            if (route.request().method() !== 'DELETE') return route.continue();
            tracker.count++;
            return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message }) });
        });
        return tracker;
    }

    async expectToast(variant, text) {
        await expect(
            this.page.locator(`[data-test-variant="${variant}"] [data-test="o-toast-message"]`).filter({ hasText: text })
        ).toBeVisible({ timeout: 15000 });
    }

    async expectNoToast(text) {
        await expect(this.toastMessages.filter({ hasText: text })).toHaveCount(0);
    }

    async requestServiceAccountCancel() {
        // Wait for the cancel confirmation button to be visible and click it
        await this.confirmCancelButton.waitFor({ state: 'visible', timeout: 10000 });
        await this.confirmCancelButton.click({ force: true });

        // Wait for the confirm dialog secondary button to detach (dialog closed)
        // rather than a fixed timeout buffer.
        await this.confirmCancelButton.waitFor({ state: 'hidden', timeout: 10000 });


    }

    async updatedServiceAccount(emailName) {
        // First check if this is a system account that shouldn't be updated
        const isSystemAccount = emailName.includes('o2-sre-agent');
        if (isSystemAccount) {
            throw new Error(`Cannot update system account: ${emailName}. System accounts are protected.`);
        }

        const updateButtonLocator = this.updateButtonByEmail(emailName);

        // Wait for the update button to be visible and enabled
        await updateButtonLocator.waitFor({ state: 'visible', timeout: 30000 });

        // Verify the button is not disabled before clicking
        await expect(updateButtonLocator).toBeEnabled();

        // Click the update button
        await updateButtonLocator.click({ force: true });
        // The edit ODrawer for service accounts has data-test="add-service-account-dialog"
        // and its title switches to the update copy when editing an existing account.
        await expect(this.addServiceAccountDialog).toContainText('Update Service Account');
    }

    async refreshServiceAccount(emailName) {
        const refreshButtonLocator = this.refreshButtonByEmail(emailName);
        // Wait for the refresh button to be visible
        await refreshButtonLocator.waitFor({ state: 'visible', timeout: 30000 });
        // Click the refresh button
        await refreshButtonLocator.click({ force: true });
    }

    async enterDescriptionSA() {
        await this.descriptionInput.click();
        await this.descriptionInput.fill('Description Details for Service Account');
    }

    // ============================================================
    // Selection gutter (OTable select cell / select-all)
    // ============================================================

    async waitForSelectCell(emailName) {
        await expect(this.selectCellByEmail(emailName)).toBeVisible({ timeout: 15000 });
    }

    async clickCheckboxByEmail(emailName) {
        await this.checkboxByEmail(emailName).click();
    }

    // Click near the right edge so the point lands on the empty padding, not the checkbox itself.
    async clickSelectCellPadding(emailName) {
        const cell = this.selectCellByEmail(emailName);
        const box = await cell.boundingBox();
        await cell.click({
            position: { x: box ? box.width - 4 : 40, y: box ? box.height / 2 : 15 },
        });
    }

    async clickSelectAllCellPadding() {
        const cell = this.selectAllHeaderCell;
        const box = await cell.boundingBox();
        await cell.click({
            position: { x: box ? box.width - 4 : 40, y: box ? box.height / 2 : 15 },
        });
    }

    async expectRowCheckboxChecked(emailName) {
        await expect(this.checkboxByEmail(emailName)).toHaveAttribute('data-state', 'checked', { timeout: 10000 });
    }

    async expectRowCheckboxUnchecked(emailName) {
        await expect(this.checkboxByEmail(emailName)).toHaveAttribute('data-state', 'unchecked', { timeout: 10000 });
    }

    async expectSelectAllCheckboxChecked() {
        await expect(this.selectAllCheckboxBtn).toHaveAttribute('data-state', 'checked', { timeout: 10000 });
    }

    async expectSelectAllCheckboxUnchecked() {
        await expect(this.selectAllCheckboxBtn).toHaveAttribute('data-state', 'unchecked', { timeout: 10000 });
    }

    async expectSelectAllCheckboxIndeterminate() {
        await expect(this.selectAllCheckboxBtn).toHaveAttribute('data-state', 'indeterminate', { timeout: 10000 });
    }

    async expectDeleteSelectedBtnVisible() {
        await expect(this.deleteSelectedBtn).toBeVisible({ timeout: 10000 });
    }

    async expectDeleteSelectedBtnHidden() {
        await expect(this.deleteSelectedBtn).toBeHidden({ timeout: 10000 });
    }

    // Excludes system-managed rows (SRE Agent), which "select all" never selects.
    async expectAllSelectableRowsSelected() {
        const selectableRowCount = await this.page
            .locator('tbody tr[data-test^="o2-table-row-"]')
            .filter({ hasNot: this.systemAccountLabel })
            .count();
        const checkedCount = await this.page
            .locator('tbody button[role="checkbox"][data-state="checked"]')
            .count();
        expect(checkedCount).toBe(selectableRowCount);
    }

    // isRowSelectable === false, so the select-cell click is a no-op and the checkbox stays disabled.
    async expectSystemRowCheckboxDisabled() {
        await expect(this.systemRowCheckbox).toHaveAttribute('data-state', 'unchecked', { timeout: 10000 });
        await expect(this.systemRowCheckbox).toBeDisabled();
    }

    async clickSystemRowSelectCellPadding() {
        const cell = this.systemRowSelectCell;
        const box = await cell.boundingBox();
        await cell.click({
            position: { x: box ? box.width - 4 : 40, y: box ? box.height / 2 : 15 },
        });
    }

    // ============================================================
    // SRE Agent system account protection helpers
    // ============================================================

    /**
     * Returns true when the SRE Agent system-account row is present in the
     * service accounts table. The SRE Agent row is identified by the
     * static `service-accounts-system-account-label` data-test (added on the
     * system-account label inside the email cell when row.is_system is true).
     */
    async sreAgentSystemAccountExists() {
        return (await this.systemAccountLabel.count()) > 0;
    }

    /**
     * Asserts that the SRE Agent system-account row is visible and marked as
     * system managed. The row itself does not render delete / update buttons
     * (see the v-if="row.is_system" branch in ServiceAccountsList.vue), but
     * if the UI ever regresses to render them, this helper asserts they would
     * be disabled.
     */
    async verifySreAgentSystemAccountProtection() {
        await expect(this.systemAccountRow).toBeVisible();
        await expect(this.systemManagedBadge).toBeVisible();

        if (await this.systemRowDeleteButton.count() > 0) {
            await expect(this.systemRowDeleteButton).toBeDisabled();
        }
        if (await this.systemRowUpdateButton.count() > 0) {
            await expect(this.systemRowUpdateButton).toBeDisabled();
        }
    }


}
