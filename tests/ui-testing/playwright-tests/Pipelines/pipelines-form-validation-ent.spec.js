// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');

test.describe.configure({ mode: 'parallel' });

test.use({
    contextOptions: {
        slowMo: 500,
    },
});

// ─── Create Destination Form – Form Validation ───────────────────────────────

test.describe(
    'Pipelines – Create Destination Form Validation',
    { tag: ['@domainFormValidation', '@P0', '@smoke'] },
    () => {
        /** @type {PageManager} */
        let pm;

        test.describe.configure({ mode: 'parallel' });

        test.beforeEach(async ({ page }, testInfo) => {
            testLogger.testStart(testInfo.title, testInfo.file);
            await navigateToBase(page);
            pm = new PageManager(page);
            await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
        });

        test.afterEach(async ({ page }) => {
            // Dismiss the form if it is still open
            try {
                const cancelBtn = pm.pipelinesFormValidation.getAddDestinationCancelBtnLocator();
                if (await cancelBtn.isVisible({ timeout: 1000 })) {
                    await cancelBtn.click();
                }
            } catch {
                // nothing to close
            }
        });

        // ── Test: empty name => name error or submit disabled ─────────────────

        test(
            'should show name error or disable Save when destination name is empty',
            { tag: ['@domainFormValidation', '@P0', '@smoke'] },
            async ({ page }) => {
                await pm.pipelinesFormValidation.navigateToAddDestination();

                const continueBtn = pm.pipelinesFormValidation.getStep1ContinueBtnLocator();

                // The type step has a default selection, so Continue always advances; the name lives on step 2.
                await continueBtn.click();

                // The name is validated on submit, not while typing, so Save has to be attempted.
                const submitBtn = pm.pipelinesFormValidation.getAddDestinationSubmitBtnLocator();
                await submitBtn.waitFor({ state: 'visible', timeout: 8000 });
                const submitDisabled = await submitBtn.isDisabled({ timeout: 1000 }).catch(() => false);
                if (!submitDisabled) {
                    await submitBtn.click();
                }

                const errorVisible = await pm.pipelinesFormValidation
                    .getAddDestinationNameErrorLocator()
                    .isVisible({ timeout: 3000 })
                    .catch(() => false);

                expect(errorVisible || submitDisabled).toBe(true);
            }
        );

        // ── Test: invalid URL => URL error ────────────────────────────────────

        test(
            'should show URL error when destination URL has a trailing slash',
            { tag: ['@domainFormValidation', '@P0', '@smoke'] },
            async ({ page }) => {
                await pm.pipelinesFormValidation.navigateToAddDestination();

                // Step 1: select the Custom destination type
                const typeCard = pm.pipelinesFormValidation.getDestinationTypeCardCustomLocator();
                await typeCard.click();

                // Advance to step 2 via the Continue button
                const continueBtn = pm.pipelinesFormValidation.getStep1ContinueBtnLocator();
                await continueBtn.waitFor({ state: 'visible', timeout: 5000 });
                await continueBtn.click();

                // Step 2: fill name and a URL with a trailing slash to trigger validation
                const nameField = pm.pipelinesFormValidation.getAddDestinationNameFieldLocator();
                await nameField.waitFor({ state: 'visible', timeout: 8000 });
                await pm.pipelinesFormValidation.fillAddDestinationName('test_fv_dest_001');

                await pm.pipelinesFormValidation.fillAddDestinationUrl('http://example.com/');
                // The form validates on submit, not on blur, so Save has to be attempted.
                await pm.pipelinesFormValidation.getAddDestinationSubmitBtnLocator().click();

                await expect(
                    pm.pipelinesFormValidation.getAddDestinationUrlErrorLocator()
                ).toBeVisible({ timeout: 5000 });
                await expect(
                    pm.pipelinesFormValidation.getAddDestinationUrlErrorLocator()
                ).toContainText('URL should not end with a trailing slash');
            }
        );
    }
);
