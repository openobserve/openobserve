/**
 * SloListPage - the SLO list (views/slos/SloList.vue)
 *
 * Row-level controls interpolate the SLO NAME, not its id:
 *   slos-slolist-edit-<name> / -delete-<name> / -move-<name> / -toggle-<name>
 * so every fixture in these specs uses a unique generated name. Two SLOs
 * sharing a name would produce colliding selectors, and the app does not
 * prevent that (see the open name-validation defect).
 */

import { expect } from '@playwright/test';
import fs from 'fs';
const testLogger = require('../../playwright-tests/utils/test-logger.js');

export class SloListPage {
  constructor(page) {
    this.page = page;
    this.locators = this._initializeLocators();
  }

  _initializeLocators() {
    return {
      title: '[data-test="slos-slolist-title"]',
      newButton: '[data-test="slos-slolist-new"]',
      importButton: '[data-test="slos-slolist-import"]',
      exportDialog: '[data-test="slos-slolist-export-dialog"]',
      exportDownload: '[data-test="slos-slolist-export-dialog"] [data-test="o-dialog-primary-btn"]',
      search: '[data-test="slos-slolist-search"]',
      searchThisFolder: '[data-test="slos-slolist-search-this-folder"]',
      searchAllFolders: '[data-test="slos-slolist-search-all-folders"]',
      folderCells: '[data-test="o2-table-cell-crossFolder"]',
      refresh: '[data-test="slos-slolist-refresh"]',
      table: '[data-test="slos-slolist-table"]',
      stats: '[data-test="slos-slolist-stats"]',
      deleteDialog: '[data-test="slos-slolist-delete-dialog"]',
      deleteConfirm: '[data-test="slos-slolist-delete-confirm"]',
      deleteAlertCount: '[data-test="slos-slolist-delete-alert-count"]',
      deleteAlertCountLoading: '[data-test="slos-slolist-delete-alert-count-loading"]',
      deleteAlertCountUnknown: '[data-test="slos-slolist-delete-alert-count-unknown"]',
    };
  }

  // Row-scoped selectors are built, not stored, because they carry the name.
  editButton(name) { return `[data-test="slos-slolist-edit-${name}"]`; }
  deleteButton(name) { return `[data-test="slos-slolist-delete-${name}"]`; }
  moveButton(name) { return `[data-test="slos-slolist-move-${name}"]`; }
  toggleButton(name) { return `[data-test="slos-slolist-toggle-${name}"]`; }
  exportButton(name) { return `[data-test="slos-slolist-export-${name}"]`; }
  typeFilterOption(value) { return `[data-test="slos-slolist-type-filter-${value}"]`; }

  // ------------------------------------------------------------- element getters

  getTable() { return this.page.locator(this.locators.table); }
  getToggle(name) { return this.page.locator(this.toggleButton(name)); }

  // ---------------------------------------------------------------- navigation

  async goto(orgId) {
    await this.page.goto(`/web/slos?org_identifier=${orgId}`);
    await expect(this.page.locator(this.locators.title)).toBeVisible({ timeout: 30000 });
    testLogger.navigation('SLO list');
  }

  async gotoFolder(orgId, folderId) {
    await this.page.goto(`/web/slos?org_identifier=${orgId}&folder=${encodeURIComponent(folderId)}`);
    await expect(this.page.locator(this.locators.title)).toBeVisible({ timeout: 30000 });
    testLogger.navigation('SLO list folder', { folderId });
  }

  async clickImport() {
    await this.page.locator(this.locators.importButton).click();
  }

  async refresh() {
    await this.page.locator(this.locators.refresh).click();
  }

  // ------------------------------------------------------------------- actions

  async search(text) {
    const field = this.page.locator(`${this.locators.search} [data-test$="-field"]`).first();
    await field.waitFor({ state: 'visible', timeout: 15000 });
    await field.fill(text);
    // Debounced filter; let it settle rather than racing the next assertion.
    await this.page.waitForTimeout(600);
  }

  /**
   * Narrow the list by SLI type.
   *
   * The type filter is an OToggleGroup, NOT an OSelect — there is no popover to
   * open, and the items report `data-state` so the click is verifiable rather
   * than assumed.
   */
  async filterByType(value) {
    const item = this.page.locator(this.typeFilterOption(value));
    await item.waitFor({ state: 'visible', timeout: 20000 });
    await item.click();
    await expect(item).toHaveAttribute('data-state', 'on', { timeout: 10000 });
    await this.page.waitForTimeout(400);
  }

