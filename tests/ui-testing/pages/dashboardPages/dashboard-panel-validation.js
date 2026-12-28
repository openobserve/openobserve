// Page object for panel-setting validation: the panel editor's Save and the dashboard's Edit JSON drawer.

import { expect } from "@playwright/test";
const { clickDashboardMenuItem } = require("./dashboard-selectors.js");
const {
  getOrgIdentifier,
} = require("../../playwright-tests/utils/cloud-auth.js");

const ORG = () => getOrgIdentifier() || "default";

export default class DashboardPanelValidationPage {
  constructor(page) {
    this.page = page;
    this.panelSaveBtn = page.locator('[data-test="dashboard-panel-save"]');
    this.editorErrors = page.locator(
      '[data-test="dashboard-errors-list-item"]',
    );
    this.chartRenderer = page.locator('[data-test="chart-renderer"]');
    this.panelContainers = page.locator(
      '[data-test="dashboard-panel-container"]',
    );
    this.jsonEditBtn = '[data-test="dashboard-json-edit-btn"]';
    this.jsonDrawer = page.locator(
      '[data-test="dashboard-json-editor-drawer"]',
    );
    this.jsonEditor = page.locator('[data-test="dashboard-json-editor"]');
    this.jsonSaveBtn = this.jsonDrawer.locator(
      '[data-test="o-drawer-primary-btn"]',
    );
    this.jsonErrors = page.locator(
      '[data-test="dashboard-json-editor-validation-errors"]',
    );
  }

  async openDashboard(dashboardId) {
    await this.page.goto(
      `/web/dashboards/view?org_identifier=${ORG()}&dashboard=${dashboardId}&folder=default&period=30m`,
    );
    await this.panelContainers
      .first()
      .waitFor({ state: "visible", timeout: 30000 });
  }

  panelByTitle(title) {
    return this.panelContainers.and(
      this.page.locator(`[data-test-panel-title="${title}"]`),
    );
  }

  async openPanelEditor(dashboardId, panelId) {
    await this.page.goto(
      `/web/dashboards/add_panel?org_identifier=${ORG()}&dashboard=${dashboardId}&panelId=${panelId}&folder=default&tab=default`,
    );
    await this.panelSaveBtn.waitFor({ state: "visible", timeout: 30000 });
    await this.chartRenderer
      .first()
      .waitFor({ state: "visible", timeout: 30000 });
  }

  async savePanelExpectSaved() {
    await this.panelSaveBtn.click();
    await this.page.waitForURL((url) => !url.pathname.includes("/add_panel"), {
      timeout: 20000,
    });
    await expect(
      this.editorErrors,
      "Save raised no validation error",
    ).toHaveCount(0);
  }

  async openJsonEditor() {
    await clickDashboardMenuItem(this.page, this.jsonEditBtn);
    await this.jsonDrawer.waitFor({ state: "visible", timeout: 15000 });
    await expect
      .poll(() => this.readJson().then((text) => text.length), {
        timeout: 15000,
      })
      .toBeGreaterThan(2);
  }

  /** The Edit JSON text from the Monaco model, which holds lines the viewport has not rendered. */
  async readJson() {
    return this.jsonEditor.evaluate((node) => {
      const editor = window.monaco?.editor
        ?.getEditors?.()
        .find((e) => node.contains(e.getDomNode()));
      return editor ? editor.getValue() : "";
    });
  }

  /** Replace the whole Edit JSON text as one user edit, so the drawer's change handler sees it. */
  async replaceJson(text) {
    await this.jsonEditor.evaluate((node, value) => {
      const editor = window.monaco.editor
        .getEditors()
        .find((e) => node.contains(e.getDomNode()));
      editor.executeEdits("e2e", [
        { range: editor.getModel().getFullModelRange(), text: value },
      ]);
    }, text);
    await expect.poll(() => this.readJson(), { timeout: 10000 }).toBe(text);
  }

  /** Collects every dashboard save (PUT) sent for this dashboard from now on. */
  recordDashboardSaves(dashboardId) {
    const saves = [];
    this.page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (
        request.method() === "PUT" &&
        path.endsWith(`/dashboards/${dashboardId}`)
      ) {
        saves.push(request.url());
      }
    });
    return saves;
  }

  async saveJson() {
    await this.jsonSaveBtn.click();
  }

  async saveJsonAndWaitForSave(dashboardId) {
    const saved = this.page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname.endsWith(`/dashboards/${dashboardId}`),
      { timeout: 20000 },
    );
    await this.saveJson();
    const response = await saved;
    expect(response.status(), "the dashboard save was accepted").toBeLessThan(
      400,
    );
  }
}
