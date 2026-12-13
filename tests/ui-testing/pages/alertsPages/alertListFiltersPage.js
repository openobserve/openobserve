// Copyright 2026 OpenObserve Inc.

import { expect } from '@playwright/test';
const { getOrgIdentifier } = require('../../playwright-tests/utils/cloud-auth.js');

/**
 * AlertListFiltersPage — the Alerts list filters (tag filter, state tiles) and the empty-folder state.
 */
export class AlertListFiltersPage {
  constructor(page) {
    this.page = page;
    this.tagFilter = page.locator('[data-test="alert-list-tag-filter"]');
    this.allStates = page.getByRole('button', { name: /^All states/ });
    this.searchAllFolders = page.locator('[data-test="alert-list-empty-search-all-folders"]');
  }

  row(alertName) {
    return this.page.locator(`[data-test="alert-list-${alertName}-update-alert"]`);
  }

  tagOption(tag) {
    return this.page.locator(`[data-test="alert-list-tag-filter-option"][data-test-value="${tag}"]`);
  }

  async openFolder(folderId) {
    await this.page.goto(`/web/alerts?org_identifier=${getOrgIdentifier()}&folder=${folderId}`);
    await expect(this.tagFilter).toBeVisible({ timeout: 30000 });
    await this.showAllStates();
  }

  /** The list opens on Firing, and seeded alerts never fire. */
  async showAllStates() {
    await this.allStates.click();
    await expect(this.allStates).toHaveAttribute('aria-pressed', 'true');
  }

  /** Clicking a picked tag again unpicks it; the popover stays open on a multi-select, so Escape closes it. */
  async toggleTags(tags) {
    await this.tagFilter.click();
    for (const tag of tags) await this.tagOption(tag).click();
    await this.page.keyboard.press('Escape');
  }

  async openEmptyFolder(folderId) {
    await this.page.goto(`/web/alerts?org_identifier=${getOrgIdentifier()}&folder=${folderId}`);
  }

  async searchAllFoldersFromEmptyFolder() {
    await expect(this.searchAllFolders).toBeVisible({ timeout: 30000 });
    await this.searchAllFolders.click();
  }

  async expectRows(visible, hidden) {
    for (const name of visible) await expect(this.row(name)).toBeVisible({ timeout: 20000 });
    for (const name of hidden) await expect(this.row(name)).toHaveCount(0);
  }
}