  /** Narrow the list to one SLO; the row appearing is the settle signal, not a timer. */
  async filterTo(name) {
    const field = this.page.locator(`${this.locators.search} [data-test$="-field"]`).first();
    await field.waitFor({ state: 'visible', timeout: 15000 });
    await field.fill(name);
    await this.expectRowVisible(name);
  }

  /** Export one SLO as JSON through its row action and return the parsed file. */
  async exportRowAsJson(name) {
    await this.page.locator(this.exportButton(name)).click();
    await expect(this.page.locator(this.locators.exportDialog)).toBeVisible({ timeout: 15000 });
    const download = this.page.waitForEvent('download', { timeout: 30000 });
    await this.page.locator(this.locators.exportDownload).click();
    const file = await download;
    const text = fs.readFileSync(await file.path(), 'utf-8');
    testLogger.info('SLO exported', { name, file: file.suggestedFilename() });
    return { fileName: file.suggestedFilename(), text, json: JSON.parse(text) };
  }

  async openRow(name) {
    // The name cell navigates to detail; scope by the row's own edit control so
    // a substring match on another SLO's name cannot pick the wrong row.
    await this.page.locator(`text="${name}"`).first().click();
  }

  async clickEdit(name) {
    await this.page.locator(this.editButton(name)).click();
  }

  /** Open the delete confirmation without confirming it. */
  async openDeleteDialog(name) {
    await this.page.locator(this.deleteButton(name)).click();
    await expect(this.page.locator(this.locators.deleteDialog)).toBeVisible({ timeout: 15000 });
  }

  /**
   * Toggle the SLO and assert its pressed state actually changed.
   *
   * Reading the state before and after is the point: the enable call goes to the
   * server, and a silent failure would leave the control exactly as it was while
   * the click itself still "succeeded".
   */
  async expectToggleFlips(name) {
    const toggle = this.page.locator(this.toggleButton(name));
    await toggle.waitFor({ state: 'visible', timeout: 20000 });
    const before = await toggle.getAttribute('aria-pressed');
    await toggle.click();
    await expect(toggle).not.toHaveAttribute('aria-pressed', before ?? '', { timeout: 20000 });
    testLogger.info('SLO enabled-state toggled', { name, before });
  }

  /**
   * Delete an SLO through the UI, including the confirm dialog.
   *
   * The dialog reports how many alerts depend on the SLO, and that count is
   * fetched asynchronously — we wait for it to stop loading so the confirm
   * click cannot land while the dialog is still rearranging itself.
   */
  async deleteSlo(name) {
    await this.page.locator(this.deleteButton(name)).click();
    await expect(this.page.locator(this.locators.deleteDialog)).toBeVisible({ timeout: 15000 });
    await expect(
      this.page.locator(this.locators.deleteAlertCountLoading),
    ).toHaveCount(0, { timeout: 20000 });
    await this.page.locator(this.locators.deleteConfirm).click();
    await expect(this.page.locator(this.locators.deleteDialog)).toHaveCount(0, { timeout: 20000 });
    testLogger.info('SLO deleted via UI', { name });
  }

  // ---------------------------------------------------------------- assertions

  async expectListVisible() {
    await expect(this.page.locator(this.locators.title)).toBeVisible();
    await expect(this.page.locator(this.locators.table)).toBeVisible();
    await expect(this.page.locator(this.locators.newButton)).toBeVisible();
  }

  async expectRowVisible(name) {
    await expect(this.page.locator(this.editButton(name))).toBeVisible({ timeout: 30000 });
  }

  /**
   * The row is not in the CURRENT view.
   *
   * Never reloads — this is what search and type filters are asserted with, and
   * a reload would clear the very filter under test.
   */
  async expectRowAbsent(name) {
    await expect(this.page.locator(this.editButton(name))).toHaveCount(0, { timeout: 30000 });
  }

