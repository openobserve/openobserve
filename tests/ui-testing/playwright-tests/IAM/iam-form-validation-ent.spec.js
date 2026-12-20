// Copyright 2026 OpenObserve Inc.
// IAM domain — form validation E2E tests
//
// Covers: AddGroup (@enterprise), AddRole (@enterprise)
//
// Cleanup notes:
//   - Groups/Roles follow e2e_iam_group_* / e2e_iam_role_* prefix.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');
const { makeTracker } = require('./iam-fixtures.js');

const made = makeTracker();

test.afterAll(async ({ browser }) => {
    const page = await browser.newPage();
    try {
        await made.cleanup(page);
        const left = await made.survivors(page);
        if (left.length) throw new Error(`teardown left its own artifacts behind: ${left}`);
    } finally {
        await page.close();
    }
});

// ── Group form (@enterprise — Groups tab requires isEnterprise && rbac_enabled) ──

test.describe("IAM Group form validation", { tag: '@enterprise' }, () => {
    test.describe.configure({ mode: 'serial' });
    let pm;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        expect(await pm.iamFormValidation.navigateToGroupsTab(), 'IAM Groups tab should open').toBe(true);
        testLogger.info('Navigated to IAM Groups tab');
    });

    test("should keep submit enabled and block empty group name on submit", {
        tag: ['@iamFormValidation', '@smoke', '@P0']
    }, async ({ page }) => {
        testLogger.info('Testing submit gating for empty group name');

        await pm.iamFormValidation.openGroupForm();
        await expect(pm.iamFormValidation.getGroupDialogLocator()).toBeVisible();
        // R3: Save stays enabled; submitting an empty name reveals the required error.
        await expect(pm.iamFormValidation.getGroupSubmitBtnLocator()).toBeEnabled();
        await pm.iamFormValidation.submitGroupForm();
        await expect(pm.iamFormValidation.getGroupNameErrorLocator()).toBeVisible();

        testLogger.info('Empty group name correctly blocked on submit');
    });

    test("should show error when group name contains invalid characters", {
        tag: ['@iamFormValidation', '@functional', '@P1']
    }, async ({ page }) => {
        testLogger.info('Testing group name with spaces (invalid)');

        await pm.iamFormValidation.openGroupForm();
        await pm.iamFormValidation.fillGroupName('group with spaces');
        await expect(pm.iamFormValidation.getGroupSubmitBtnLocator()).toBeEnabled();
        await pm.iamFormValidation.submitGroupForm(); // reveal the error
        await expect(pm.iamFormValidation.getGroupNameErrorLocator()).toBeVisible();
        await expect(pm.iamFormValidation.getGroupNameErrorLocator()).toContainText(
            "Use letters, numbers and underscores only, without spaces."
        );

        testLogger.info('Group invalid name error correctly shown');
    });

    test("should show error for group name with special characters", {
        tag: ['@iamFormValidation', '@functional', '@P1']
    }, async ({ page }) => {
        testLogger.info('Testing group name with special chars');

        await pm.iamFormValidation.openGroupForm();
        await pm.iamFormValidation.fillGroupName('group@name!');
        await expect(pm.iamFormValidation.getGroupSubmitBtnLocator()).toBeEnabled();
        await pm.iamFormValidation.submitGroupForm(); // reveal the error
        await expect(pm.iamFormValidation.getGroupNameErrorLocator()).toBeVisible();
        await expect(pm.iamFormValidation.getGroupNameErrorLocator()).toContainText("Use letters, numbers and underscores only, without spaces.");

        testLogger.info('Group special-char error correctly shown');
    });

    test("should create group successfully with valid name", {
        tag: ['@iamFormValidation', '@smoke', '@P0']
    }, async ({ page }) => {
        const groupName = made.group(`e2e_iam_group_${Date.now()}`);
        testLogger.info(`Creating group: ${groupName}`);

        await pm.iamFormValidation.openGroupForm();
        await pm.iamFormValidation.fillGroupName(groupName);
        await expect(pm.iamFormValidation.getGroupSubmitBtnLocator()).toBeEnabled();
        await pm.iamFormValidation.submitGroupForm();

        await expect(pm.iamFormValidation.getGroupDialogLocator()).not.toBeVisible();

        testLogger.info('Group created successfully');
    });
});

