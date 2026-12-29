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
}
