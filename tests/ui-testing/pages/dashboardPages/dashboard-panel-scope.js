// Duplicate and move a dashboard panel from its menu, and read the variable chips a tab shows.

import { expect } from "@playwright/test";
import { getOrgIdentifier } from "../../playwright-tests/utils/cloud-auth.js";
import DashboardPanelConfigs from "./dashboard-panel-configs";

export class DashboardPanelScopePage {
  constructor(page) {
    this.page = page;
    this.moveDialog = page.locator('[data-test="single-panel-move-dialog"]');
    this.moveTabSelect = page.locator('[data-test="dashboard-tab-move-select"]');
    this.sidebar = page.locator('[data-test="dashboard-sidebar"]');
    this.chartCanvas = page.locator("canvas").first();
    this.noData = page.locator('[data-test="no-data"]');
    this.moveConfirm = page.locator('[data-test="single-panel-move-dialog"] [data-test="o-dialog-primary-btn"]');
  }

  async openDashboardTab(dashboardId, tabId) {
    const org = getOrgIdentifier() || "default";
    await this.page.goto(
      `${process.env.ZO_BASE_URL.replace(/\/$/, "")}/web/dashboards/view?org_identifier=${org}&dashboard=${dashboardId}&folder=default&tab=${tabId}`,
    );
    await this.page.locator('[data-test^="dashboard-edit-panel-"][data-test$="-dropdown"]').first().waitFor({ state: "visible", timeout: 40000 });
  }

  panelMenu(panelTitle) {
    return this.page.locator(`[data-test="dashboard-edit-panel-${panelTitle}-dropdown"]`);
  }

  isDashboardSave(response, dashboardId) {
    return response.request().method() === "PUT" && response.url().includes(`/dashboards/${dashboardId}`);
  }

  // The copy lands after the save, so wait for the PUT instead of a fixed sleep.
  async duplicatePanel(panelTitle, dashboardId) {
    await this.panelMenu(panelTitle).waitFor({ state: "visible", timeout: 40000 });
    await this.panelMenu(panelTitle).click();
    const saved = this.page.waitForResponse((r) => this.isDashboardSave(r, dashboardId), { timeout: 30000 });
    await this.page.locator('[data-test="dashboard-duplicate-panel"]').click();
    expect((await saved).status(), "duplicate saves the dashboard").toBe(200);
  }

  async movePanelToTab(panelTitle, tabName, dashboardId) {
    await this.panelMenu(panelTitle).first().waitFor({ state: "visible", timeout: 40000 });
    await this.panelMenu(panelTitle).first().click();
    await this.page.locator('[data-test="dashboard-move-to-another-panel"]').click();
    await this.moveDialog.waitFor({ state: "visible", timeout: 15000 });
    await this.moveTabSelect.click();
    await this.page.locator('[role="option"]', { hasText: tabName }).first().click();
    const saved = this.page.waitForResponse((r) => this.isDashboardSave(r, dashboardId), { timeout: 30000 });
    await this.moveConfirm.click();
    expect((await saved).status(), "move saves the dashboard").toBe(200);
  }

  async openPanelConfig(dashboardId, panelId) {
    const org = getOrgIdentifier() || "default";
    await this.page.goto(
      `${process.env.ZO_BASE_URL.replace(/\/$/, "")}/web/dashboards/add_panel?org_identifier=${org}&dashboard=${dashboardId}&panelId=${panelId}&folder=default&tab=default`,
    );
    await this.sidebar.waitFor({ state: "visible", timeout: 40000 });
    const configs = new DashboardPanelConfigs(this.page);
    await configs.openConfigPanel();
    await configs.scrollSidebarToElement(configs.stateTimelineDisplay);
  }

  async expectPanelDrewChartWithData() {
    await expect(this.chartCanvas, "the moved panel drew its chart").toBeVisible({ timeout: 30000 });
    await expect(this.noData, "the moved panel has data").toHaveCount(0);
  }

  variableChip(name) {
    return this.page.locator(`[data-test="dashboard-variable-${name}-container"]`);
  }
}
