// Page object for the phone, tablet and laptop layout checks: header, page titles, actions and dialogs.

import { expect } from '@playwright/test';

// Sub-pixel rounding and scrollbar rounding leave up to a pixel of slack.
const TOLERANCE = 1;
const HEADER_CONTROLS = [
  'header-command-palette',
  'navbar-organizations-select',
  'header-my-account-profile-icon',
];

// Rendered only on some builds or configs, so they count only when present in the DOM.
const CONDITIONAL_HEADER_CONTROLS = [
  'header-openobserve-logo',
  'solution-switcher',
  'menu-link-ai-item',
  'menu-link-ai-locked',
];

export const LIST_PAGES = [
  { name: 'alerts', path: '/alerts', action: '[data-test="alert-list-add-alert-btn"]' },
  { name: 'dashboards', path: '/dashboards', action: '[data-test="dashboard-new"]' },
  { name: 'reports', path: '/reports', action: '[data-test="report-list-add-report-btn"]' },
  { name: 'pipelines', path: '/pipeline/pipelines', action: '[data-test="pipeline-list-add-pipeline-btn"]' },
];

export const VIEWPORTS = {
  phone: { width: 360, height: 800 },
  tablet: { width: 768, height: 900 },
  midWidth: { width: 1100, height: 800 },
  laptop: { width: 1280, height: 800 },
  landscape: { width: 800, height: 360 },
};

export class ResponsiveLayoutPage {
  constructor(page) {
    this.page = page;
    this.header = page.locator('header.o2-app-header');
    this.pageTitle = page.getByRole('heading', { level: 1 }).first();
    this.mobileNavToggle = page.locator('[data-test="header-mobile-nav-toggle"]');
    this.assistantButton = page.locator('[data-test="menu-link-ai-item"]').first();
    this.assistantGate = page
      .locator(
        '[data-test="assistant-header-gate-dialog"], [data-test="assistant-header-gate-sheet"], [data-test="assistant-gate-popover"]',
      )
      .filter({ visible: true })
      .first();
    this.newDashboardBtn = page.locator('[data-test="dashboard-new"]');
    this.addDashboardDialog = page.locator('[data-test="dashboard-add-dialog"]');
    this.dashboardNameInput = page.locator('[data-test="add-dashboard-name-field"]');
    this.dashboardCancelBtn = this.addDashboardDialog.locator('[data-test="o-dialog-secondary-btn"]');
  }

  headerControl(dataTest) {
    return this.header.locator(`[data-test="${dataTest}"]`).first();
  }

  url(path) {
    const base = (process.env.ZO_BASE_URL || '').replace(/\/+$/, '');
    const org = process.env.ORGNAME || 'default';
    const sep = path.includes('?') ? '&' : '?';
    return `${base}/web${path}${sep}org_identifier=${org}`;
  }

  async open(path, readyLocator) {
    await this.page.goto(this.url(path), { waitUntil: 'domcontentloaded' });
    await expect(readyLocator).toBeVisible({ timeout: 60000 });
  }

  async setViewport({ width, height }) {
    await this.page.setViewportSize({ width, height });
  }

  viewportSize() {
    return this.page.viewportSize();
  }

  // Waits for a resize or slide-in transition to end by watching the box stop moving.
  async waitBoxStable(locator) {
    let prev = '';
    let same = 0;
    await expect
      .poll(
        async () => {
          const cur = JSON.stringify(await locator.boundingBox());
          same = cur === prev ? same + 1 : 0;
          prev = cur;
          return same >= 4;
        },
        { intervals: [100], timeout: 10000 },
      )
      .toBe(true);
  }

  async isInsideViewport(locator) {
    const box = await locator.boundingBox();
    const { width, height } = this.viewportSize();
    if (!box) return false;
    return (
      box.x >= -TOLERANCE &&
      box.y >= -TOLERANCE &&
      box.x + box.width <= width + TOLERANCE &&
      box.y + box.height <= height + TOLERANCE
    );
  }

  // Waits out the assistant skeleton so a late-mounting control is not mistaken for an absent one.
  async headerControlNames() {
    await expect(this.headerControl('header-my-account-profile-icon')).toBeVisible();
    await expect(this.page.locator('[data-test="assistant-header-skeleton"]')).toHaveCount(0);
    const names = [...HEADER_CONTROLS];
    for (const name of CONDITIONAL_HEADER_CONTROLS) {
      if ((await this.header.locator(`[data-test="${name}"]`).count()) > 0) names.push(name);
    }
    return names;
  }

