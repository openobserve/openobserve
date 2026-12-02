import { expect } from '@playwright/test';

export class LogsDrillDownPage {
  constructor(page) {
    this.page = page;
    this.toggle = '[data-test="logs-drilldown-toggle"]';
    this.drillDownPage = '[data-test="logs-drill-down-page"]';
    this.dimensionSidebar = '[data-test="dimension-selector-sidebar"]';
    this.anyDimensionCheckbox = '[data-test^="dimension-checkbox-"]';
  }

  async openDrillDown() {
    await this.page.locator(this.toggle).click();
    await expect(this.page.locator(this.drillDownPage)).toBeVisible({ timeout: 15000 });
  }

  async waitForDrillDownDashboard() {
    await expect(
      this.page.locator(this.dimensionSidebar),
      'the Drill down dimension list must load',
    ).toBeVisible({ timeout: 30000 });
  }

  dimensionCheckbox(field) {
    return this.page.locator(`[data-test="dimension-checkbox-${field}"]`);
  }

  async isDimensionSelected(field) {
    return this.dimensionCheckbox(field).evaluate((el) => {
      const box = el.matches('[role=checkbox]') ? el : el.querySelector('[role=checkbox]');
      return box?.getAttribute('aria-checked') === 'true';
    });
  }

  /** Clicks the dimension's name, not its checkbox. */
  async clickDimensionName(field) {
    const row = this.page.locator('li.dimension-list-item', { has: this.dimensionCheckbox(field) });
    await row.locator('.dimension-label').click();
  }

  async selectedDimensionNames() {
    return this.page.locator(this.anyDimensionCheckbox).evaluateAll((els) =>
      els
        .filter(
          (el) =>
            (el.matches('[role=checkbox]') ? el : el.querySelector('[role=checkbox]'))?.getAttribute('aria-checked') === 'true',
        )
        .map((el) => el.getAttribute('data-test').replace('dimension-checkbox-', '')),
    );
  }
}