  /**
   * The SLO is gone from the SERVER, not merely from the rendered list.
   *
   * Re-reads the list between checks rather than trusting the asynchronous
   * client-side refresh that follows a delete; racing that refresh makes a
   * correctly-deleted SLO look like it survived. A reload cannot rescue a row
   * that genuinely still exists, so this stays honest.
   *
   * Distinct from `expectRowAbsent` on purpose: reloading is only safe when no
   * filter is in play.
   */
  async expectRowDeleted(name, { timeout = 30000 } = {}) {
    const locator = this.editButton(name);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if ((await this.page.locator(locator).count()) === 0) return;
      await this.page.reload();
      await this.page.waitForLoadState('domcontentloaded');
      await this.page.locator(this.locators.table).waitFor({ state: 'visible', timeout: 20000 });
    }
    await expect(this.page.locator(locator)).toHaveCount(0, { timeout: 5000 });
  }

  /** The async dependent-alert check has finished (the checking banner is gone). */
  async expectAlertCheckResolved() {
    await expect(this.page.locator(this.locators.deleteDialog)).toBeVisible({ timeout: 15000 });
    await expect(
      this.page.locator(this.locators.deleteAlertCountLoading),
    ).toHaveCount(0, { timeout: 20000 });
  }

  /** No dependents -> no warning. Silence here is the correct behaviour. */
  async expectNoAlertCountWarning() {
    await expect(this.page.locator(this.locators.deleteAlertCount)).toHaveCount(0);
    await expect(this.page.locator(this.locators.deleteAlertCountUnknown)).toHaveCount(0);
  }

  /**
   * Click a health stat tile, which doubles as a filter.
   *
   * Keys: budget_blown | at_risk | meeting | no_data | total.
   * `total` clears the filter rather than applying one.
   */
  async clickStat(key) {
    const tile = this.page.locator(`[data-test="slos-slolist-stat-${key}"]`);
    await tile.waitFor({ state: 'visible', timeout: 20000 });
    await tile.click();
    await this.page.waitForTimeout(500);
  }

  async expectStatSelected(key, selected) {
    await expect(this.page.locator(`[data-test="slos-slolist-stat-${key}"]`), `stat "${key}" selected`)
      .toHaveAttribute('aria-pressed', String(selected), { timeout: 15000 });
  }

  async closeDialogIfOpen() {
    const dialog = this.page.locator(this.locators.deleteDialog);
    if (await dialog.count() > 0 && await dialog.isVisible()) {
      await this.page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0, { timeout: 10000 });
    }
  }

  async expectCorrectedChip(name, visible = true) {
    const chip = this.page.locator(`[data-test="slos-slolist-corrected-${name}"]`);
    if (visible) await expect(chip).toBeVisible({ timeout: 20000 });
    else {
      // Absence only means something once the row itself has rendered.
      await this.expectRowVisible(name);
      await expect(chip).toHaveCount(0, { timeout: 20000 });
    }
  }

  scopeToggle(scope) {
    return this.page.locator(scope === 'all' ? this.locators.searchAllFolders : this.locators.searchThisFolder);
  }

  // The open folder is test-owned, so an exact row count proves nothing else leaked in, whatever the page size.
  async expectRowCount(count) {
    await expect(this.page.locator('[data-test^="slos-slolist-edit-"]')).toHaveCount(count, { timeout: 30000 });
  }

  async expectOnSloDetail() {
    await expect(this.page).toHaveURL(/\/slos\/[^/?]+/, { timeout: 15000 });
  }

  async goBack() {
    await this.page.goBack();
  }

  async selectSearchScope(scope) {
    const item = this.scopeToggle(scope);
    await item.click();
    await expect(item).toHaveAttribute('data-state', 'on', { timeout: 10000 });
  }

  async expectSearchScope(scope) {
    await expect(this.scopeToggle(scope)).toHaveAttribute('data-state', 'on', { timeout: 15000 });
    await expect(this.scopeToggle(scope === 'all' ? 'this' : 'all')).toHaveAttribute('data-state', 'off');
  }

  folderCell(name) {
    return this.page.locator(`tr:has(${this.editButton(name)}) ${this.locators.folderCells}`);
  }

  async expectFolderCell(name, folderName) {
    await expect(this.folderCell(name)).toHaveText(folderName, { timeout: 30000 });
  }

  async expectNoFolderColumn() {
    await expect(this.page.locator(this.locators.folderCells)).toHaveCount(0, { timeout: 15000 });
  }

  async clickRailFolder(folderName) {
    await this.page.locator(`[data-test="dashboard-folder-tab-name-${folderName}"]`).click();
  }

  async clickExcludeWindow(name) {
    await this.page.locator(`[data-test="slos-slolist-exclude-${name}"]`).click();
  }
}

export default SloListPage;
