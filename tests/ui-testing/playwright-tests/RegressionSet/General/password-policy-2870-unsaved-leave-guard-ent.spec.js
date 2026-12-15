// Copyright 2026 OpenObserve Inc.

// Enterprise + meta-org gated Password Policy page; skips on OSS.
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');

test.describe('Password policy unsaved-change guard (ENT#2870)', {
  tag: ['@enterprise', '@password-policy', '@regression', '@P2', '@all'],
}, () => {
  let pm;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    const available = await pm.passwordPolicyPage.navigateToPasswordPolicy();
    if (!available) {
      test.skip(true, 'Password Policy is an enterprise + meta-org only feature — absent in this build');
    }
  });

  // Never saves: a tightened policy is sticky and would lock out other users of the org.
  test('leaving with an unsaved edit asks first, and Discard reverts the edit (ENT#2870)', async ({ page }) => {
    const policy = pm.passwordPolicyPage;
    const original = await policy.getMinLengthValue();
    const edited = Number(original) + 1;

    await policy.fillMinLength(edited);
    await policy.expectUnsavedChanges(1);
    await policy.clickGeneralSettingsTab();
    await policy.expectLeaveDialog(1);
    await expect(page).toHaveURL(/password_policy/);

    await policy.keepEditing();
    await expect(page).toHaveURL(/password_policy/);
    await policy.expectMinLengthValue(edited);

    await policy.clickDiscard();
    await policy.expectMinLengthValue(original);
    await policy.expectNoUnsavedChanges();

    await policy.fillMinLength(edited);
    await policy.clickGeneralSettingsTab();
    await policy.expectLeaveDialog(1);
    await policy.discardAndLeave();
    await expect(page).toHaveURL(/\/settings\/general/);

    await policy.clickPasswordPolicyTab();
    await policy.expectMinLengthValue(original);
  });
});