  async headerControlBoxes() {
    const names = await this.headerControlNames();
    for (const name of names) await expect(this.headerControl(name), `${name} is rendered`).toBeVisible();
    const read = async () => {
      const boxes = {};
      for (const name of names) boxes[name] = await this.headerControl(name).boundingBox();
      return boxes;
    };
    // Controls reflow for a moment after a resize, so measure only once every box has stopped moving.
    let prev = '';
    let same = 0;
    await expect
      .poll(
        async () => {
          const cur = JSON.stringify(await read());
          same = cur === prev ? same + 1 : 0;
          prev = cur;
          return same >= 4;
        },
        { intervals: [100], timeout: 10000 },
      )
      .toBe(true);
    return JSON.parse(prev);
  }

  // Returns the pairs of header controls whose boxes intersect by more than the tolerance.
  async overlappingHeaderControls() {
    const boxes = await this.headerControlBoxes();
    const names = Object.keys(boxes);
    const hits = [];
    for (let i = 0; i < names.length; i++) {
      for (let j = i + 1; j < names.length; j++) {
        const a = boxes[names[i]];
        const b = boxes[names[j]];
        const dx = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
        const dy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
        if (dx > TOLERANCE && dy > TOLERANCE) hits.push(`${names[i]} x ${names[j]}`);
      }
    }
    return hits;
  }

  async headerControlsOutsideViewport() {
    const out = [];
    for (const name of await this.headerControlNames()) {
      if (!(await this.isInsideViewport(this.headerControl(name)))) out.push(name);
    }
    return out;
  }

  // True when the page scrolls sideways, which means something is wider than the window.
  async pageOverflowsHorizontally() {
    return this.page.evaluate(
      (tolerance) => document.documentElement.scrollWidth > window.innerWidth + tolerance,
      TOLERANCE,
    );
  }

  // The toggle is the phone's main nav; from the md breakpoint (768px) up it stays in the DOM but is hidden.
  async mobileNavToggleReachable() {
    return (await this.mobileNavToggle.isVisible()) && (await this.isInsideViewport(this.mobileNavToggle));
  }

  // True when the heading's text is clipped by ellipsis or overflow instead of wrapping.
  async isTitleClipped(title = this.pageTitle) {
    return title.evaluate((el) => {
      const style = getComputedStyle(el);
      return (
        el.scrollWidth > el.clientWidth + 1 ||
        el.scrollHeight > el.clientHeight + 1 ||
        (style.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth)
      );
    });
  }

  // The primary action lives in the header's actions slot, which never folds into the more menu.
  async isPrimaryActionReachable(selector) {
    const action = this.page.locator(selector);
    return (await action.isVisible()) && (await this.isInsideViewport(action));
  }

  // Forces the locked state: an entitled build reads this answer, so the gate shows without depending on the license.
  async stubAssistantLocked() {
    await this.page.route('**/api/*/ai/capabilities', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ gate: 'off_for_org', can_chat: false }) }),
    );
  }

  // Returns null when the build renders no assistant button, so the caller can skip instead of timing out.
  async assistantStateAfterLoad(path) {
    await this.page.goto(this.url(path), { waitUntil: 'domcontentloaded' });
    await expect(this.headerControl('header-my-account-profile-icon')).toBeVisible({ timeout: 60000 });
    await expect(this.page.locator('[data-test="assistant-header-skeleton"]')).toHaveCount(0);
    if ((await this.assistantButton.count()) === 0) return null;
    return this.assistantButton.getAttribute('data-state');
  }

  async openAssistantGate() {
    await this.assistantButton.click();
    await expect(this.assistantGate).toBeVisible({ timeout: 15000 });
    await this.waitBoxStable(this.assistantGate);
  }

  async openAddDashboardDialog() {
    await this.newDashboardBtn.click();
    await expect(this.addDashboardDialog).toBeVisible();
    await expect(this.dashboardNameInput).toBeVisible();
    await this.waitBoxStable(this.addDashboardDialog);
  }

  async typeDashboardName(name) {
    await this.dashboardNameInput.fill(name);
    await expect(this.dashboardNameInput).toHaveValue(name);
  }

  // Marks the input element so a later check can tell a re-render from the same node.
  async markDashboardNameInput() {
    await this.dashboardNameInput.evaluate((el) => {
      el.dataset.resizeMark = 'kept';
    });
  }

  async dashboardNameInputMark() {
    return this.dashboardNameInput.evaluate((el) => el.dataset.resizeMark ?? null);
  }

  async cancelAddDashboard() {
    await this.dashboardCancelBtn.click();
    await expect(this.addDashboardDialog).toBeHidden();
  }
}
