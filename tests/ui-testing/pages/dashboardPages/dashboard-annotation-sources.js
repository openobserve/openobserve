// Backs dashboard-4183-annotation-sources.spec.js: Dashboard Settings > Annotations and the markers' panel warning.
import { expect } from "@playwright/test";

const { clickDashboardMenuItem, SELECTORS } = require("./dashboard-selectors.js");

const tid = (id) => `[data-test="${id}"]`;
const PANELS = "dashboard-annotation-source-panels";

export default class DashboardAnnotationSources {
  constructor(page) {
    this.page = page;
    this.drawer = page.locator(tid("dashboard-settings-drawer"));
    this.annotationsTab = page.locator(tid("dashboard-settings-annotation-tab"));
    this.variablesTab = page.locator(tid("dashboard-settings-variable-tab"));
    this.addSourceBtn = page.locator(tid("dashboard-annotation-source-add")).first();
    this.sourcesTable = page.locator(tid("dashboard-annotation-sources-table"));
    this.form = page.locator(tid("dashboard-annotation-source-form"));
    this.nameInput = page.locator(tid("dashboard-annotation-source-name")).locator("input");
    this.titleInput = page.locator(tid("dashboard-annotation-source-title")).locator("input");
    this.sqlModeBtn = page.locator(tid("dashboard-annotation-source-mode-sql"));
    this.sqlEditor = page.locator(tid("dashboard-annotation-source-sql"));
    this.runBtn = page.locator(tid("dashboard-annotation-source-run"));
    this.saveBtn = page.locator(tid("dashboard-annotation-source-save"));
    this.previewTable = page.locator(tid("dashboard-annotation-source-preview-table"));
    this.previewFlags = page.locator(tid("dashboard-annotation-source-preview-flag"));
    this.panelsTrigger = page.locator(tid(`${PANELS}-trigger`));
    this.panelsPopover = page.locator(tid(`${PANELS}-popover`));
    this.panelsError = page.locator(tid(`${PANELS}-error`));
    this.panelsSelectAll = this.panelsPopover.locator(tid("o-select-all"));
    this.leaveDialog = page.locator(tid("editor-draft-leave-dialog"));
    this.truncatedWarning = page.locator(tid("dashboard-panel-annotation-source-truncated"));
  }

  tab(tabId) {
    return this.page.locator(tid(`dashboard-tab-${tabId}`));
  }

  panel(panelId) {
    return this.page.locator(`${tid("dashboard-panel-container")}[data-test-panel-id="${panelId}"]`);
  }

  panelOption(panelId) {
    return this.panelsPopover.locator(`${tid(`${PANELS}-option`)}[data-test-value="${panelId}"]`);
  }

  sourcePanelsCell(sourceName) {
    return this.sourcesTable.locator("tr", { hasText: sourceName }).locator('[data-test^="dashboard-annotation-source-panels-"]').first();
  }

  async openDashboard(org, dashboardId, tab) {
    const query = new URLSearchParams({ org_identifier: org, dashboard: dashboardId, folder: "default", tab, period: "1h" });
    await this.page.goto(`/web/dashboards/view?${query}`, { waitUntil: "domcontentloaded" });
  }

  async openAnnotationSettings() {
    await this.page.locator(SELECTORS.MORE_OPTIONS_BTN).waitFor({ state: "visible", timeout: 30000 });
    await clickDashboardMenuItem(this.page, SELECTORS.SETTING_BTN);
    // A kept draft asks first whether to continue it.
    const continueDraft = this.page.getByRole("button", { name: "Continue draft" });
    await expect(this.annotationsTab.or(continueDraft).first()).toBeVisible({ timeout: 30000 });
    if (await continueDraft.isVisible()) await continueDraft.click();
    await this.annotationsTab.click();
  }

  async startNewSource(name) {
    await this.addSourceBtn.click();
    await expect(this.form).toBeVisible();
    await this.nameInput.fill(name);
  }

  async useCustomSql(sql) {
    await this.sqlModeBtn.click();
    const input = this.sqlEditor.locator(".inputarea, textarea").first();
    await input.waitFor({ state: "attached", timeout: 30000 });
    await this.sqlEditor.locator(".monaco-editor").first().click();
    await this.page.keyboard.press("ControlOrMeta+A");
    await this.page.keyboard.insertText(sql);
  }

  async runPreview() {
    await this.runBtn.click();
    await expect(this.previewTable).toBeVisible({ timeout: 30000 });
  }

  async openPanelsPicker() {
    await this.panelsTrigger.click();
    await expect(this.panelsPopover).toBeVisible();
  }

  async closePanelsPicker() {
    await this.page.keyboard.press("Escape");
    await expect(this.panelsPopover).toBeHidden();
  }

  async keepDraftFromLeaveDialog() {
    await this.leaveDialog.getByRole("button", { name: "Keep draft" }).click();
    await expect(this.drawer).toBeHidden();
  }
}
