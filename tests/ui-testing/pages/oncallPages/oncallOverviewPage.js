// Copyright 2026 OpenObserve Inc.

import { expect } from '@playwright/test';

/**
 * OnCallOverviewPage — the Overview tab an on-call page opens on: what fired, the rule and the runbook.
 */
export class OnCallOverviewPage {
  constructor(page) {
    this.page = page;
    this.tab = page.locator('[data-test="oncall-response-tab-overview"]');
    this.overview = page.locator('[data-test="oncall-overview"]');
    this.rule = page.locator('[data-test="oncall-overview-rule"]');
    this.runbook = page.locator('[data-test="oncall-overview-runbook"]');
    this.addRunbook = page.locator('[data-test="oncall-overview-add-runbook"]');
  }

  async expectOpenedOnOverview() {
    await expect(this.overview).toBeVisible({ timeout: 45000 });
    await expect(this.tab).toHaveAttribute('aria-selected', 'true');
    await expect(this.rule).toBeVisible({ timeout: 30000 });
    await expect(this.rule).not.toBeEmpty();
  }

  async expectRunbookLink(url) {
    await expect(this.runbook).toBeVisible({ timeout: 30000 });
    await expect(this.runbook).toHaveAttribute('href', url);
    await expect(this.addRunbook).toHaveCount(0);
  }

  async expectAddRunbook() {
    await expect(this.addRunbook).toBeVisible({ timeout: 30000 });
    await expect(this.runbook).toHaveCount(0);
  }
}
