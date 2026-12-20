// Copyright 2026 OpenObserve Inc.
//
// Settings domain — form validation E2E tests
//
// Covers:
//   OrgStorageEditor     : empty required fields → required errors on submit
//                          (storage is @enterprise-only — all tests tagged accordingly)
//   DomainManagement     : invalid domain format → error; valid domain → added
//   SemanticGroupItem    : blur empty display name → "Name is required" error

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { isCloudEnvironment } = require('../utils/cloud-auth.js');

// ── OrgStorageEditor required-field validation ────────────────────────────────

test.describe("Settings OrgStorageEditor form validation", {
    tag: '@enterprise'
}, () => {
    test.describe.configure({ mode: 'serial' });
    test.skip(isCloudEnvironment(), 'Org storage is off for the cloud CI orgs (org_storage_enabled is false)');
    let pm;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        // Navigate to Settings then open the storage editor (handles both the
        // empty-state "configure" entry and the configured-org "update" entry).
        await pm.settingsFormValidation.navigateToSettings(page);
        expect(await pm.settingsFormValidation.openStorageEditor(), 'Org Storage editor should open').toBe(true);
        testLogger.info('Navigated to OrgStorageEditor (step 1)');
    });

    test("should show required errors when submitting AWS storage with empty required fields", {
        tag: ['@settings-form-validation', '@P0', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing AWS storage empty required fields validation');

        // Select AWS provider and proceed to step 2
        await pm.settingsFormValidation.selectProviderAndContinue('aws');

        // Click submit without filling any field
        await pm.settingsFormValidation.clickStorageSubmit();

        // At least the bucket name error should appear
        const bucketError = pm.settingsFormValidation.getBucketNameErrorLocator();
        await expect(bucketError).toBeVisible({ timeout: 5000 });
        await expect(bucketError).toContainText('Bucket name is required');

        testLogger.info('Bucket name required error correctly shown for empty AWS fields');
    });

    test("should show access key required error when bucket name is filled but access key is empty", {
        tag: ['@settings-form-validation', '@P1', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing access key required error with partial AWS form fill');

        await pm.settingsFormValidation.selectProviderAndContinue('aws');

        // Fill only bucket name — leave access key and secret key empty
        await pm.settingsFormValidation.fillBucketName('test-bucket-fv-001');
        await pm.settingsFormValidation.clickStorageSubmit();

        const accessKeyError = pm.settingsFormValidation.getAccessKeyErrorLocator();
        await expect(accessKeyError).toBeVisible({ timeout: 5000 });
        await expect(accessKeyError).toContainText('Access key is required');

        testLogger.info('Access key required error correctly shown');
    });

    test("should show secret key required error when bucket and access key are filled but secret key is empty", {
        tag: ['@settings-form-validation', '@P1', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing secret key required error with partial AWS form fill');

        await pm.settingsFormValidation.selectProviderAndContinue('aws');

        await pm.settingsFormValidation.fillBucketName('test-bucket-fv-002');
        await pm.settingsFormValidation.fillAccessKey('AKIAIOSFODNN7EXAMPLE');
        // Leave secret key empty
        await pm.settingsFormValidation.clickStorageSubmit();

        const secretKeyError = pm.settingsFormValidation.getSecretKeyErrorLocator();
        await expect(secretKeyError).toBeVisible({ timeout: 5000 });
        await expect(secretKeyError).toContainText('Secret key is required');

        testLogger.info('Secret key required error correctly shown');
    });
});

// ── DomainManagement form validation ─────────────────────────────────────────
// DomainManagement is available only in the meta-org context (@enterprise).

test.describe("Settings DomainManagement form validation", {
    tag: '@enterprise'
}, () => {
    test.describe.configure({ mode: 'serial' });
    let pm;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        // Domain Management only renders in the _meta org — switch there first.
        expect(await pm.settingsFormValidation.navigateToDomainManagement(), 'Domain Management should open').toBe(true);
        testLogger.info('Navigated to Settings > Domain Management');
    });

    test("should show error when an invalid domain format is entered", {
        tag: ['@settings-form-validation', '@P0', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing invalid domain format error');

        // Fill an invalid domain, then submit. The add-domain OForm validates on submit
        // (submit-then-change), so the schema error surfaces after clicking Add — the button
        // itself stays enabled by design.
        await pm.settingsFormValidation.fillNewDomain('not_a_domain');
        await pm.settingsFormValidation.clickAddDomainBtn();

        const domainError = pm.settingsFormValidation.getDomainErrorLocator();
        await expect(domainError).toBeVisible({ timeout: 5000 });

        testLogger.info('Invalid domain format shows a validation error');
    });

    test("should show error for domain with invalid characters", {
        tag: ['@settings-form-validation', '@P1', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing domain with invalid special characters');

        await pm.settingsFormValidation.fillNewDomain('domain with spaces.com');
        await pm.settingsFormValidation.clickAddDomainBtn();

        const domainError = pm.settingsFormValidation.getDomainErrorLocator();
        await expect(domainError).toBeVisible({ timeout: 5000 });

        testLogger.info('Domain with spaces shows a validation error');
    });

    test("should enable add button and add domain when valid domain is entered", {
        tag: ['@settings-form-validation', '@P0', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing valid domain addition');

        const validDomain = 'test-fv-domain.example.com';
        await pm.settingsFormValidation.fillNewDomain(validDomain);

        const addBtn = pm.settingsFormValidation.getAddDomainBtnLocator();
        await expect(addBtn).toBeEnabled({ timeout: 3000 });

        await addBtn.click();

        // After clicking Add, the domain should appear in the list
        // The "no domain" message should no longer be visible
        const noDomainMsg = pm.settingsFormValidation.getNoDomainMessageLocator();
        await expect(noDomainMsg).not.toBeVisible({ timeout: 5000 });

        // The domain name should appear in the rendered domain card
        await expect(pm.settingsFormValidation.getDomainNameLocator(validDomain)).toBeVisible({ timeout: 5000 });

        testLogger.info('Valid domain successfully added to the list');
    });

    test("should show required error when trying to add an empty domain", {
        tag: ['@settings-form-validation', '@P1', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing required error for empty domain input');

        // Submit with no value — the OForm surfaces the "required" schema error on submit.
        await pm.settingsFormValidation.clickAddDomainBtn();

        const domainError = pm.settingsFormValidation.getDomainErrorLocator();
        await expect(domainError).toBeVisible({ timeout: 5000 });

        testLogger.info('Empty domain input shows a required validation error');
    });
});

// ── SemanticGroupItem display name validation ─────────────────────────────────
//
// SemanticGroupItem.vue sets displayError = t('common.name') + ' is required'
// ("Name is required") on blur when the display name input is empty.
// Navigation: Correlation Settings → Field Aliases tab → Add Custom Group.

test.describe("Correlation Settings SemanticGroupItem display name validation", () => {
    test.describe.configure({ mode: 'serial' });
    let pm;
    const orgId = process.env['ORGNAME'] || 'default';

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        await pm.correlationSettingsPage.navigateToCorrelationSettings(orgId);
        expect(await pm.correlationSettingsPage.clickFieldAliasesTab(), 'Field Aliases tab should open').toBe(true);
        await pm.correlationSettingsPage.expectAddCustomGroupButtonVisible();
        testLogger.info('Navigated to Field Aliases tab');
    });

    test('should show display name error when custom group is added and display name is blurred empty', {
        tag: ['@settingsFormValidation', '@P0', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing empty display name required error on blur');

        await pm.correlationSettingsPage.clickAddCustomGroupButton();

        // The new group row's display name input (native <input>) should be visible.
        // addGroup() unshifts the new group to the front of the list → use .first()
        const displayInput = pm.correlationSettingsPage.getDisplayNameInput();
        await expect(displayInput).toBeVisible({ timeout: 8000 });

        // Click to focus, then blur the native input to trigger handleDisplayBlur
        await displayInput.click();
        await displayInput.blur();

        // handleDisplayBlur sets displayError when display is empty
        const displayError = pm.correlationSettingsPage.getDisplayNameError();
        await expect(displayError).toBeVisible({ timeout: 5000 });
        await expect(displayError).toContainText('Name is required');

        testLogger.info('Display name required error correctly shown on blur');
    });

    test('should clear display name error when name is filled after blur', {
        tag: ['@settingsFormValidation', '@P1', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing display name error clears when name is entered');

        await pm.correlationSettingsPage.clickAddCustomGroupButton();

        const displayInput = pm.correlationSettingsPage.getDisplayNameInput();
        await expect(displayInput).toBeVisible({ timeout: 8000 });

        // Trigger error first
        await displayInput.click();
        await displayInput.blur();

        const displayError = pm.correlationSettingsPage.getDisplayNameError();
        await expect(displayError).toBeVisible({ timeout: 5000 });
        await expect(displayError).toContainText('Name is required');

        // Fill name — handleDisplayChange clears displayError
        await displayInput.fill('Test Group');
        await expect(displayError).not.toBeVisible();

        testLogger.info('Display name error correctly cleared after name entry');
    });
});
