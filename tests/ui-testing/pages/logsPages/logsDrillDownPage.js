import { expect } from '@playwright/test';

/** The Logs Drill down tab: a field-list sidebar whose checkboxes filter a grid of field panels. */
export class LogsDrillDownPage {
  constructor(page) {
    this.page = page;
    this.toggle = '[data-test="logs-drilldown-toggle"]';
    this.drillDownPage = '[data-test="logs-drill-down-page"]';
    this.dimensionSidebar = '[data-test="logs-drilldown-dimensions"]';
    this.anyDimensionCheckbox = '[data-test^="logs-drilldown-dimension-checkbox-"]';
    this.card = '[data-test="logs-drilldown-card"]';
  }

  async openDrillDown() {
    await this.page.locator(this.toggle).click();
    await expect(this.page.locator(this.drillDownPage)).toBeVisible({ timeout: 15000 });
  }

  async waitForDrillDownDashboard() {
    await expect(
      this.page.locator(this.dimensionSidebar),
      'the Drill down field list must load',
    ).toBeVisible({ timeout: 30000 });
    await expect(
      this.page.locator(this.card).first(),
      'the Drill down field panels must load',
    ).toBeVisible({ timeout: 30000 });
  }

  /** The "Run a query to start Drill down" state shown while the shown query has not been run. */
  runQueryPrompt() {
    return this.page.locator('[data-test="logs-drill-down-apply-search-text"]');
  }

  panelCards() {
    return this.page.locator(this.card);
  }

  dimensionCheckbox(field) {
    return this.page.locator(`[data-test="logs-drilldown-dimension-checkbox-${field}"]`);
  }

  async isDimensionSelected(field) {
    return this.dimensionCheckbox(field).evaluate((el) => {
      const box = el.matches('[role=checkbox]') ? el : el.querySelector('[role=checkbox]');
      return box?.getAttribute('aria-checked') === 'true';
    });
  }

  /** Clicks the field's name in the sidebar row, which toggles it like its checkbox. */
  async clickDimensionName(field) {
    await this.page.locator(`[data-test="logs-drilldown-dimension-${field}"]`).click();
  }

  async selectedDimensionNames() {
    return this.page.locator(this.anyDimensionCheckbox).evaluateAll((els) =>
      els
        .filter(
          (el) =>
            (el.matches('[role=checkbox]') ? el : el.querySelector('[role=checkbox]'))?.getAttribute('aria-checked') === 'true',
        )
        .map((el) => el.getAttribute('data-test').replace('logs-drilldown-dimension-checkbox-', '')),
    );
  }

  /** "categorical" or "numeric": how a field's panel charts it, or null without a panel. */
  async panelKind(field) {
    const card = this.page.locator(`${this.card}[data-field="${field}"]`);
    return (await card.count()) === 0 ? null : card.first().getAttribute('data-kind');
  }

  /** Fields that currently have a panel in the grid, in grid order. */
  async panelFields() {
    return this.page.locator(this.card).evaluateAll((els) => els.map((el) => el.getAttribute('data-field')));
  }
}
