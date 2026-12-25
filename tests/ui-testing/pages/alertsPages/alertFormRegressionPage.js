// Copyright 2026 OpenObserve Inc.

import { expect } from "@playwright/test";
const {
  getOrgIdentifier,
} = require("../../playwright-tests/utils/cloud-auth.js");
import {
  goToAlertSection,
  openAlertAdvancedTab,
  selectAlertStreamName,
  selectAlertStreamType,
  settleIntoView,
} from "./alertSectionHelpers.js";
import { selectOSelectOption } from "./oselectHelpers.js";
const {
  uniq,
  simpleAlert,
  createAlertForId,
} = require("../../playwright-tests/utils/alerts-api-helpers.js");

const CHECK_EVERY_UNIT = '[data-test="alert-check-every-unit-select"]';
const COMPARE_UNIT = '[data-test="multi-time-range-offset-unit"]';

/**
 * AlertFormRegressionPage — the alert form fields the bug-fix regression specs drive (schedule, preview, save).
 */
export class AlertFormRegressionPage {
  constructor(page) {
    this.page = page;
    this.submit = page.locator('[data-test="add-alert-submit-btn"]');
    this.queryEditor = page.locator('[data-test="query-editor"]:visible');
    this.checkEvery = page.locator('[data-test="alert-check-every-input-field"]');
    this.cron = page.locator('[data-test="alert-cron-input-field"]');
    this.streamTrigger = page.locator(
      '[data-test="add-alert-stream-name-select-dropdown-trigger"]',
    );
    // A count alert opens on its sentence, whose look back replaces the hidden builder one.
    this.lookBack = page
      .locator(
        '[data-test="add-alert-intent-slot-window-field"], [data-test="alert-settings-period-input-field"]',
      )
      .filter({ visible: true });
    this.previewVerdict = page.locator('[data-test="add-alert-rail-verdict"]');
    this.previewQueryFailed = page.locator(
      '[data-test="alert-preview-chart"] [data-test="query-error-state"]',
    );
    this.addCompareWindow = page.locator(
      '[data-test="multi-time-range-alerts-add-btn"]',
    );
    this.compareWindows = page.locator('[data-test="add-alert-compare-window"]');
    this.description = page.locator(
      '[data-test="add-alert-description-textarea"] textarea',
    );
    this.editConflictToast = page
      .locator('[data-test="o-toast-message"]')
      .filter({ hasText: "This alert was changed since you opened it" });
    this.editConflictReload = page.locator(
      '[data-test="alert-edit-conflict-reload-btn"]',
    );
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

  /** A new logs alert on `stream`; the schedule section stays locked until a stream is picked. */
  async openNewAlert({ folder = "default", stream } = {}) {
    await this.page.goto(
      `/web/alerts?org_identifier=${getOrgIdentifier()}&action=add&folder=${folder}`,
    );
    await expect(this.submit).toBeVisible({ timeout: 30000 });
    await selectAlertStreamType(this.page, "logs");
    await selectAlertStreamName(this.page, stream);
    await goToAlertSection(this.page, "condition");
    await expect(this.checkEvery).toBeVisible({ timeout: 30000 });
  }

  /** `unit` is the option label (Minutes, Hours, Cron); the option values are the same words in lower case. */
  async selectCheckEveryUnit(unit) {
    await settleIntoView(this.page, this.page.locator(CHECK_EVERY_UNIT));
    await selectOSelectOption(this.page, CHECK_EVERY_UNIT, unit.toLowerCase());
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

  async expectPreviewVerdict() {
    await expect(this.previewVerdict).toHaveCount(1, { timeout: 60000 });
  }

  /** Resolves once the preview's search for a query containing `fragment` has been answered. */
  async waitForPreviewRun(fragment) {
    const response = await this.page.waitForResponse(
      (r) =>
        /\/_search_stream\?/.test(r.url()) &&
        (r.request().postData() || "").includes(fragment),
      { timeout: 60000 },
    );
    // An aborted text/event-stream never reports finished; callers' web-first assertions wait for the outcome.
    if (
      !(await response.headerValue("content-type"))?.includes(
        "text/event-stream",
      )
    ) {
      await response.finished();
    }
  }

  async expectEditConflict() {
    await expect(this.editConflictToast).toBeVisible({ timeout: 15000 });
    await expect(this.editConflictReload).toHaveText("Reload");
  }

  /** Presses Reload on the conflict toast; the editor reopens from the stored alert. */
  async reloadAfterConflict() {
    await this.editConflictReload.click();
    await expect(this.editConflictToast).toHaveCount(0, { timeout: 30000 });
    await expect(this.submit).toBeVisible({ timeout: 30000 });
    await expect(this.streamTrigger).not.toHaveAttribute(
      "data-test-selected-value",
      "",
      { timeout: 30000 },
    );
  }

  /** Opens the same alert in this page and in a new tab of the same context, so the second editor can go stale. */
  /** Creates an alert and opens two editors on it; `onCreated(id)` runs before the editors open so a failure still gets cleaned up. */
  async createAlertAndOpenStalePair(onCreated) {
    const id = await createAlertForId(this.page, simpleAlert(uniq("auto_17666")));
    onCreated(id);
    return { id, ...(await this.openStaleEditorPair(id)) };
  }

  async openStaleEditorPair(alertId) {
    const extraPage = await this.page.context().newPage();
    const second = new AlertFormRegressionPage(extraPage);
    await this.openEditor(alertId);
    await second.openEditor(alertId);
    return { extraPage, second };
  }

  async setDescription(text) {
    await openAlertAdvancedTab(this.page);
    await this.description.fill(text);
    await expect(this.description).toHaveValue(text);
  }

  async expectDescription(text) {
    await openAlertAdvancedTab(this.page);
    await expect(this.description).toHaveValue(text, { timeout: 15000 });
  }

  async expectNoPreviewVerdict() {
    await expect(this.previewVerdict).toHaveCount(0, { timeout: 10000 });
  }

  async expectPreviewQueryFailed() {
    await expect(this.previewQueryFailed).toBeVisible({ timeout: 60000 });
  }

  /** Adds a Compare with Past window and sets it to `minutes` minutes (amount box plus the minute unit). */
  async addCompareWindowWithCustomMinutes(minutes) {
    await openAlertAdvancedTab(this.page);
    const before = await this.compareWindows.count();
    await expect(this.addCompareWindow).toBeVisible({ timeout: 20000 });
    await this.addCompareWindow.click();
    await expect(this.compareWindows).toHaveCount(before + 1);
    const row = this.compareWindows.last();
    await selectOSelectOption(this.page, COMPARE_UNIT, "m", { scope: row });
    const amount = row.locator('[data-test="multi-time-range-offset-input-field"]');
    await amount.fill(String(minutes));
    await amount.blur();
    await this.expectCompareWindowMinutes(minutes);
  }

  async expectCompareWindowMinutes(minutes) {
    await openAlertAdvancedTab(this.page);
    const row = this.compareWindows.last();
    await expect(
      row.locator('[data-test="multi-time-range-offset-input-field"]'),
    ).toHaveValue(String(minutes), { timeout: 20000 });
    await expect(
      row.locator('[data-test="multi-time-range-offset-unit-trigger"]'),
    ).toHaveAttribute("data-test-selected-value", "m");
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
