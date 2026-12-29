import { expect } from '@playwright/test';
const { getOrgIdentifier } = require('../../playwright-tests/utils/cloud-auth.js');

export class AlertSourcesPage {
  constructor(page) {
    this.page = page;
    this.listTitle = '[data-test="alert-sources-list-title"]';
    this.addButton = '[data-test="alert-sources-add-btn"]';
  }

  async goto() {
    const org = process.env.ORGNAME || getOrgIdentifier();
    const base = (process.env.ZO_BASE_URL || '').replace(/\/+$/, '');
    await this.page.goto(`${base}/web/alert-sources?org_identifier=${org}`);
    await expect(this.page.locator(this.listTitle)).toBeVisible({ timeout: 30000 });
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
