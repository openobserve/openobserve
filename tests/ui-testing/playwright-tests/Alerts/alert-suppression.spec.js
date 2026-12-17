// Copyright 2026 OpenObserve Inc.

const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');
const {
  seedAlertFixtures, deleteAlerts, getAlert, listAlerts, api, urls, realtimeAlert, createAlert, findAlertId, uniq,
} = require('../utils/alerts-api-helpers.js');
const { createFiringSingle, waitFiring, history, pollUntil, shoot } = require('../utils/alert-ack-mute-helpers.js');

// "Suppress When" is enforced by the enterprise server only, like Suppress Repeats.
const SEL = {
  row: '[data-test="alert-suppress-when-row"]',
  realtimeRow: '[data-test="alert-suppress-when-realtime-row"]',
  addFirst: '[data-test="alert-suppression-add-first-condition"]',
  addQueryFirst: '[data-test="alert-suppression-add-first-query"]',
  pickerTrigger: '[data-test="alert-suppression-condition-0-alert_id-trigger"]',
  pickerSearch: '[data-test="alert-suppression-condition-0-alert_id-search"]',
  pickerOption: '[data-test="alert-suppression-condition-0-alert_id-option"]',
  pickerNote: '[data-test="alert-suppression-alert-picker-note"]',
  summary: '[data-test="alert-suppression-summary"]',
  test: '[data-test="alert-suppression-test"]',
  result: '[data-test="alert-suppression-test-result"]',
  queryError: '[data-test="alert-suppression-query-error"]',
  optional: '[data-test="add-alert-section-condition-optional-toggle"]',
  submit: '[data-test="add-alert-submit-btn"]',
};

const editUrl = (id) => `/web/alerts/edit/${id}?org_identifier=${getOrgIdentifier()}&folder=default`;

async function openSuppressWhen(page, id) {
  await page.goto(editUrl(id));
  const toggle = page.locator(SEL.optional).first();
  await expect(toggle).toBeVisible({ timeout: 20000 });
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  const row = page.locator(SEL.row);
  await row.scrollIntoViewIfNeeded();
  await expect(row).toBeVisible({ timeout: 10000 });
  return row;
}

async function isEnterprise(page) {
  const r = await api(page, 'get', `${urls().v2}/alerts/suppression/functions`);
  return r.status() === 200;
}

test.describe.configure({ mode: 'serial' });

test.describe('Suppress When', { tag: ['@alerts', '@alerts-suppression', '@enterprise', '@P1'] }, () => {
  const created = [];

  test.beforeEach(async ({ page }, testInfo) => {
    test.setTimeout(10 * 60 * 1000);
    testLogger.testStart(testInfo.title, testInfo.file);
    await seedAlertFixtures(page);
    await navigateToBase(page);
    test.skip(!(await isEnterprise(page)), 'Suppression rules need an enterprise build');
  });

  test.afterEach(async ({ page }) => {
    await deleteAlerts(page, created);
    created.length = 0;
  });

  test('a rule on a firing alert is saved in the stored shape and withholds the next run', async ({ page }) => {
    const upstream = await createFiringSingle(page, 'sw_upstream', created);
    const checkout = await createFiringSingle(page, 'sw_checkout', created);
    await waitFiring(page, upstream);

    const row = await openSuppressWhen(page, checkout.id);
    await row.locator(SEL.addFirst).click();
    await page.locator(SEL.pickerTrigger).click();
    await page.locator(SEL.pickerSearch).fill(upstream.name);
    await expect(page.locator(SEL.pickerNote)).toBeVisible();
    // The alert being edited is never offered.
    await expect(page.locator(SEL.pickerOption).filter({ hasText: checkout.name })).toHaveCount(0);
    await page.locator(SEL.pickerOption).filter({ hasText: upstream.name }).first().click();
    await expect(page.locator(SEL.summary)).toContainText(`Suppresses when ${upstream.name} is firing.`);

    await page.locator(SEL.test).click();
    await expect(page.locator(SEL.result)).toContainText('Would suppress', { timeout: 30000 });
    await shoot(page, 'suppress-when-test');

    await page.locator(SEL.submit).click();
    await expect.poll(async () => (await getAlert(page, checkout.id))?.suppression ?? null, { timeout: 15000 })
      .toEqual({
        conditions: { match: 'any', items: [{ fn: 'alert_firing', args: { alert_id: upstream.id }, negate: false }] },
      });

    await upstream.feed();
    const runs = await pollUntil(
      page,
      async () => { await checkout.feed(); return history(page, checkout.id); },
      (hits) => hits.some((h) => h.status === 'suppressed' && h.suppressed_by),
      { timeoutMs: 240_000 },
    );
    const suppressed = runs.find((h) => h.status === 'suppressed' && h.suppressed_by);
    expect(JSON.parse(suppressed.suppressed_by)).toMatchObject({ verdict: true });

    // History: the reason in the Suppression column and the breakdown in the run details.
    await page.goto(`/web/alerts/history?org_identifier=${getOrgIdentifier()}&alert_id=${checkout.id}`);
    await expect(page.locator('[data-test="alert-history-rule-suppressed"]').first()).toBeVisible({ timeout: 20000 });
    await page.locator('[data-test="alert-history-view-details"]').first().click();
    await expect(page.locator('[data-test="alert-history-suppression-block"]')).toContainText('Not sent');
    await shoot(page, 'suppress-when-history-details');

    // List: the rule chip and the Suppressed last outcome.
    const item = (await listAlerts(page)).find((a) => a.alert_id === checkout.id || a.name === checkout.name);
    expect(item?.has_suppression).toBe(true);
    await page.goto(`/web/alerts?org_identifier=${getOrgIdentifier()}`);
    await expect(page.locator(`[data-test="alert-list-${checkout.name}-suppression-chip"]`)).toBeVisible({ timeout: 20000 });
  });

  test('an empty query box blocks Save with its own message', async ({ page }) => {
    const alert = await createFiringSingle(page, 'sw_empty_query', created);
    const row = await openSuppressWhen(page, alert.id);
    await row.locator(SEL.addQueryFirst).click();
    await page.locator(SEL.submit).click();
    await expect(page.locator(SEL.queryError)).toContainText('Write a query, or remove the query box');
    await expect(row).toContainText('1 field needs fixing');
    expect((await getAlert(page, alert.id))?.suppression ?? null).toBeNull();
  });

  test('a real-time alert shows the row unavailable, with the reason', async ({ page }) => {
    const name = uniq('sw_realtime');
    const r = await createAlert(page, realtimeAlert(name));
    expect(r.status()).toBe(200);
    const id = await findAlertId(page, name);
    created.push(id);
    await page.goto(editUrl(id));
    // Real-time alerts skip the condition section, so the row sits in the notify section's optional group.
    const toggle = page.locator('[data-test="add-alert-section-notify-optional-toggle"]').first();
    await expect(toggle).toBeVisible({ timeout: 20000 });
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    const row = page.locator(SEL.realtimeRow);
    await row.scrollIntoViewIfNeeded();
    await expect(row).toContainText("Real-time alerts can't be suppressed");
    await expect(row.locator(SEL.addFirst)).toBeDisabled();
  });
});
