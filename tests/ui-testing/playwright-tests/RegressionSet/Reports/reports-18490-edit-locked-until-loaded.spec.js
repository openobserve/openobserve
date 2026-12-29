// Copyright 2026 OpenObserve Inc.

// #18490: a report opened for edit by its URL is locked until the saved report loads, then saves it.

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { createReportViaApi } = require('../../../pages/reportsPages/reportCreation.js');

test.describe('Report edit is locked until loaded (#18490)', { tag: ['@bug-18490', '@P2', '@regression', '@reportsRegression'] }, () => {
  let pm;
  let reportName;
  let hold;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    reportName = `e2e_18490_${Date.now()}`;
    hold = null;
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterEach(async () => {
    hold?.release();
    await pm.apiCleanup.deleteReport(reportName).catch((e) =>
      testLogger.warn(`Report cleanup failed for ${reportName}: ${e.message}`)
    );
  });

  test('the form is locked while the report loads, then shows it and saves an edit', async () => {
    const result = await createReportViaApi(pm.apiCleanup, reportName);
    expect(result.success, `Precondition: report ${reportName} must be created - ${result.error}`).toBe(true);

    hold = await pm.reportsPage.openEditHoldingLoad(reportName);
    await pm.reportsPage.expectEditFormLocked();

    hold.release();
    await pm.reportsPage.expectNameLoaded(reportName);
    await pm.reportsPage.expectEditFormUnlocked();

    const saved = await pm.reportsPage.setDescriptionAndSave('saved after load');
    expect(saved.status(), await saved.text()).toBe(200);

    const stored = (await pm.apiCleanup.fetchReports()).find((r) => r.name === reportName);
    expect(stored.description).toBe('saved after load');
  });
});
