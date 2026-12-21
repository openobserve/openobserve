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

import { expect } from "@playwright/test";
import DashboardShareExportPage from "./dashboard-share-export";
const { getOrgIdentifier } = require("../../playwright-tests/utils/cloud-auth.js");

const PANEL = '[data-test="dashboards-public-links-panel"]';
const SEL = {
  panelTable: (panelId) =>
    `[data-test="dashboard-panel-container"][data-test-panel-id="${panelId}"] [data-test="dashboard-panel-table"]`,
  defaultRangeOption: (rangeKey) =>
    `[data-test="dashboards-public-links-panel-default-select-option"][data-test-value="${rangeKey}"]`,
  row: (linkId, suffix) => `${PANEL} [data-test="dashboards-public-links-panel-${linkId}-${suffix}"]`,
  // Row menus render in a portal outside the drawer, so their items are not scoped to it.
  rowMenuItem: (linkId, item) => `[data-test="dashboards-public-links-panel-${linkId}-${item}"]`,
  successToast: (message) => `[data-test-variant="success"][data-test-message*="${message}"]`,
  errorToast: '[data-test-variant="error"]',
  confirmDialog: '[data-test="confirm-dialog-provider"]',
  confirmPrimaryBtn: '[data-test="confirm-dialog-provider"] [data-test="o-dialog-primary-btn"]',
  confirmSecondaryBtn: '[data-test="confirm-dialog-provider"] [data-test="o-dialog-secondary-btn"]',
  orgList: '[data-test="dashboards-public-links-table"]',
  orgSearch: '[data-test="dashboards-public-links-search-field"]',
  orgRefreshBtn: '[data-test="dashboards-public-links-refresh-btn"]',
  orgRow: (linkId, suffix) => `[data-test="dashboards-public-links-${linkId}-${suffix}"]`,
  viewerTitle: '[data-test="dashboards-public-dashboard-title"]',
  viewerError: '[data-test="dashboards-public-dashboard-error"]',
  viewerRangeBtn: '[data-test="dashboards-public-dashboard-preset-btn"]',
  viewerTab: (tabId) => `[data-test="dashboard-tab-${tabId}"]`,
  viewerWindow: '[data-test="dashboards-public-dashboard-window"]',
  viewerNextRefresh: '[data-test="dashboards-public-dashboard-next-refresh"]',
  timezoneTrigger: '[data-test="dashboards-public-dashboard-timezone-trigger"]',
  timezoneSearch: '[data-test="dashboards-public-dashboard-timezone-search"]',
  timezoneOption: (tz) => `[data-test="dashboards-public-dashboard-timezone-option"][data-test-value="${tz}"]`,
  viewerRangeOption: (rangeKey) => `[data-test="dashboards-public-dashboard-preset-${rangeKey}"]`,
  frozenVariable: (name) => `[data-test="variable-selector-${name}-field"]`,
};

/** A list re-render can close a row menu just after it opens, so opening and clicking retry together. */
async function clickPortalMenuItem(menuBtn, menuItem) {
  await expect(async () => {
    if (!(await menuItem.isVisible())) await menuBtn.click();
    await menuItem.click({ timeout: 2000 });
  }).toPass({ timeout: 20000, intervals: [500, 1000, 2000] });
}

/** Link lists are fetched once when shown, so a change made elsewhere needs a refresh before it shows. */
async function expectAfterRefresh(refreshBtn, assertion, timeout = 45000) {
  await expect(async () => {
    await refreshBtn.click();
    await assertion();
  }).toPass({ timeout, intervals: [1000, 2000, 3000] });
}

async function expectSuccessToast(page, message) {
  await expect(page.locator(SEL.successToast(message))).toBeVisible({ timeout: 15000 });
}

const VIEWER_MESSAGES = {
  notAvailable: "This link doesn't exist or was turned off",
  unavailable: "This dashboard is turned off right now",
  expired: "This link has expired",
};

