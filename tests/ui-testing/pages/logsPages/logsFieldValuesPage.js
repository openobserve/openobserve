// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { expect } from '@playwright/test';

export class LogsFieldValuesPage {
  constructor(page) {
    this.page = page;

    this.valuesPanel = '[data-test="field-values-panel-container"]';
    // OSearchInput renders no data-test of its own, so the wrapper class is the hook.
    this.valueSearchInput = `${this.valuesPanel} .value-search-input-wrap input`;
  }

  expandButton(field) {
    return `[data-test="log-search-expand-${field}-field-btn"]`;
  }

  valuesScroller(field) {
    return `[data-test="o-field-list-expansion-${field}"] [data-test="field-values-panel-scroll"]`;
  }

  valueRowPrefix(field) {
    return `logs-search-subfield-add-${field}-`;
  }

  valueCheckbox(field, key) {
    return this.page.locator(`[data-test="field-values-panel-checkbox-${field}-${key}"] button[role="checkbox"]`);
  }

  // The values list keys rows that lack the field as "\u0000null", which the panel's test id renders as __null__.
  missingValueCheckbox(field) {
    return this.valueCheckbox(field, '__null__');
  }

  async expectValueCheckboxVisible(field, key, timeout = 30000) {
    const box = key === null ? this.missingValueCheckbox(field) : this.valueCheckbox(field, key);
    await expect(box).toBeVisible({ timeout });
  }

  /** `key` null targets the row for records that lack the field. */
  async expectValueChecked(field, key, checked) {
    const box = key === null ? this.missingValueCheckbox(field) : this.valueCheckbox(field, key);
    await expect(box).toHaveAttribute('data-state', checked ? 'checked' : 'unchecked');
  }

  async toggleValue(field, key) {
    await this.valueCheckbox(field, key).click();
  }

  async switchToExcludeMode(field) {
    await this.page
      .locator(`[data-test="o-field-list-expansion-${field}"] [data-test="field-values-panel-exclude-mode-btn"]`)
      .click();
  }

  async openLogs(org, stream, query = "") {
    const filter = query
      ? `&query=${encodeURIComponent(Buffer.from(query).toString("base64"))}`
      : "";
    const url =
      `/web/logs?org_identifier=${org}&stream=${stream}&stream_type=logs` +
      `&period=15m&refresh=0&sql_mode=false&quick_mode=false&show_histogram=true${filter}`;
    await this.page.goto(url, { waitUntil: 'domcontentloaded' });
  }

  async expectValueCount(field, value, count) {
    await expect(
      this.page.locator(
        `[data-test="${this.valueRowPrefix(field)}${value}"] [data-test="field-values-panel-value-count"][title="${count}"]`,
      ),
      `the ${value} value of ${field} counts ${count} rows`,
    ).toBeVisible({ timeout: 30000 });
  }

  async expandField(field) {
    const button = this.page.locator(this.expandButton(field));
    await button.waitFor({ state: 'visible', timeout: 60000 });
    await button.click();
    await this.page
      .locator(this.valuesPanel)
      .first()
      .waitFor({ state: 'visible', timeout: 30000 });
  }

  /** The distinct value keys currently rendered for `field`, in display order. */
  async valueKeys(field) {
    const prefix = this.valueRowPrefix(field);
    return this.page
      .locator(`[data-test^="${prefix}"]`)
      .evaluateAll(
        (elements, len) => elements.map((el) => el.getAttribute('data-test').slice(len)),
        prefix.length,
      );
  }

  async waitForValues(field, timeout = 60000) {
    await expect.poll(async () => (await this.valueKeys(field)).length, { timeout }).toBeGreaterThan(0);
    return this.valueKeys(field);
  }

  /** Waits until the rendered value count holds still, since pages that do not fill the list load on their own. */
  async waitForStableValues(field, timeout = 60000) {
    let previous = -1;
    await expect
      .poll(
        async () => {
          const count = (await this.valueKeys(field)).length;
          const stable = count > 0 && count === previous;
          previous = count;
          return stable;
        },
        { timeout, intervals: [1000] },
      )
      .toBe(true);
    return this.valueKeys(field);
  }

  /** Scrolls the field's values list to its end, which loads the next page. */
  async scrollValuesToEnd(field) {
    const scroller = this.page.locator(this.valuesScroller(field));
    await scroller.waitFor({ state: 'visible', timeout: 30000 });
    await scroller.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
  }

  async waitForMoreThan(field, count, timeout = 60000) {
    await expect.poll(async () => (await this.valueKeys(field)).length, { timeout }).toBeGreaterThan(count);
    return this.valueKeys(field);
  }

  async searchValues(term) {
    const input = this.page.locator(this.valueSearchInput).first();
    await input.waitFor({ state: 'visible', timeout: 30000 });
    await input.fill(term);
  }

  /** Polls until every rendered key contains `term` and at least one is rendered. */
  async waitForValuesMatching(field, term, timeout = 60000) {
    await expect
      .poll(
        async () => {
          const keys = await this.valueKeys(field);
          return keys.length > 0 && keys.every((key) => key.includes(term));
        },
        { timeout },
      )
      .toBe(true);
    return this.valueKeys(field);
  }
}
