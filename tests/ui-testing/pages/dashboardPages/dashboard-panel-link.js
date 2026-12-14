// Backs dashboard-17724-panel-id-link.spec.js: a dashboard view link whose panelId opens that panel in View Panel.
import { expect } from "@playwright/test";

export default class DashboardPanelLink {
  constructor(page) {
    this.page = page;
    this.viewPanel = page.locator('[data-test="view-panel-screen"]');
    this.viewPanelTitle = page.locator('[data-test="dashboard-viewpanel-title"]');
    this.viewCloseBtn = page.locator('[data-test="dashboard-viewpanel-close-btn"]');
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

  async openLink(org, dashboardId, { tab, panelId }) {
    const query = new URLSearchParams({
      org_identifier: org,
      dashboard: dashboardId,
      folder: "default",
      tab,
      period: "1h",
      panelId,
    });
    await this.page.goto(`/web/dashboards/view?${query}`, { waitUntil: "domcontentloaded" });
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
