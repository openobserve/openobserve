// Dashboard PromQL Query Editor page object
// Encapsulates the PromQL custom-query Monaco editor used by the
// dashboard-promql-suggestions e2e spec. All locators here use data-test
// attributes only. Suggestion assertions read the Monaco model and the
// suggest controller via page.evaluate — they never touch the
// `.monaco-editor`, `.suggest-widget`, or `.monaco-list-row` DOM.

import { expect } from "@playwright/test";
const testLogger = require("../../playwright-tests/utils/test-logger.js");
import { settlePanelLeave } from "./panel-leave-dialog.js";

export default class DashboardPromQLEditor {
  constructor(page) {
    this.page = page;

    // Query-type toggles
    this.promqlQueryTypeBtn = page.locator(
      '[data-test="dashboard-promql-query-type"]',
    );
    this.customQueryTypeBtn = page.locator(
      '[data-test="dashboard-custom-query-type"]',
    );

    // PromQL Monaco editor wrapper + the inner CodeQueryEditor host div
    this.queryEditor = page.locator(
      '[data-test="dashboard-panel-query-editor"]',
    );
    this.queryEditorHost = this.queryEditor.locator(
      '[data-test="query-editor"]',
    );
    this.discardPanelBtn = page.locator(
      '[data-test="dashboard-panel-discard"]',
    );

    // Range / Instant select in the PromQL "Options" row of the active query
    this.queryTypeSelectTrigger = page.locator(
      '[data-test="dashboard-promql-builder-query-type-trigger"]',
    );
  }

  // ----- Query type mode toggles -----------------------------------------

  /**
   * Whether this build exposes the PromQL query-type toggle.
   *
   * Must WAIT, not sample. `locator.isVisible()` resolves immediately against
   * the current DOM (and its `timeout` option is documented as ignored), while
   * this button only renders once selectStreamType("metrics") has settled — so
   * the old point-in-time check reported "PromQL unavailable" purely because it
   * asked too early. Callers turn that into `test.skip()`, so a race quietly
   * removed tests from the run and the suite still reported green: 2 of the 4
   * PromQL-suggestion tests were skipped this way on alpha, where the toggle is
   * definitely present. A genuine absence (non-enterprise build) still skips,
   * just after actually waiting for it.
   *
   * @param {number} [timeout=15000] - ms to wait for the toggle before
   *   concluding PromQL is unavailable
   * @returns {Promise<boolean>}
   */
  async isPromqlAvailable(timeout = 15000) {
    return this.promqlQueryTypeBtn
      .waitFor({ state: "visible", timeout })
      .then(() => true)
      .catch(() => false);
  }

  async expectPromqlAvailable(timeout = 15000) {
    await expect(this.promqlQueryTypeBtn, "PromQL button must render on metrics panels").toBeVisible({ timeout });
  }

  async switchToPromql() {
    await this.promqlQueryTypeBtn.waitFor({
      state: "visible",
      timeout: 10000,
    });
    await this.promqlQueryTypeBtn.click();
  }

  async switchToCustomQuery() {
    await this.customQueryTypeBtn.waitFor({
      state: "visible",
      timeout: 10000,
    });
    await this.customQueryTypeBtn.click();
  }

  /**
   * Option of the Range / Instant select.
   * @param {"Range"|"Instant"} label
   */
  getQueryTypeOption(label) {
    return this.page.locator(
      `[data-test="dashboard-promql-builder-query-type-option"][data-test-label="${label}"]`,
    );
  }

  /**
   * Pick the PromQL query type of the active query tab.
   * Retries the open → pick cycle, since OSelect closes its popover when an
   * ancestor scrolls or re-renders right after opening.
   * @param {"Range"|"Instant"} label
   */
  async selectQueryType(label) {
    const option = this.getQueryTypeOption(label);
    await this.queryTypeSelectTrigger.waitFor({ state: "visible", timeout: 10000 });
    await expect(async () => {
      if ((await this.queryTypeSelectTrigger.getAttribute("data-state")) !== "open") {
        await this.queryTypeSelectTrigger.click();
      }
      await option.waitFor({ state: "visible", timeout: 3000 });
      // Short timeout: a re-render detaches the option, and a default-length click would use up the whole retry window.
      await option.click({ timeout: 3000 });
      await expect(this.queryTypeSelectTrigger).toContainText(label, { timeout: 3000 });
    }).toPass({ timeout: 20000, intervals: [300, 700, 1500] });
    testLogger.debug("PromQL query type selected", { label });
  }

