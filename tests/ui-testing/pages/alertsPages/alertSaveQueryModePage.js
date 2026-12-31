// Copyright 2026 OpenObserve Inc.

import { expect } from '@playwright/test';
const testLogger = require('../../playwright-tests/utils/test-logger.js');
const { getOrgIdentifier } = require('../../playwright-tests/utils/cloud-auth.js');
import {
  expectNoAlertSaveWithin,
  expectSaveNamesIssues,
  fillAlertName,
  openAlertAdvancedTab,
  openAlertBuilder,
  showAlertQueryRows,
  openNewAlertForm,
  pickAlertDestination,
  selectAlertKind,
  selectAlertStreamName,
  selectAlertStreamType,
  settleIntoView,
  waitForAlertForm,
  watchAlertSaves,
} from './alertSectionHelpers.js';
const { FilterBuilderDriver } = require('../generalPages/filterBuilderPage.js');
const MonacoEditorHelper = require('../../playwright-tests/utils/MonacoEditorHelper.js');

/**
 * AlertSaveQueryModePage — the "Choose Query Mode" dialog Save opens when more
 * than one query mode is in play, plus the bits of the alert editor those tests
 * drive (the mode toggle, the SQL editor, the stream/destination selects).
 *
 * Owns the alert-save-mode-* selectors so specs stay selector-free.
 */
export class AlertSaveQueryModePage {
  constructor(page) {
    this.page = page;
    this.monaco = new MonacoEditorHelper(page);
    // Set by openNewAlert/openEditor: a new alert always opens on a sentence that hides the mode row.
    this.isNewAlert = false;
    this.locators = {
      // ── the dialog ──────────────────────────────────────────────────────
      dialog: '[data-test="alert-save-mode-dialog"]',
      lead: '[data-test="alert-save-mode-lead"]',
      warning: '[data-test="alert-save-mode-warning"]',
      note: '[data-test="alert-save-mode-note"]',
      primaryBtn: '[data-test="alert-save-mode-dialog"] [data-test="o-dialog-primary-btn"]',
      secondaryBtn: '[data-test="alert-save-mode-dialog"] [data-test="o-dialog-secondary-btn"]',

      // ── the editor ──────────────────────────────────────────────────────
      submit: '[data-test="add-alert-submit-btn"]',
      streamTrigger: '[data-test="add-alert-stream-name-select-dropdown-trigger"]',
      threshold: '[data-test="alert-trigger-threshold-input-field"]',
      // Compare-with-Past lives on the Advanced tab and only exists for scheduled SQL alerts.
      multiWindowAdd: '[data-test="multi-time-range-alerts-add-btn"]',
      multiWindowDelete: '[data-test="multi-time-range-alerts-delete-btn"]',
      modeToggle: '[data-test="step2-query-tabs"]',
      // Two nodes carry this: the visible query editor and the hidden anomaly preview.
      queryEditor: '[data-test="query-editor"]:visible',
      detailCondition: '[data-test="alerts-alertconfigsummary-condition"]',
    };
  }

  modeOption(mode) {
    return `[data-test="alert-save-mode-option-${mode}"]`;
  }

  modeTab(mode) {
    return `[data-test="query-mode-${mode}"]`;
  }

  // ── navigation ─────────────────────────────────────────────────────────

  async openEditor(alertId, { folder = 'default' } = {}) {
    await this.page.goto(`/web/alerts?org_identifier=${getOrgIdentifier()}&action=update&alert_id=${alertId}&folder=${folder}`);
    this.isNewAlert = false;
    await waitForAlertForm(this.page);
    // A Save fired before the alert is fetched reads an empty form; the locked stream select fills when it lands.
    await expect(this.page.locator(this.locators.streamTrigger))
      .not.toHaveAttribute('data-test-selected-value', '', { timeout: 30000 });
    testLogger.info('Opened alert editor', { alertId });
  }

  /** The list's Add opens the starter menu; "Create from scratch" row opens the blank editor. */
  async openNewAlert({ folder = 'default' } = {}) {
    await this.page.goto(`/web/alerts?org_identifier=${getOrgIdentifier()}&folder=${folder}`);
    await openNewAlertForm(this.page);
    this.isNewAlert = true;
  }

  async openDetailConfiguration(alertId, { folder = 'default' } = {}) {
    await this.page.goto(`/web/alerts/detail/${alertId}?org_identifier=${getOrgIdentifier()}&folder=${folder}`);
    await this.page.getByRole('tab', { name: 'Configuration' }).click();
  }

  // ── form input ─────────────────────────────────────────────────────────

  async selectStream(streamName) {
    await selectAlertStreamName(this.page, streamName);
  }

