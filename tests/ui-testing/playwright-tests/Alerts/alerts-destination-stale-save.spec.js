const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const PageManager = require('../../pages/page-manager.js');

const STALE_TOAST = 'Not saved: changed by someone else. Reloaded; redo your changes.';
const ORIGINAL_URL = 'http://example.com/stale_original';
const API_URL = 'http://example.com/stale_api_change';
const FORM_URL = 'http://example.com/stale_form_edit';
const REDO_URL = 'http://example.com/stale_redo';

test.describe('Destination stale save', () => {
  test.describe.configure({ mode: 'parallel' });
  let pm;
  let templateName;
  let destinationName;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    pm = new PageManager(page);
    const seed = `e2e_stale_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    templateName = `${seed}_t`;
    destinationName = `${seed}_d`;
    await pm.apiCleanup.createAlertTemplate(templateName);
    await pm.apiCleanup.createAlertDestination(destinationName, templateName);
    await pm.apiCleanup.updateAlertDestinationUrl(destinationName, ORIGINAL_URL);
    await pm.alertDestinationsPage.navigateToDestinations();
  });

  test.afterEach(async () => {
    if (destinationName) await pm.apiCleanup.deleteAlertDestination(destinationName);
    if (templateName) await pm.apiCleanup.deleteAlertTemplate(templateName);
  });

  test('a save of a destination someone else changed is refused and reloads the stored copy', {
    tag: ['@alerts', '@destinations', '@staleSave', '@all'],
  }, async () => {
    const dest = pm.alertDestinationsPage;
    await dest.openCustomDestinationForEdit(destinationName, ORIGINAL_URL);

    await pm.apiCleanup.updateAlertDestinationUrl(destinationName, API_URL);

    await dest.setCustomUrl(FORM_URL);
    await dest.clickSaveOnce();

    await dest.expectErrorToast(STALE_TOAST);
    await dest.expectCustomUrlValue(API_URL);
    const stored = await pm.apiCleanup.getAlertDestination(destinationName);
    expect(stored.body.url).toBe(API_URL);
  });

  test('after the refusal the same edit saves and reopens with the new value', {
    tag: ['@alerts', '@destinations', '@staleSave', '@all'],
  }, async () => {
    const dest = pm.alertDestinationsPage;
    await dest.openCustomDestinationForEdit(destinationName, ORIGINAL_URL);
    await pm.apiCleanup.updateAlertDestinationUrl(destinationName, API_URL);
    await dest.setCustomUrl(FORM_URL);
    await dest.clickSaveOnce();
    await dest.expectErrorToast(STALE_TOAST);
    await dest.expectCustomUrlValue(API_URL);

    await dest.setCustomUrl(REDO_URL);
    await dest.clickSaveOnce();
    await dest.expectFormClosed();

    const stored = await pm.apiCleanup.getAlertDestination(destinationName);
    expect(stored.body.url).toBe(REDO_URL);
    await dest.navigateToDestinations();
    await dest.openCustomDestinationForEdit(destinationName, REDO_URL);
  });

  test('a destination nobody else changed saves without a refusal', {
    tag: ['@alerts', '@destinations', '@staleSave', '@all'],
  }, async () => {
    const dest = pm.alertDestinationsPage;
    await dest.openCustomDestinationForEdit(destinationName, ORIGINAL_URL);
    await dest.setCustomUrl(FORM_URL);
    await dest.clickSaveOnce();
    await dest.expectFormClosed();

    await dest.expectNoErrorToast(STALE_TOAST);
    const stored = await pm.apiCleanup.getAlertDestination(destinationName);
    expect(stored.body.url).toBe(FORM_URL);
  });
});
