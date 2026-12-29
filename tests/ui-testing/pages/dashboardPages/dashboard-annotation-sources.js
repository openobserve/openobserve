import { expect } from "@playwright/test";

// Annotation sources tab of the dashboard settings drawer: list, form and the Run preview.
export class DashboardAnnotationSourcesPage {
  constructor(page) {
    this.page = page;
    this.tab = page.locator('[data-test="dashboard-settings-annotation-tab"]');
    this.addBtn = page.locator('[data-test="dashboard-annotation-source-add"]');
    this.form = page.locator('[data-test="dashboard-annotation-source-form"]');
    this.nameInput = page.locator('[data-test="dashboard-annotation-source-name"] input');
    this.customSqlBtn = page.locator('[data-test="dashboard-annotation-source-mode-sql"]');
    this.sqlEditor = page.locator('[data-test="dashboard-annotation-source-sql"] .monaco-editor');
    this.titleInput = page.locator('[data-test="dashboard-annotation-source-title"]');
    this.runBtn = page.locator('[data-test="dashboard-annotation-source-run"]');
    this.saveBtn = page.locator('[data-test="dashboard-annotation-source-save"]');
    this.previewFlags = page.locator('[data-test="dashboard-annotation-source-preview-flag"]');
    this.previewTable = page.locator('[data-test="dashboard-annotation-source-preview-table"]');
  }

  async openDashboard(baseUrl, org, dashboardId) {
    await this.page.goto(`${baseUrl}/web/dashboards/view?org_identifier=${org}&dashboard=${dashboardId}&folder=default`);
    await this.page.locator('[data-test="dashboard-more-options-btn"]').waitFor({ state: "visible", timeout: 30000 });
  }

  async openNewSourceFormOnDashboard(dashboardSetting, baseUrl, org, dashboardId) {
    await this.openDashboard(baseUrl, org, dashboardId);
    await dashboardSetting.openSetting();
    await this.openNewSourceForm();
  }

  async openNewSourceForm() {
    await this.tab.click();
    await this.addBtn.click();
    await this.form.waitFor({ state: "visible" });
  }

  // The SQL goes in last: its suggestion widget would cover the title field.
  async fillCustomSqlSource({ name, sql, titleTemplate }) {
    await this.nameInput.fill(name);
    await this.titleInput.click();
    await this.page.keyboard.type(titleTemplate);
    await this.customSqlBtn.click();
    await this.sqlEditor.click();
    await this.page.keyboard.type(sql);
    await this.nameInput.click();
  }

  async run() {
    await this.runBtn.click();
  }

  async expectPreviewRows() {
    await expect(this.previewTable).toBeVisible({ timeout: 30000 });
  }
}
