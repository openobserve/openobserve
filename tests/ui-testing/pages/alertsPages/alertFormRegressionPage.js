// Copyright 2026 OpenObserve Inc.

import { expect } from "@playwright/test";
const {
  getOrgIdentifier,
} = require("../../playwright-tests/utils/cloud-auth.js");

/**
 * AlertFormRegressionPage — the alert form fields the bug-fix regression specs drive (schedule, preview, save).
 */
export class AlertFormRegressionPage {
  constructor(page) {
    this.page = page;
    this.submit = page.locator('[data-test="add-alert-submit-btn"]');
    this.queryEditor = page.locator('[data-test="query-editor"]:visible');
    this.checkEvery = page.getByRole("spinbutton", {
      name: "Check every",
      exact: true,
    });
    this.checkEveryUnit = page.getByRole("combobox", {
      name: "Check every unit",
    });
    this.cron = page.getByRole("textbox", { name: "Cron", exact: true });
    this.streamTrigger = page.locator(
      '[data-test="add-alert-stream-name-select-dropdown-trigger"]',
    );
    this.lookBack = page.locator(
      '[data-test="alert-settings-period-input-field"]',
    );
    this.previewQueryFailed = page.locator(
      '[data-test="add-alert-preview-query-failed"]',
    );
    this.advancedTab = page.locator('[data-test="add-alert-tab-advanced"]');
    this.addCompareWindow = page.locator(
      '[data-test="multi-time-range-alerts-add-btn"]',
    );
    this.compareWindowButtons = page.locator('[data-test="date-time-btn"]');
    this.customDuration = page.getByRole("spinbutton", {
      name: "Duration",
      exact: true,
    });
    this.importRenameInput = page.locator(
      '[data-test="alert-import-name-input"]',
    );
  }

  async openEditor(alertId, { folder = "default" } = {}) {
    await this.page.goto(
      `/web/alerts?org_identifier=${getOrgIdentifier()}&action=update&alert_id=${alertId}&folder=${folder}`,
    );
    await expect(this.submit).toBeVisible({ timeout: 30000 });
    // The shell renders before the alert loads; the stream select fills only once it has.
    await expect(this.streamTrigger).not.toHaveAttribute(
      "data-test-selected-value",
      "",
      { timeout: 30000 },
    );
  }

  /** Clicks Save on an existing alert and resolves with the PUT it sends. */
  async saveAndWaitForUpdate() {
    const saved = this.page.waitForResponse(
      (r) =>
        r.request().method() === "PUT" &&
        /\/api\/v2\/[^/]+\/alerts\//.test(r.url()),
      { timeout: 30000 },
    );
    await this.submit.click();
    return saved;
  }

  /** Opens an existing alert, presses Save without changing anything, and resolves with the PUT it sends. */
  async saveUnchanged(alertId) {
    await this.openEditor(alertId);
    return this.saveAndWaitForUpdate();
  }

  /** Types into the SQL editor and presses Save without leaving the editor first, so no blur check runs before Save. */
  async typeSqlAndSave(sql) {
    const editor = this.queryEditor.first();
    await editor.locator(".view-lines").click();
    await this.page.keyboard.press("ControlOrMeta+A");
    await this.page.keyboard.press("Delete");
    await editor.locator("textarea.inputarea").fill(sql, { force: true });
    await expect(editor).toContainText(sql.match(/FROM\s+"([^"]+)"/i)[1]);
    const checked = this.page.waitForResponse(
      (r) => /\/_search\?.*validate=true/.test(r.url()),
      { timeout: 30000 },
    );
    await this.submit.click();
    await checked;
  }

  async expectStillEditing() {
    await expect(
      this.page.getByText("Please fix the SQL error before saving.").first(),
    ).toBeVisible({
      timeout: 15000,
    });
    await expect(this.submit).toBeVisible();
  }

  async openNewAlert({ folder = "default" } = {}) {
    await this.page.goto(
      `/web/alerts?org_identifier=${getOrgIdentifier()}&action=add&folder=${folder}`,
    );
    await expect(this.submit).toBeVisible({ timeout: 30000 });
    await expect(this.checkEvery).toBeVisible({ timeout: 30000 });
  }

  async selectCheckEveryUnit(label) {
    await this.checkEveryUnit.click();
    await this.page.getByRole("option", { name: label, exact: true }).click();
    await expect(this.checkEveryUnit).toContainText(label);
  }

  async setCheckEvery(value, unit) {
    // Switching the unit rewrites the number, so the unit goes first.
    await this.selectCheckEveryUnit(unit);
    await this.checkEvery.fill(String(value));
    await this.checkEvery.blur();
    await expect(this.checkEvery).toHaveValue(String(value));
  }

  async switchCheckEveryToCron() {
    await this.selectCheckEveryUnit("Cron");
    await expect(this.cron).toBeVisible();
  }

  async setLookBack(minutes) {
    await this.lookBack.fill(String(minutes));
    await this.lookBack.blur();
    await expect(this.lookBack).toHaveValue(String(minutes));
  }

  /** The verdict is looked up page-wide so the check does not depend on the preview card's test id. */
  async expectPreviewVerdict() {
    await expect(this.page.getByText(/WOULD (NOT )?TRIGGER/i)).toHaveCount(1, {
      timeout: 60000,
    });
  }

  /** Resolves once the preview's streamed search for a query containing `fragment` has fully arrived. */
  async waitForPreviewRun(fragment) {
    const response = await this.page.waitForResponse(
      (r) =>
        /\/_search_stream\?/.test(r.url()) &&
        (r.request().postData() || "").includes(fragment),
      { timeout: 60000 },
    );
    await response.finished();
  }

  async expectNoPreviewVerdict() {
    await expect(this.page.getByText(/WOULD (NOT )?TRIGGER/i)).toHaveCount(0, {
      timeout: 10000,
    });
  }

  async expectPreviewQueryFailed() {
    await expect(this.previewQueryFailed).toBeVisible({ timeout: 60000 });
  }

  /** Adds a Compare with Past window and types `minutes` into its Custom box. */
  async addCompareWindowWithCustomMinutes(minutes) {
    await this.advancedTab.click();
    await expect(this.addCompareWindow).toBeVisible({ timeout: 20000 });
    await this.addCompareWindow.click();
    const windowButton = this.compareWindowButtons.last();
    await windowButton.click();
    await this.customDuration.fill(String(minutes));
    await this.page.keyboard.press("Escape");
    await expect(windowButton).toContainText(`Past ${minutes} Minutes`);
  }

  async expectCompareWindow(label) {
    await this.advancedTab.click();
    await expect(this.compareWindowButtons.last()).toContainText(label, {
      timeout: 20000,
    });
  }

  async expectImportRenameBox() {
    await expect(this.importRenameInput.first()).toBeVisible({
      timeout: 20000,
    });
  }

  async expectCron(expression) {
    await expect(this.cron).toHaveValue(expression);
  }
}
