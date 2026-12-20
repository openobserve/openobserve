// Backs dashboard-17724-panel-id-link.spec.js: a dashboard view link whose panelId opens that panel in View Panel.
import { expect } from "@playwright/test";

export default class DashboardPanelLink {
  constructor(page) {
    this.page = page;
    this.viewPanel = page.locator('[data-test="view-panel-screen"]');
    this.viewPanelTitle = page.locator('[data-test="dashboard-viewpanel-title"]');
    this.viewCloseBtn = page.locator('[data-test="dashboard-viewpanel-close-btn"]');
    this.panelMenuEdit = page.locator('[data-test="dashboard-edit-panel"]');
    this.editorDiscardBtn = page.locator('[data-test="dashboard-panel-discard"]').filter({ visible: true });
    this.editorSaveBtn = page.locator('[data-test="dashboard-panel-save"]');
    this.panelNotFoundToast = page
      .locator('[data-test="o-toast-message"]')
      .filter({ hasText: "The linked panel is not on this dashboard" });
  }

  tab(tabId) {
    return this.page.locator(`[data-test="dashboard-tab-${tabId}"]`);
  }

  panel(panelId) {
    return this.page.locator(`[data-test="dashboard-panel-container"][data-test-panel-id="${panelId}"]`);
  }

  panelMenuButton(panelId) {
    return this.page.locator(`[data-test="dashboard-edit-panel-${panelId}-dropdown"]`);
  }

  async openLink(org, dashboardId, { tab, panelId }) {
    const query = new URLSearchParams({
      org_identifier: org,
      dashboard: dashboardId,
      folder: "default",
      tab,
      period: "1h",
    });
    if (panelId) query.set("panelId", panelId);
    await this.page.goto(`/web/dashboards/view?${query}`, { waitUntil: "domcontentloaded" });
  }

  async selectTab(tabId) {
    await this.tab(tabId).click();
    await this.expectTabSelected(tabId);
  }

  async closeViewPanelWithEscape() {
    await expect(this.viewPanel).toBeVisible();
    await this.page.keyboard.press("Escape");
    await expect(this.viewPanel).toBeHidden();
  }

  async openEditorFromPanelMenu(panelId) {
    await this.panelMenuButton(panelId).click();
    await this.panelMenuEdit.click();
    await this.page.waitForURL((url) => url.pathname.includes("/add_panel"), { timeout: 30000 });
    await expect(this.editorSaveBtn).toBeVisible({ timeout: 30000 });
  }

  async discardEditor() {
    await this.editorDiscardBtn.click();
    await this.page.waitForURL((url) => url.pathname.includes("/dashboards/view"), { timeout: 30000 });
  }

  async saveEditor() {
    await this.editorSaveBtn.click();
    await this.page.waitForURL((url) => url.pathname.includes("/dashboards/view"), { timeout: 30000 });
  }

  urlPanelId() {
    return new URL(this.page.url()).searchParams.get("panelId");
  }

  async expectTabSelected(tabId) {
    await expect(this.tab(tabId)).toHaveAttribute("aria-selected", "true", { timeout: 30000 });
  }

  async expectViewPanelOn(title) {
    await expect(this.viewPanel).toBeVisible({ timeout: 30000 });
    await expect(this.viewPanelTitle).toHaveText(title);
  }

  async expectPanelVisible(panelId) {
    await expect(this.panel(panelId)).toBeVisible({ timeout: 30000 });
  }

  async expectOnDashboardWithoutViewPanel(panelId) {
    await this.expectPanelVisible(panelId);
    await this.expectUrlPanelId(null);
    await expect(this.viewPanel).toBeHidden();
  }

  async expectUrlPanelId(panelId) {
    await expect.poll(() => this.urlPanelId(), { timeout: 10000 }).toBe(panelId);
  }

  async closeViewPanel() {
    await this.viewCloseBtn.click();
    await expect(this.viewPanel).toBeHidden();
  }

  async expectPanelNotFoundWarning() {
    await expect(this.panelNotFoundToast).toBeVisible({ timeout: 30000 });
  }
}
