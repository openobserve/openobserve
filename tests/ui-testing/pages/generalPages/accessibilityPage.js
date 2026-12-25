// Page object for the page-level accessibility scan: opens a page in one theme and scans it once it has settled.

import { expect } from '@playwright/test';
const { axeScan } = require('../../playwright-tests/utils/axe-scan.js');
const { NavRailPage } = require('./navRailPage.js');

export class AccessibilityPage {
  constructor(page) {
    this.page = page;
    this.rail = new NavRailPage(page);
  }

  async isEnterprise() {
    return this.rail.isEnterprise();
  }

  async open(theme, path, indicator, content) {
    await this.page.addInitScript((t) => localStorage.setItem('theme', t), theme);
    await this.rail.gotoWithRetry(path);
    await expect(this.rail.indicator({ indicator })).toBeVisible({ timeout: 60000 });
    if (content) await expect(this.page.locator(content).first()).toBeVisible({ timeout: 60000 });
    await expect(this.page.locator('html')).toHaveClass(theme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/);
    await this.waitContentStable();
  }

  // Loading states have their own colours, so wait until the element count stops changing.
  async waitContentStable() {
    let prev = -1;
    let same = 0;
    await expect
      .poll(async () => {
        const n = await this.page.locator('body *').count();
        same = n === prev ? same + 1 : 0;
        prev = n;
        return same;
      }, { intervals: [500], timeout: 60000 })
      .toBeGreaterThanOrEqual(4);
  }

  async expectNoViolations(label) {
    const { passes, violations } = await axeScan(this.page);
    expect(passes, `${label}: axe checked something`).toBeGreaterThan(0);
    const found = violations.map((v) => `${label} | ${v.rule} | ${v.target} | ${v.reason}`);
    expect(found, `accessibility violations on ${label}`).toEqual([]);
  }
}