  async discardPanelIfVisible() {
    // Same reason as isPromqlAvailable: isVisible() ignores `timeout` and does
    // not wait, so this could miss a discard button that was about to render.
    const visible = await this.discardPanelBtn
      .waitFor({ state: "visible", timeout: 2000 })
      .then(() => true)
      .catch(() => false);
    if (visible) {
      await this.discardPanelBtn.click().catch(() => {});
      await settlePanelLeave(this.page, { timeout: 10000 }).catch(() => {});
    }
  }

  // ----- Editor focus / lifecycle ----------------------------------------

  async waitForEditorReady(timeout = 15000) {
    await this.queryEditor.waitFor({ state: "visible", timeout });
    await this.queryEditorHost.waitFor({ state: "visible", timeout });
    // Wait for Monaco to attach to window and create the editor instance.
    await this.page.waitForFunction(
      () => {
        const m = (window).monaco;
        if (!m || !m.editor || typeof m.editor.getEditors !== "function") {
          return false;
        }
        const editors = m.editor.getEditors();
        return Array.isArray(editors) && editors.length > 0;
      },
      undefined,
      { timeout },
    );
  }

  // Click the editor wrapper so the embedded Monaco textarea gains focus.
  async focusEditor() {
    await this.waitForEditorReady();
    await this.queryEditorHost.click();
    await this.page.waitForTimeout(200);
  }

  // ----- Model-level read/write (no DOM scraping) ------------------------

  // Clear the editor content via the Monaco model. Avoids relying on Ctrl+A
  // selecting only inside the editor (the suggest widget can swallow keys).
  async clearEditor() {
    await this.page.evaluate(() => {
      const m = (window).monaco;
      if (!m || !m.editor) return;
      const editors = m.editor.getEditors();
      const editor = editors[editors.length - 1];
      if (!editor) return;
      editor.focus();
      editor.setValue("");
    });
    await this.focusEditor();
    await this.page.waitForTimeout(150);
  }

  // Replace the editor value via the Monaco model and refocus.
  async setEditorValue(text) {
    await this.page.evaluate((value) => {
      const m = (window).monaco;
      if (!m || !m.editor) return;
      const editors = m.editor.getEditors();
      const editor = editors[editors.length - 1];
      if (!editor) return;
      editor.focus();
      editor.setValue(value);
    }, text);
    await this.focusEditor();
    await this.page.waitForTimeout(200);
  }

  // Read the current editor content from the Monaco model.
  async getEditorValue() {
    return this.page.evaluate(() => {
      const m = (window).monaco;
      if (!m || !m.editor) return "";
      const editors = m.editor.getEditors();
      const editor = editors[editors.length - 1];
      if (!editor) return "";
      const model = editor.getModel();
      return model ? model.getValue() : "";
    });
  }

  // ----- Typing helpers --------------------------------------------------

  // Type literal text into the focused editor. The editor must already have
  // focus (call focusEditor() / clearEditor() / setEditorValue() first).
  async typeInEditor(text, options = {}) {
    const delay = options.delay ?? 50;
    await this.page.keyboard.type(text, { delay });
  }

  async pressKey(key) {
    await this.page.keyboard.press(key);
  }

  async dismissSuggestions() {
    await this.page.keyboard.press("Escape");
  }

  // ----- Suggestion introspection (Monaco model, not DOM) ----------------

  // Trigger Monaco's suggest action programmatically and wait for the
  // suggest controller to surface a non-empty, settled list.
  async triggerSuggestionsAndWait(timeout = 10000) {
    await this.page.keyboard.press("Control+Space");
    await this.waitForSuggestionsReady(timeout);
  }

