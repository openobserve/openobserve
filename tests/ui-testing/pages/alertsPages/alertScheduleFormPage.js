// Copyright 2026 OpenObserve Inc.

import { expect } from '@playwright/test';
const { getOrgIdentifier } = require('../../playwright-tests/utils/cloud-auth.js');

/**
 * AlertScheduleFormPage — the scheduled-alert schedule fields (Check every, its unit, Cron).
 */
export class AlertScheduleFormPage {
  constructor(page) {
    this.page = page;
    this.submit = page.locator('[data-test="add-alert-submit-btn"]');
    this.checkEvery = page.getByRole('spinbutton', { name: 'Check every', exact: true });
    this.checkEveryUnit = page.getByRole('combobox', { name: 'Check every unit' });
    this.cron = page.getByRole('textbox', { name: 'Cron', exact: true });
  }

  async openNewAlert({ folder = 'default' } = {}) {
    await this.page.goto(`/web/alerts?org_identifier=${getOrgIdentifier()}&action=add&folder=${folder}`);
    await expect(this.submit).toBeVisible({ timeout: 30000 });
    await expect(this.checkEvery).toBeVisible({ timeout: 30000 });
  }

  async selectCheckEveryUnit(label) {
    await this.checkEveryUnit.click();
    await this.page.getByRole('option', { name: label, exact: true }).click();
    await expect(this.checkEveryUnit).toContainText(label);
  }

  async setCheckEvery(value, unit) {
    // Switching the unit rewrites the number, so the unit goes first.
    await this.selectCheckEveryUnit(unit);
    await this.checkEvery.fill(String(value));
    await this.checkEvery.blur();
    await expect(this.checkEvery).toHaveValue(String(value));
  }

  async switchCheckEveryToCron() {
    await this.selectCheckEveryUnit('Cron');
    await expect(this.cron).toBeVisible();
  }

  async expectCron(expression) {
    await expect(this.cron).toHaveValue(expression);
  }
}