/** The Public links drawer of one dashboard: its link list, create/edit form and row actions. */
export class PublicLinksPanelPage {
  constructor(page) {
    this.page = page;
    this.shareExport = new DashboardShareExportPage(page);
    this.panel = page.locator(PANEL);
    this.form = page.locator(`${PANEL} [data-test="dashboards-public-links-panel-form"]`);
    this.list = page.locator(`${PANEL} [data-test="dashboards-public-links-panel-list"]`);
    this.nameInput = page.locator(`${PANEL} [data-test="dashboards-public-links-panel-name-input-field"]`);
    this.addRangeBtn = page.locator(`${PANEL} [data-test="dashboards-public-links-panel-add-range-btn"]`);
    this.rangePickers = page.locator(`${PANEL} [data-test^="dashboards-public-links-panel-range-"][data-test$="-picker"]`);
    this.defaultSelect = page.locator(`${PANEL} [data-test="dashboards-public-links-panel-default-select-trigger"]`);
    this.submitBtn = page.locator(`${PANEL} [data-test="o-drawer-primary-btn"]`);
    this.created = page.locator(`${PANEL} [data-test="dashboards-public-links-panel-created"]`);
    this.createdStatus = page.locator(`${PANEL} [data-test="dashboards-public-links-panel-created-status"]`);
    this.createdUrl = page.locator(`${PANEL} [data-test="dashboards-public-links-panel-created-url-field"]`);
    this.backBtn = page.locator(`${PANEL} [data-test="dashboards-public-links-panel-back-btn"]`);
    this.refreshListBtn = page.locator(`${PANEL} [data-test="dashboards-public-links-panel-refresh-btn"]`);
    this.newLinkBtn = page.locator(`${PANEL} [data-test="dashboards-public-links-panel-new-btn"]`);
    this.nameError = page.locator(`${PANEL} [data-test="dashboards-public-links-panel-name-input-error"]`);
    this.cancelBtn = page.locator(`${PANEL} [data-test="o-drawer-secondary-btn"]`);
    this.confirmDialog = page.locator(SEL.confirmDialog);
    this.confirmBtn = page.locator(SEL.confirmPrimaryBtn);
    this.confirmCancelBtn = page.locator(SEL.confirmSecondaryBtn);
    this.errorToast = page.locator(SEL.errorToast);
  }

  /** Opens the dashboard and waits for its panel, since the share menu needs the loaded dashboard. */
  async openDashboard(url, panelId) {
    await this.page.goto(url);
    await expect(this.page.locator(SEL.panelTable(panelId))).toBeVisible({ timeout: 60000 });
  }

  /** The drawer opens from the dashboard's share menu, which the share/export page object already drives. */
  async openDrawerOn(url, panelId) {
    await this.openDashboard(url, panelId);
    await this.shareExport.openPublicLinksPanel();
  }

  async expectDashboardPanelText(panelId, text) {
    await expect(this.page.locator(SEL.panelTable(panelId))).toContainText(text, { timeout: 60000 });
  }

  /** The drawer opens on the form when the dashboard has no links yet, else on the list. */
  async waitForForm() {
    await expect(this.form).toBeVisible({ timeout: 30000 });
  }

  async waitForList() {
    await expect(this.list).toBeVisible({ timeout: 30000 });
  }

  async fillName(name) {
    await this.nameInput.fill(name);
  }

  async expectName(name) {
    await expect(this.nameInput).toHaveValue(name);
  }

  /** Add appends the first common range not listed yet and opens its picker, which Escape closes unchanged. */
  async addRange() {
    const count = await this.rangePickers.count();
    await this.addRangeBtn.click();
    await expect(this.rangePickers).toHaveCount(count + 1);
    await this.page.keyboard.press("Escape");
  }

  async chooseDefaultRange(rangeKey) {
    await this.defaultSelect.click();
    await this.page.locator(SEL.defaultRangeOption(rangeKey)).click();
    await expect(this.defaultSelect).toHaveAttribute("data-test-selected-value", rangeKey);
  }

  async submit() {
    await expect(this.submitBtn).toBeEnabled({ timeout: 30000 });
    await this.submitBtn.click();
  }

