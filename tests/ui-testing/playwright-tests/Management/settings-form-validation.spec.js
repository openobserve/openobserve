// Copyright 2026 OpenObserve Inc.
//
// Settings domain — form validation E2E tests
//
// Covers:
//   OrganizationSettings : clear trace ID → required error on save
//                          invalid identifier → format error on input
//                          valid values → saved successfully
//   ModelPricingEditor   : empty name / pattern → errors; cancel closes

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');

// ── OrganizationSettings (Log Details) form ───────────────────────────────────

test.describe("Settings OrganizationSettings form validation", () => {
    test.describe.configure({ mode: 'serial' });
    let pm;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        await pm.settingsFormValidation.navigateToOrganizationSettings();
        testLogger.info('Navigated to Settings > Organization Settings');
    });

    test("should show required error when trace ID field is cleared and save is clicked", {
        tag: ['@settings-form-validation', '@P0', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing required error on empty trace ID field after save');

        // Clear the trace ID field completely
        await pm.settingsFormValidation.clearTraceIdField();
        // Trigger save to force validation
        await pm.settingsFormValidation.clickOrgSettingsSave();

        const traceError = pm.settingsFormValidation.getTraceIdErrorLocator();
        await expect(traceError).toBeVisible({ timeout: 5000 });
        await expect(traceError).toContainText('Name is required');

        testLogger.info('Required error correctly shown for empty trace ID');
    });

    test("should show format error when trace ID contains invalid characters", {
        tag: ['@settings-form-validation', '@P0', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing format error for invalid trace ID identifier');

        // Type a value with invalid characters — error fires on input change
        await pm.settingsFormValidation.fillTraceIdField('invalid value with spaces!');
        // Trigger field update by clicking save
        await pm.settingsFormValidation.clickOrgSettingsSave();

        const traceError = pm.settingsFormValidation.getTraceIdErrorLocator();
        await expect(traceError).toBeVisible({ timeout: 5000 });
        await expect(traceError).toContainText("Letters, numbers and + = , . @ - _ only.");

        testLogger.info('Format error correctly shown for invalid trace ID characters');
    });

    test("should show required error when span ID field is cleared and save is clicked", {
        tag: ['@settings-form-validation', '@P0', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing required error on empty span ID field after save');

        await pm.settingsFormValidation.clearTraceIdField();
        await pm.settingsFormValidation.fillSpanIdField('');
        await pm.settingsFormValidation.clickOrgSettingsSave();

        const spanError = pm.settingsFormValidation.getSpanIdErrorLocator();
        await expect(spanError).toBeVisible({ timeout: 5000 });
        await expect(spanError).toContainText('Name is required');

        testLogger.info('Required error correctly shown for empty span ID');
    });

    test("should save successfully when valid trace and span IDs are provided", {
        tag: ['@settings-form-validation', '@P0', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Testing successful save with valid trace and span IDs');

        // The org is shared with other specs, whose trace/log queries filter on these field names.
        const originalFields = await pm.settingsFormValidation.readOrgIdFieldsToRestore();
        try {
            // Fill both fields with valid alphanumeric identifiers
            // Save is enabled only when a value differs from the saved one, so a rerun alternates the trace ID.
            const savedTraceId = await pm.settingsFormValidation.getTraceIdValue();
            await pm.settingsFormValidation.fillTraceIdField(
                savedTraceId === 'trace_id_fv_001' ? 'trace_id_fv_002' : 'trace_id_fv_001'
            );
            await pm.settingsFormValidation.fillSpanIdField('span_id_fv_001');
            await pm.settingsFormValidation.clickOrgSettingsSave();

            // Saving with valid identifiers surfaces a success toast and no error toast
            const toastSuccess = pm.settingsFormValidation.getToastSuccessLocator();
            const toastError   = pm.settingsFormValidation.getToastErrorLocator();

            await expect(toastSuccess.first()).toBeVisible({ timeout: 10000 });
            await expect(toastError).toHaveCount(0);

            testLogger.info('Save with valid identifiers completed successfully');
        } finally {
            await pm.settingsFormValidation.restoreOrgIdFields(originalFields);
            testLogger.info('Restored org trace/span id fields', originalFields);
        }
    });
});

// ── ModelPricingEditor form validation ────────────────────────────────────────

test.describe("Settings ModelPricingEditor form validation", () => {
    test.describe.configure({ mode: 'serial' });
    let pm;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        expect(await pm.settingsFormValidation.navigateToModelPricing(), 'Model Pricing editor should open').toBe(true);
        testLogger.info('Navigated to Settings > Model Pricing');
    });

    test("should show error when model pricing name is empty", {
        tag: ['@domainFormValidation', '@P0', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Verifying name error shown when model pricing name is empty');

        // Clear the name field
        await pm.settingsFormValidation.clearModelPricingName();

        // Attempt save to trigger validation. The OForm validates submit-then-change,
        // so the required-field error surfaces only after the first submit attempt
        // (the Save button itself is never disabled by validity).
        await pm.settingsFormValidation.clickModelPricingSave();

        const nameError = pm.settingsFormValidation.getModelPricingNameErrorLocator();
        await nameError.waitFor({ state: 'visible', timeout: 5000 });
        await expect(nameError).toBeVisible();
        await expect(nameError).toContainText('Model name is required');

        testLogger.info('Name error correctly shown when empty model pricing name');
    });

    test("should show pattern error when pattern is empty", {
        tag: ['@domainFormValidation', '@P0', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Verifying pattern error shown when pattern field is empty');

        // Fill a valid name so that field does not block validation
        await pm.settingsFormValidation.fillModelPricingName('test_fv_001');

        // Clear the pattern field
        await pm.settingsFormValidation.clearModelPricingPattern();

        // Attempt save to trigger validation
        await pm.settingsFormValidation.clickModelPricingSave();

        const patternError = pm.settingsFormValidation.getModelPricingPatternErrorLocator();
        await patternError.waitFor({ state: 'visible', timeout: 5000 });
        await expect(patternError).toBeVisible();
        await expect(patternError).toContainText('Match pattern is required');

        testLogger.info('Pattern error correctly shown when pattern field is empty');
    });

    test("should close editor when cancel is clicked", {
        tag: ['@domainFormValidation', '@P0', '@smoke']
    }, async ({ page }) => {
        testLogger.info('Verifying editor closes when cancel button is clicked');

        // The editor is already open (navigateToModelPricing waits for save btn)
        const saveBtn = pm.settingsFormValidation.getModelPricingSaveBtnLocator();
        await expect(saveBtn).toBeVisible();

        // Click cancel
        await pm.settingsFormValidation.clickModelPricingCancel();

        // After cancel, the save button should no longer be visible
        await expect(saveBtn).not.toBeVisible({ timeout: 5000 });

        testLogger.info('Model pricing editor closed after cancel button click');
    });
});