  // Poll the editor's suggest controller until it reports an Open state with
  // at least one completion item. Returns when the widget would be visible
  // to the user, but does not read any DOM nodes.
  async waitForSuggestionsReady(timeout = 10000) {
    await this.page.waitForFunction(
      () => {
        const m = (window).monaco;
        const editors = m?.editor?.getEditors?.() || [];
        const editor = editors[editors.length - 1];
        if (!editor) return false;
        const ctrl = editor.getContribution(
          "editor.contrib.suggestController",
        );
        if (!ctrl || !ctrl.model) return false;
        const items =
          ctrl.model._completionModel?.items ?? ctrl.model.items ?? [];
        const state = ctrl.model._state ?? ctrl.model.state;
        // state 2 (Open) in modern Monaco; some versions: 1 (Auto/Open)
        // any non-loading state with items satisfies the assertion.
        return Array.isArray(items) && items.length > 0;
      },
      undefined,
      { timeout },
    );
  }

  // Read the labels of the current suggestions from the suggest controller.
  async getSuggestionLabels(limit = 20) {
    return this.page.evaluate((max) => {
      const m = (window).monaco;
      const editors = m?.editor?.getEditors?.() || [];
      const editor = editors[editors.length - 1];
      if (!editor) return [];
      const ctrl = editor.getContribution(
        "editor.contrib.suggestController",
      );
      const rawItems =
        ctrl?.model?._completionModel?.items ??
        ctrl?.model?.items ??
        [];
      return rawItems
        .slice(0, max)
        .map((item) => {
          const completion = item?.completion || item;
          if (!completion) return "";
          if (typeof completion.label === "string") return completion.label;
          if (
            completion.label &&
            typeof completion.label.label === "string"
          ) {
            return completion.label.label;
          }
          return "";
        })
        .filter(Boolean);
    }, limit);
  }

  async getSuggestionCount() {
    const labels = await this.getSuggestionLabels(1000);
    return labels.length;
  }

  // Re-triggers via Monaco's action because metric keywords land asynchronously and the first trigger can beat them.
  async triggerAndWaitForSuggestions({ totalTimeoutMs = 30000, perTryTimeoutMs = 5000 } = {}) {
    const deadline = Date.now() + totalTimeoutMs;
    let lastCount = 0;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        await this.page.evaluate(() => {
          const m = window.monaco;
          const editors = m?.editor?.getEditors?.() || [];
          const editor = editors[editors.length - 1];
          if (!editor) return;
          editor.focus();
          editor.trigger("e2e", "editor.action.triggerSuggest", {});
        });
        await this.waitForSuggestionsReady(perTryTimeoutMs);
        lastCount = await this.getSuggestionCount();
        if (lastCount > 0) return lastCount;
      } catch (err) {
        lastError = err;
      }
      await this.dismissSuggestions();
    }
    if (lastError) {
      testLogger.warn(`Suggestions widget not visible: ${lastError.message}`);
    }
    return lastCount;
  }

  // Re-trigger until the list has settled past "...Loading" and the stale pre-debounce list into one holding a seeded entry.
  async waitForSeededSuggestions(matchesSeed, message) {
    let labels = [];
    await expect.poll(async () => {
      await this.triggerAndWaitForSuggestions({ totalTimeoutMs: 5000, perTryTimeoutMs: 2000 });
      labels = await this.getSuggestionLabels(1000);
      return !labels.includes("...Loading") && labels.some(matchesSeed);
    }, { message, timeout: 30000, intervals: [500, 1000, 2000] }).toBe(true);
    return labels;
  }

  isMetricEntry(label) {
    return /\([A-Za-z]+\)$/.test(label);
  }

  async logSuggestions(prefix, limit = 10) {
    const labels = await this.getSuggestionLabels(limit);
    testLogger.info(`${prefix}: ${labels.join(", ")}`);
  }

  // ----- High-level flows -------------------------------------------------

  // Reset editor to `cpu_usage{}` (a valid PromQL query) so the panel can be
  // applied + saved during teardown. Dismisses any open suggest widget.
  async resetToValidPromqlQuery(query = "cpu_usage{}") {
    await this.setEditorValue(query);
    await this.dismissSuggestions();
  }
}
