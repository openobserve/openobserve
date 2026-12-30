import { expect } from '@playwright/test';
const { getOrgIdentifier } = require('../../playwright-tests/utils/cloud-auth.js');

export class AlertSourcesPage {
  constructor(page) {
    this.page = page;
    this.listTitle = '[data-test="alert-sources-list-title"]';
    this.loadErrorState = '[data-test="alert-sources-load-error"]';
    this.emptyState = '[data-test="alert-sources-empty-state"]';
    this.addButton = '[data-test="alert-sources-add-btn"]';
    this.integrationsUrlPart = '/incidents/integrations';
  }

  /** Answers the integrations list with 500 until `restoreList` is called. */
  async failList() {
    this.listFailure = (route) =>
      route.request().method() === 'GET' && !/\/senders/.test(route.request().url())
        ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"message":"boom"}' })
        : route.fallback();
    await this.page.route(`**${this.integrationsUrlPart}*`, this.listFailure);
  }

  async restoreList() {
    await this.page.unroute(`**${this.integrationsUrlPart}*`, this.listFailure);
  }

  async goto() {
    const org = process.env.ORGNAME || getOrgIdentifier();
    const base = (process.env.ZO_BASE_URL || '').replace(/\/+$/, '');
    await this.page.goto(`${base}/web/alert-sources?org_identifier=${org}`);
    await expect(this.page.locator(this.listTitle)).toBeVisible({ timeout: 30000 });
  }

  async expectLoadError() {
    await expect(this.page.locator(this.loadErrorState)).toBeVisible({ timeout: 30000 });
    await expect(this.page.locator(this.emptyState)).toHaveCount(0);
    await expect(this.page.locator(this.addButton)).toBeVisible();
  }

  async clickRetry() {
    const refetch = this.page.waitForResponse(
      (r) => r.url().includes(this.integrationsUrlPart) && r.request().method() === 'GET' && r.status() === 200,
    );
    await this.page.locator(this.loadErrorState).getByRole('button').click();
    await refetch;
  }

  async expectLoadErrorGone() {
    await expect(this.page.locator(this.loadErrorState)).toHaveCount(0);
  }

  async expectSectionTabs() {
    await expect(this.page.locator('[data-test="alert-section-tab-alertSources"]')).toHaveAttribute('aria-selected', 'true');
    await expect(this.page.locator('[data-test^="alert-section-tab-"][role="tab"]').last()).toHaveAttribute(
      'data-test',
      'alert-section-tab-alertSources',
    );
    await expect(this.page.locator(this.listTitle)).toHaveText('Alerts');
  }

  async openRowMenu() {
    await this.page.locator('[data-test="alert-sources-row-more-actions"]').first().click();
    await expect(this.page.getByRole('menu')).toBeVisible();
  }

  async expectRowMenu(labels) {
    await expect(this.page.getByRole('menu').getByRole('menuitem')).toHaveText(labels);
  }

  /** Picks a copy item from the open menu and returns what landed on the clipboard. */
  async copyFromRowMenu(label) {
    await this.page.getByRole('menuitem', { name: label, exact: true }).click();
    return this.page.evaluate(() => navigator.clipboard.readText());
  }

  async openAddDialog() {
    await this.page.locator(this.addButton).click();
    await expect(this.page.locator('[data-test="add-alert-source-drawer"]')).toBeVisible();
  }

  async expectUnnumberedStepTitles() {
    const drawer = this.page.locator('[data-test="add-alert-source-drawer"]');
    for (const title of ['Create a webhook', 'Paste the URL and token', 'Send a test alert']) {
      await expect(drawer.getByText(title, { exact: true })).toBeVisible();
    }
  }

  async rowActionColor(action) {
    const button = this.page.locator(`[data-test^="alert-sources-${action}-"]`).first();
    await expect(button).toBeVisible();
    return button.evaluate((el) => getComputedStyle(el).color);
  }
}