  /** The address an anonymous viewer opens, as the created view shows it. */
  async createdLinkUrl() {
    await expect(this.created).toBeVisible({ timeout: 30000 });
    await expect(this.createdUrl).toHaveValue(/\/public\/dashboards\/[^/?#]+$/);
    return this.createdUrl.inputValue();
  }

  async expectCreatedStatus(label) {
    await expect(this.createdStatus).toHaveText(label);
  }

  async backToList() {
    await this.backBtn.click();
    await this.waitForList();
  }

  async expectListed(name) {
    await expect(this.list).toContainText(name, { timeout: 30000 });
  }

  row(linkId, suffix) {
    return this.page.locator(SEL.row(linkId, suffix));
  }

  async expectRowGone(linkId) {
    await expect(this.row(linkId, "status")).toHaveCount(0, { timeout: 30000 });
  }

  async expectStatus(linkId, label, { timeout = 45000 } = {}) {
    await expectAfterRefresh(this.refreshListBtn, () => expect(this.row(linkId, "status")).toHaveText(label, { timeout: 3000 }), timeout);
  }

  async pause(linkId) {
    await this.row(linkId, "pause-btn").click();
    await this.expectToast("Link paused");
  }

  async resume(linkId) {
    await this.row(linkId, "resume-btn").click();
    await this.expectToast("Link resumed");
  }

  async edit(linkId) {
    await this.row(linkId, "edit-btn").click();
    await this.waitForForm();
  }

  async clickRowMenuItem(linkId, item) {
    await clickPortalMenuItem(this.row(linkId, "menu-btn"), this.page.locator(SEL.rowMenuItem(linkId, item)));
  }

  async refreshOnNextView(linkId) {
    await this.clickRowMenuItem(linkId, "refresh-menu");
    await this.expectToast("The link refreshes on its next view");
  }

  async revoke(linkId) {
    await this.clickRowMenuItem(linkId, "revoke-menu");
    await this.confirmBtn.click();
    await this.expectToast("Public link revoked and deleted");
  }

  async expectToast(message) {
    await expectSuccessToast(this.page, message);
  }

  async startNewLink() {
    await this.newLinkBtn.click();
    await this.waitForForm();
  }

  async expectNameRequired() {
    await expect(this.nameError).toBeVisible();
    await expect(this.created).toBeHidden();
  }

  async expectRangeCount(count) {
    await expect(this.rangePickers).toHaveCount(count);
  }

  /** The form allows ten ranges; at the cap the Add button goes away. */
  async addRangesUntilCapped() {
    while (await this.addRangeBtn.isVisible()) await this.addRange();
  }

  async expectAddRangeHidden() {
    await expect(this.addRangeBtn).toBeHidden();
  }

  async cancelForm() {
    await this.cancelBtn.click();
  }

  async expectUnsavedChangesPrompt() {
    await expect(this.confirmDialog).toContainText("Unsaved changes");
  }

  async keepEditing() {
    await this.confirmCancelBtn.click();
    await expect(this.confirmDialog).toBeHidden();
    await this.waitForForm();
  }

  async discardChanges() {
    await this.confirmBtn.click();
  }

  async expectClosed() {
    await expect(this.panel).toBeHidden({ timeout: 15000 });
  }

  async expectRefused(message) {
    await expect(this.errorToast.filter({ hasText: message })).toBeVisible({ timeout: 15000 });
    await expect(this.created).toBeHidden();
  }
}

/** The org-wide Public links page (Dashboards, "Public dashboards" folder). */
export class OrgPublicLinksPage {
  constructor(page) {
    this.page = page;
    this.table = page.locator(SEL.orgList);
    this.search = page.locator(SEL.orgSearch);
    this.refreshBtn = page.locator(SEL.orgRefreshBtn);
    this.confirmBtn = page.locator(SEL.confirmPrimaryBtn);
  }

  async goto() {
    await this.page.goto(`/web/dashboards?org_identifier=${getOrgIdentifier()}&folder=__public_links__`);
    await expect(this.table).toBeVisible({ timeout: 30000 });
  }

  async searchFor(text) {
    await this.search.fill(text);
  }

  row(linkId, suffix) {
    return this.page.locator(SEL.orgRow(linkId, suffix));
  }

  async expectListed(linkId, name) {
    await expectAfterRefresh(this.refreshBtn, () => expect(this.row(linkId, "name")).toHaveText(name, { timeout: 3000 }));
  }

  async expectNotListed(linkId) {
    await expect(this.row(linkId, "name")).toHaveCount(0, { timeout: 30000 });
  }

  async expectDashboard(linkId, title) {
    await expect(this.row(linkId, "dashboard")).toContainText(title);
  }

  async expectStatus(linkId, label) {
    await expectAfterRefresh(this.refreshBtn, () => expect(this.row(linkId, "status")).toHaveText(label, { timeout: 3000 }));
  }

  /** Editing opens the link's form in the Public links drawer, so the drawer page object takes over. */
  async edit(linkId) {
    await this.row(linkId, "edit-btn").click();
  }

  async pause(linkId) {
    await this.row(linkId, "pause-btn").click();
    await expectSuccessToast(this.page, "Link paused");
  }

  async resume(linkId) {
    await this.row(linkId, "resume-btn").click();
    await expectSuccessToast(this.page, "Link resumed");
  }

  async openDashboard(linkId, dashboardId) {
    await clickPortalMenuItem(this.row(linkId, "menu-btn"), this.row(linkId, "dashboard-menu"));
    await expect(this.page).toHaveURL(new RegExp(`/dashboards/view\\?.*dashboard=${dashboardId}`), { timeout: 30000 });
  }

  async revoke(linkId) {
    await clickPortalMenuItem(this.row(linkId, "menu-btn"), this.row(linkId, "revoke-menu"));
    await this.confirmBtn.click();
    await expectSuccessToast(this.page, "Public link revoked and deleted");
  }
}

/** The anonymous public page at /web/public/dashboards/{slug}. */
export class PublicDashboardViewerPage {
  constructor(page) {
    this.anonymousContext = null;
    this.bind(page);
  }

  bind(page) {
    this.page = page;
    this.title = page.locator(SEL.viewerTitle);
    this.error = page.locator(SEL.viewerError);
    this.rangeBtn = page.locator(SEL.viewerRangeBtn);
    this.windowLabel = page.locator(SEL.viewerWindow);
    this.nextRefresh = page.locator(SEL.viewerNextRefresh);
    this.timezoneTrigger = page.locator(SEL.timezoneTrigger);
    this.timezoneSearch = page.locator(SEL.timezoneSearch);
  }

  /** Moves this page object onto a new browser with no session, as someone the link was shared with. */
  async openAsAnonymous(browser, url) {
    await this.closeAnonymous();
    this.anonymousContext = await browser.newContext({ baseURL: process.env.ZO_BASE_URL, storageState: { cookies: [], origins: [] } });
    this.bind(await this.anonymousContext.newPage());
    await this.page.goto(url);
  }

  async closeAnonymous() {
    if (!this.anonymousContext) return;
    await this.anonymousContext.close();
    this.anonymousContext = null;
  }

  async reload() {
    await this.page.reload();
  }

  panelTable(panelId) {
    return this.page.locator(SEL.panelTable(panelId));
  }

  /** A cold range answers 202 while it builds and the page polls, so the first result can take a while. */
  async expectPanelText(panelId, text) {
    await expect(this.panelTable(panelId)).toContainText(text, { timeout: 90000 });
  }

  async expectPanelWithout(panelId, text) {
    await expect(this.panelTable(panelId)).not.toContainText(text);
  }

  async expectDashboard(title) {
    await expect(this.title).toHaveText(title, { timeout: 60000 });
  }

  async expectMessage(kind) {
    await expect(this.error).toContainText(VIEWER_MESSAGES[kind], { timeout: 60000 });
  }

  async expectRange(label) {
    await expect(this.rangeBtn).toHaveText(label);
  }

  /** A range switch replaces the URL's range, so a shared or reloaded page reopens on it. */
  async expectRangeInUrl(rangeKey) {
    await expect(this.page).toHaveURL(new RegExp(`[?&]range=${rangeKey}(&|$)`));
  }

  rangeOption(rangeKey) {
    return this.page.locator(SEL.viewerRangeOption(rangeKey));
  }

  async expectRangesOffered(rangeKeys) {
    await this.rangeBtn.click();
    for (const key of rangeKeys) await expect(this.rangeOption(key)).toBeVisible();
    await this.page.keyboard.press("Escape");
  }

  async pickRange(rangeKey) {
    await this.rangeBtn.click();
    await this.rangeOption(rangeKey).click();
  }

  async openTab(tabId) {
    await this.page.locator(SEL.viewerTab(tabId)).click();
  }

  async expectTabInUrl(tabId) {
    await expect(this.page).toHaveURL(new RegExp(`[?&]tab=${tabId}(&|$)`));
  }

  async expectPanelHidden(panelId) {
    await expect(this.panelTable(panelId)).toBeHidden();
  }

  async windowText() {
    await expect(this.windowLabel).toHaveText(/\d{4}\/\d{2}\/\d{2}/, { timeout: 60000 });
    return this.windowLabel.innerText();
  }

  async expectWindowText(text) {
    await expect(this.windowLabel).toHaveText(text, { timeout: 30000 });
  }

  async expectWindowNotText(text) {
    await expect(this.windowLabel).not.toHaveText(text, { timeout: 30000 });
  }

  /** An absolute range is built once, so it has no countdown to its next refresh. */
  async expectNoRefreshCountdown() {
    await expect(this.nextRefresh).toBeHidden();
  }

  /** The timezone picker sits in the range menu; the choice is kept for the browser. */
  async chooseTimezone(tz) {
    await this.rangeBtn.click();
    await this.timezoneTrigger.click();
    await this.timezoneSearch.fill(tz);
    await this.page.locator(SEL.timezoneOption(tz)).click();
    await this.page.keyboard.press("Escape");
  }

  async expectTimezone(tz) {
    await this.rangeBtn.click();
    await expect(this.timezoneTrigger).toHaveAttribute("data-test-selected-value", tz);
    await this.page.keyboard.press("Escape");
  }

  async expectFrozenVariable(name, value) {
    const field = this.page.locator(SEL.frozenVariable(name));
    await expect(field).toHaveValue(value, { timeout: 60000 });
    await expect(field).toHaveAttribute("readonly", /.*/);
  }
}
