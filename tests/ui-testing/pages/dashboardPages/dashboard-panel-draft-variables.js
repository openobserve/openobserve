// Backs dashboard-17724-draft-editor-variables.spec.js: panel editor variables load after the draft restore dialog.
import { expect } from "@playwright/test";
import { answerPanelDraftRestore, PANEL_DRAFT_RESTORE_DIALOG } from "./panel-leave-dialog.js";

const DRAFT_KEY_PREFIX = "o2_panel_draft:";

export default class DashboardPanelDraftVariables {
  constructor(page) {
    this.page = page;
    this.panelNameInput = page.locator('[data-test="dashboard-panel-name"]').filter({ visible: true });
    this.restoreDialog = page.locator(PANEL_DRAFT_RESTORE_DIALOG);
  }

  variableTrigger(name) {
    return this.page.locator(`[data-test="variable-selector-${name}-inner-trigger"]`).filter({ visible: true });
  }

  urlVariable(name) {
    return new URL(this.page.url()).searchParams.get(`var-${name}`);
  }

  async draftCount() {
    return this.page.evaluate(
      (prefix) => Object.keys(window.localStorage).filter((k) => k.startsWith(prefix)).length,
      DRAFT_KEY_PREFIX,
    );
  }

  async editPanelNameAndWaitForDraft(suffix) {
    await this.panelNameInput.click();
    await this.panelNameInput.press("End");
    await this.panelNameInput.pressSequentially(suffix);
    // The editor autosaves its draft about a second after the last edit.
    await expect.poll(() => this.draftCount(), { timeout: 15000 }).toBeGreaterThan(0);
  }

  // The bug needs an editor URL with no var- values, as a bookmarked or shared editor link has.
  async reopenEditorWithoutVariables() {
    const url = new URL(this.page.url());
    for (const key of [...url.searchParams.keys()]) {
      if (key.startsWith("var-")) url.searchParams.delete(key);
    }
    await this.page.goto(url.toString(), { waitUntil: "domcontentloaded" });
  }

  async answerRestoreDialog(choice) {
    await expect(this.restoreDialog).toBeVisible({ timeout: 30000 });
    expect(await answerPanelDraftRestore(this.page, { choice, timeout: 15000 })).toBe(true);
  }

  // Returns the value the variable settled on, read from the URL the editor writes.
  async expectVariableLoaded(name) {
    await expect.poll(() => this.urlVariable(name) || "", { timeout: 30000 }).not.toBe("");
    const value = this.urlVariable(name);
    await expect(this.variableTrigger(name)).toContainText(value, { timeout: 15000 });
    await expect(this.variableTrigger(name)).not.toContainText("No Data Found");
    return value;
  }

  async clearDrafts() {
    await this.page.evaluate((prefix) => {
      for (const k of Object.keys(window.localStorage)) if (k.startsWith(prefix)) window.localStorage.removeItem(k);
    }, DRAFT_KEY_PREFIX);
  }
}