// ── Role form (@enterprise — Roles tab requires isEnterprise && rbac_enabled) ──

test.describe("IAM Role form validation", { tag: '@enterprise' }, () => {
    test.describe.configure({ mode: 'serial' });
    let pm;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);
        expect(await pm.iamFormValidation.navigateToRolesTab(), 'IAM Roles tab should open').toBe(true);
        testLogger.info('Navigated to IAM Roles tab');
    });

    test("should keep submit enabled and block empty role name on submit", {
        tag: ['@iamFormValidation', '@smoke', '@P0']
    }, async ({ page }) => {
        testLogger.info('Testing submit gating for empty role name');

        await pm.iamFormValidation.openRoleForm();
        await expect(pm.iamFormValidation.getRoleDialogLocator()).toBeVisible();
        // R3: Save stays enabled; submitting an empty name reveals the required error.
        await expect(pm.iamFormValidation.getRoleSubmitBtnLocator()).toBeEnabled();
        await pm.iamFormValidation.submitRoleForm();
        await expect(pm.iamFormValidation.getRoleNameErrorLocator()).toBeVisible();

        testLogger.info('Empty role name correctly blocked on submit');
    });

    test("should show error when role name contains invalid characters", {
        tag: ['@iamFormValidation', '@functional', '@P1']
    }, async ({ page }) => {
        testLogger.info('Testing role name with invalid chars');

        await pm.iamFormValidation.openRoleForm();
        await pm.iamFormValidation.fillRoleName('role with spaces');
        await expect(pm.iamFormValidation.getRoleSubmitBtnLocator()).toBeEnabled();
        await pm.iamFormValidation.submitRoleForm(); // reveal the error
        await expect(pm.iamFormValidation.getRoleNameErrorLocator()).toBeVisible();
        await expect(pm.iamFormValidation.getRoleNameErrorLocator()).toContainText(
            "Use letters, numbers and underscores only, without spaces."
        );

        testLogger.info('Role invalid name error correctly shown');
    });

    test("should clear role name error when corrected to valid value", {
        tag: ['@iamFormValidation', '@functional', '@P1']
    }, async ({ page }) => {
        testLogger.info('Testing role name error clears on correction');

        await pm.iamFormValidation.openRoleForm();
        await pm.iamFormValidation.fillRoleName('bad role name!');
        await pm.iamFormValidation.submitRoleForm(); // reveal the error (submit-then-change)
        await expect(pm.iamFormValidation.getRoleNameErrorLocator()).toBeVisible();
        await expect(pm.iamFormValidation.getRoleNameErrorLocator()).toContainText("Use letters, numbers and underscores only, without spaces.");

        // After the first submit, errors revalidate live on change → fixing clears it.
        await pm.iamFormValidation.fillRoleName('valid_role_name');
        await expect(pm.iamFormValidation.getRoleNameErrorLocator()).not.toBeVisible();
        await expect(pm.iamFormValidation.getRoleSubmitBtnLocator()).toBeEnabled();

        testLogger.info('Role name error correctly cleared on fix');
    });

    test("should create role successfully with valid name", {
        tag: ['@iamFormValidation', '@smoke', '@P0']
    }, async ({ page }) => {
        const roleName = made.role(`e2e_iam_role_${Date.now()}`);
        testLogger.info(`Creating role: ${roleName}`);

        await pm.iamFormValidation.openRoleForm();
        await pm.iamFormValidation.fillRoleName(roleName);
        await expect(pm.iamFormValidation.getRoleSubmitBtnLocator()).toBeEnabled();
        await pm.iamFormValidation.submitRoleForm();

        await expect(pm.iamFormValidation.getRoleDialogLocator()).not.toBeVisible();

        testLogger.info('Role created successfully');
    });
});