  /** The "Count events" sentence hides the mode row and the filters until Build It Myself. */
  async #showBuilderRows() {
    if (this.isNewAlert) await openAlertBuilder(this.page);
    else await showAlertQueryRows(this.page);
  }

  async selectDestination(destinationName) {
    await pickAlertDestination(this.page, destinationName);
  }

  async addBuilderCondition(column, value) {
    await this.#showBuilderRows();
    await new FilterBuilderDriver(this.page, 'alert-conditions').addCondition(column, '=', value);
  }

  /** Commits the header name with Enter; the header's Enter only commits, it never submits the form. */
  async setName(name) {
    await fillAlertName(this.page, name);
  }

  /** Names the alert with Enter and proves the Enter submitted nothing: no save request and no dialog. */
  async setNameExpectingNoSave(name) {
    const saves = watchAlertSaves(this.page);
    await this.setName(name);
    await expectNoAlertSaveWithin(this.page, saves);
    await expect(this.page.locator(this.locators.dialog)).toHaveCount(0);
  }

  /** A saved alert can open on its sentence, which hides the threshold row; showing the rows leaves the query as is. */
  async setThreshold(value) {
    const input = this.page.locator(this.locators.threshold);
    if (!(await input.isVisible())) await showAlertQueryRows(this.page);
    await settleIntoView(this.page, input);
    await input.fill(value);
    await expect(input).toHaveValue(value);
  }

  async selectQueryMode(mode) {
    await this.#showBuilderRows();
    const tab = this.page.locator(this.modeTab(mode));
    await settleIntoView(this.page, tab);
    await tab.click();
    await expect(tab).toHaveAttribute('data-state', 'on', { timeout: 5000 });
  }

  async selectRealtime() {
    await selectAlertKind(this.page, 'true');
  }

  async selectScheduled() {
    await selectAlertKind(this.page, 'false');
  }

  async selectStreamType(streamType) {
    await selectAlertStreamType(this.page, streamType.toLowerCase());
  }

  async openAdvancedTab() {
    await openAlertAdvancedTab(this.page);
  }

  /** Compare-with-Past reference window; for a scheduled SQL alert it lives on the Advanced tab. */
  async addCompareWithPastWindow() {
    const before = await this.page.locator(this.locators.multiWindowDelete).count();
    const add = this.page.locator(this.locators.multiWindowAdd);
    await expect(add).toBeVisible({ timeout: 20000 });
    await add.click();
    await expect(this.page.locator(this.locators.multiWindowDelete)).toHaveCount(before + 1, {
      timeout: 20000,
    });
  }

  /** Counts rendered windows; they render only while the query mode is SQL. */
  async expectCompareWithPastWindowCount(count) {
    await expect(this.page.locator(this.locators.multiWindowDelete)).toHaveCount(count, {
      timeout: 20000,
    });
  }

  async clickSave() {
    await this.page.locator(this.locators.submit).click();
  }

  /** Clicks Save on an existing alert and resolves with the PUT it sends. */
  async saveAndWaitForUpdate() {
    const saved = this.page.waitForResponse(
      (r) => r.request().method() === 'PUT' && /\/api\/v2\/[^/]+\/alerts\//.test(r.url()),
    );
    await this.clickSave();
    return saved;
  }

  /**
   * Monaco auto-closes quotes, so typing a query key by key turns `FROM "x"`
   * into `FROM "x""` and the parser gives up — which silently kills the stream
   * sync some tests assert on. Filling the backing textarea sets the model in
   * one go and skips the auto-close entirely. A fill that lands before Monaco
   * has wired up its model is dropped without error, so the write is retried
   * until the new FROM table is on screen.
   */
  async setSql(sql) {
    const editor = this.page.locator(this.locators.queryEditor).first();
    await editor.waitFor({ state: 'visible', timeout: 20000 });
    const input = editor.locator('textarea.inputarea');
    await input.waitFor({ state: 'attached', timeout: 20000 });
    const table = (sql.match(/FROM\s+"([^"]+)"/i) || [])[1];
    await expect(async () => {
      await editor.locator('.view-lines').click();
      // Firefox renders Monaco's textarea 0px wide, so the fill must skip the visibility check.
      await input.fill(sql, { force: true });
      await expect(editor).toContainText(table, { timeout: 5000 });
    }).toPass({ timeout: 40000 });
    // The stream-name sync runs off the value Monaco commits on blur; a click-away
    // lands on the signature-help popup the fill opens, so close it and blur directly.
    await this.page.keyboard.press('Escape');
    await input.evaluate((el) => el.blur());
    // An edit keeps its stream (the select is locked), so only a new alert follows the FROM table.
    if (!this.isNewAlert) return;
    await expect(this.page.locator(this.locators.streamTrigger)).toHaveAttribute('data-test-selected-value', table, {
      timeout: 15000,
    });
  }

  /** A new scheduled alert's switch to SQL seeds the editor with the Filters query (48e220f385); waits for it, then empties it. */
  async clearSeededSql(seedText) {
    const editor = this.page.locator(this.locators.queryEditor).first();
    await expect.poll(async () => (await this.monaco.getValue(editor)) ?? '', { timeout: 20000 }).toContain(seedText);
    await this.monaco.setContentVerified(editor, '');
    // The form takes the editor's value on blur, as setSql notes.
    await this.page.keyboard.press('Escape');
    await editor.locator('textarea.inputarea').evaluate((el) => el.blur());
    expect(await this.monaco.getValue(editor)).toBe('');
  }

  // ── dialog actions ─────────────────────────────────────────────────────

  async pickSaveMode(mode) {
    await this.page.locator(this.modeOption(mode)).click();
    await expect(this.page.locator(this.modeOption(mode))).toHaveAttribute('data-state', 'on');
  }

  /**
   * The dialog closes before the request is sent — `saveWithPickedMode` clears
   * the open flag, then awaits a tick and submits — so a dialog-hidden wait
   * returns while the PUT is still in flight and a caller reading the alert
   * back sees the pre-save copy. The editor closing is the signal that the save
   * actually round-tripped.
   */
  async confirmSaveMode() {
    await this.page.locator(this.locators.primaryBtn).click();
    await expect(this.page.locator(this.locators.dialog)).toBeHidden({ timeout: 30000 });
    await expect(this.page.locator(this.locators.submit)).toBeHidden({ timeout: 30000 });
  }

  async cancelSaveMode() {
    await this.page.locator(this.locators.secondaryBtn).click();
    await expect(this.page.locator(this.locators.dialog)).toBeHidden();
  }

  // ── assertions ─────────────────────────────────────────────────────────

  async expectDialogOpen() {
    await expect(this.page.locator(this.locators.dialog)).toBeVisible({ timeout: 15000 });
  }

  async expectDialogClosed() {
    await expect(this.page.locator(this.locators.dialog)).toBeHidden();
  }

  async expectLead(text) {
    await expect(this.page.locator(this.locators.lead)).toHaveText(text);
  }

  async expectWarning(text) {
    await expect(this.page.locator(this.locators.warning)).toHaveText(text);
  }

  async expectNoWarning() {
    await expect(this.page.locator(this.locators.warning)).toHaveCount(0);
  }

  async expectNote(text) {
    await expect(this.page.locator(this.locators.note)).toHaveText(text);
  }

  async expectPrimaryButtonLabel(text) {
    await expect(this.page.locator(this.locators.primaryBtn)).toHaveText(text);
  }

  async expectSaveModeSelected(mode) {
    await expect(this.page.locator(this.modeOption(mode))).toHaveAttribute('data-state', 'on');
  }

  async expectQueryModeSelected(mode) {
    await expect(this.page.locator(this.modeTab(mode))).toHaveAttribute('data-state', 'on');
  }

  async expectModeToggleHidden() {
    await expect(this.page.locator(this.locators.modeToggle)).toBeHidden();
  }

  async expectOnEditor() {
    await expect(this.page.locator(this.locators.submit)).toBeVisible();
  }

  /**
   * The dialog is the only thing between Save and the request, so "no dialog"
   * is asserted by the save completing: the editor closes back to the list.
   */
  async expectSavedWithoutDialog() {
    await this.expectDialogClosed();
    await expect(this.page.locator(this.locators.submit)).toBeHidden({ timeout: 30000 });
  }

  /** Edit locks the stream select but still shows the alert's stream on it. */
  async expectStreamName(streamName) {
    await expect(this.page.locator(this.locators.streamTrigger))
      .toHaveAttribute('data-test-selected-value', streamName, { timeout: 20000 });
  }

  async expectThreshold(value) {
    // The field repaints from the fetched alert, so allow for the round trip.
    await expect(this.page.locator(this.locators.threshold)).toHaveValue(value, { timeout: 20000 });
  }

  async expectSqlContains(text) {
    await expect(this.page.locator(this.locators.queryEditor).first())
      .toContainText(text, { timeout: 20000 });
  }

  /** A blocked Save no longer toasts: its button counts the issues and the footer names where they are. */
  async expectValidationToast() {
    await expectSaveNamesIssues(this.page);
  }

  async expectDetailConditionCountOnly() {
    const condition = this.page.locator(this.locators.detailCondition);
    // A Builder condition is plain text in the value div; a query renders as a code block.
    await expect(condition.locator('[data-test="alerts-alertconfigsummary-condition-value"]')).toContainText(/count >=/);
    await expect(condition).not.toContainText('SELECT');
  }

  async expectDetailConditionShowsSql() {
    await expect(this.page.locator(this.locators.detailCondition)).toContainText('SELECT');
  }
}
