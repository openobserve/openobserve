// Copyright 2026 OpenObserve Inc.

const { randomUUID } = require('crypto');
const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const { api, urls } = require('../../utils/alerts-api-helpers.js');

const WEBHOOK_SENTENCE = 'A webhook destination without a payload format can send legacy JSON';

test.describe('Template Kind is not part of normal editing (o2-enterprise#3387)', {
  tag: ['@alerts', '@templates', '@regression', '@all'],
}, () => {
  let pm;
  let templateName;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    templateName = `e2e_kind_${Date.now()}_${randomUUID().slice(0, 8)}`;
    await navigateToBase(page);
    pm = new PageManager(page);
  });

  test.afterEach(async () => {
    await pm.apiCleanup.deleteAlertTemplate(templateName);
  });

  test('a limited template shows the chip and note, and Use for all kinds saves []', { tag: ['@P1'] }, async ({ page }) => {
    const tpl = await api(page, 'post', `${urls().v1}/alerts/templates`, {
      name: templateName, body: '{"text":"{alert_name}"}', type: 'http', title: '', applies_to: ['synthetics', 'downtime'],
    });
    expect(tpl.status(), await tpl.text()).toBe(200);

    await pm.alertTemplatesPage.navigateToTemplates();
    await pm.alertTemplatesPage.waitForTemplateListReady();
    await pm.alertTemplatesPage.filterTemplateList(templateName);
    await expect(pm.alertTemplatesPage.limitedChip(templateName)).toContainText('Limited: Synthetics, Downtime');
    await expect(page.locator('[data-test="template-list-applies-to-filter"]')).toHaveCount(0);

    await pm.alertTemplatesPage.clickEditButton(templateName);
    await expect(page.locator('[data-test="add-template-applies-to"]')).toHaveCount(0);
    await pm.alertTemplatesPage.expectLimitedNote(['Synthetics and Downtime', 'Incident', 'Anomaly', 'On-call', 'prebuilt_default']);
    await pm.alertTemplatesPage.useForAllKinds([WEBHOOK_SENTENCE]);

    expect(await pm.alertTemplatesPage.submitTemplateAndWaitForSave(templateName)).toBe(200);
    expect(await pm.alertTemplatesPage.templateAppliesToViaApi(templateName)).toEqual([]);
  });

  test('an update from the editor keeps a stored limited list', { tag: ['@P1'] }, async ({ page }) => {
    const tpl = await api(page, 'post', `${urls().v1}/alerts/templates`, {
      name: templateName, body: '{"text":"{alert_name}"}', type: 'http', title: '', applies_to: ['synthetics', 'downtime'],
    });
    expect(tpl.status(), await tpl.text()).toBe(200);

    await pm.alertTemplatesPage.navigateToTemplates();
    await pm.alertTemplatesPage.waitForTemplateListReady();
    await pm.alertTemplatesPage.clickEditButton(templateName);
    expect(await pm.alertTemplatesPage.submitTemplateAndWaitForSave(templateName)).toBe(200);
    expect(await pm.alertTemplatesPage.templateAppliesToViaApi(templateName)).toEqual(['synthetics', 'downtime']);
  });
});
