// Dashboard actions page
// Methods : AddPanelName, SavePanel, ApplyDashboardBtn, AddNextPanel, GetTableRowCount, VerifyChartRenders

import { expect } from "@playwright/test";
import { SELECTORS, visibleOnly } from "./dashboard-selectors.js";
import { settlePanelLeave } from "./panel-leave-dialog.js";

// Default unit formatting abbreviates large legend values ("2.40K"); the empty key is an unscaled value.
const PIE_VALUE_SUFFIX_MULTIPLIER = { "": 1, K: 1e3, M: 1e6, B: 1e9, T: 1e12 };

export default class DashboardactionPage {
  constructor(page) {
    this.page = page;

    // The panel name is now an inline-edited title (OFormInlineEdit): a display
    // trigger swaps to an input on click. Click the trigger, then fill the input.
    // The display trigger holds a `-value` span with the (auto-generated) name.
    this.panelNameTrigger = page.locator('[data-test="dashboard-panel-name-trigger"]');
    this.panelNameInput = page.locator('[data-test="dashboard-panel-name-input"]');
    this.panelNameValue = page.locator('[data-test="dashboard-panel-name-value"]');
    this.panelSaveBtn = page.locator('[data-test="dashboard-panel-save"]');
    this.applyDashboard = page.locator('[data-test="dashboard-apply"]');
    this.addPanelBtn = page.locator('[data-test="dashboard-panel-add"]');
    this.layoutEditBtn = page.locator('[data-test="dashboard-edit-btn"]');
    this.layoutEditSaveBtn = page.locator('[data-test="dashboard-edit-save-btn"]');
    this.layoutEditDiscardBtn = page.locator('[data-test="dashboard-edit-discard-btn"]');
    this.layoutEditUndoBtn = page.locator('[data-test="dashboard-edit-undo-btn"]');
    this.layoutEditRedoBtn = page.locator('[data-test="dashboard-edit-redo-btn"]');
    this.layoutEditChangesCount = page.locator('[data-test="dashboard-edit-changes-count"]');
    this.layoutEditBadge = page.locator('[data-test="dashboard-edit-badge"]');
    this.layoutDiscardDialog = page.locator('[data-test="dashboard-edit-discard-dialog"]');
    this.layoutDiscardConfirmBtn = page.locator(
      '[data-test="dashboard-edit-discard-dialog"] [data-test="o-dialog-primary-btn"]'
    );
    this.layoutDiscardCancelBtn = page.locator(
      '[data-test="dashboard-edit-discard-dialog"] [data-test="o-dialog-secondary-btn"]'
    );
    this.layoutSettingsHeightInput = page.locator('[data-test="panel-layout-settings-height-input-field"]');
    this.layoutSettingsApplyBtn = page.locator(
      '[data-test="panel-layout-settings-drawer"] [data-test="o-dialog-primary-btn"]'
    );
    this.panelDragGrip = page.locator('[data-test="dashboard-panel-drag"]');
    this.lockedGrid = page.locator(".grid-stack.grid-stack-static");
    this.editingGrid = page.locator(".grid-stack.layout-editing");
    this.panelMenuEditPanel = page.locator('[data-test="dashboard-edit-panel"]');
    this.panelMenuEditLayout = page.locator('[data-test="dashboard-edit-layout"]');
    this.panelMenuDuplicate = page.locator('[data-test="dashboard-duplicate-panel"]');
    this.panelMenuDelete = page.locator('[data-test="dashboard-delete-panel"]');
    this.shareBtn = page.locator('[data-test="dashboard-share-btn"]');
    this.moreOptionsBtn = page.locator(SELECTORS.MORE_OPTIONS_BTN);
    this.addTabBtn = page.locator('[data-test="dashboard-tab-add-btn"]');
    this.dashboardBackBtn = page.locator('[data-test="dashboard-back-btn"]');
    this.dashboardTable = page.locator('[data-test="dashboard-panel-table"]');
    this.chartRenderer = page.locator('[data-test="dashboard-panel-table"], [data-test="chart-renderer"]');
    this.chartRendererSelector = '[data-test="chart-renderer"]';
    this.chartRendererCanvas = page.locator(this.chartRendererSelector);
    this.chartRendererCanvasEl = page.locator('[data-test="chart-renderer"] canvas');
    this.noDataElement = page.locator('[data-test="no-data"]');
    this.dashboardSearchInput = page.locator('[data-test="dashboard-search"]');
    this.discardPanelBtn = page.locator('[data-test="dashboard-panel-discard"]');
    // Error toast surfaced on validation/apply/save errors
    this.errorToast = page.locator('[data-test-variant="error"]');
    this.errorToastDismissBtn = this.errorToast.locator('[data-test="o-toast-dismiss"]');
    // Panel validation messages listed under the chart (DashboardErrors.vue)
    this.dashboardErrorItems = page.locator('[data-test="dashboard-errors-list-item"]');
    this.alertListPanel = page.locator('[data-test="dashboard-alert-list-panel"]').first();
    this.alertListRows = this.alertListPanel.locator(
      // tr only: cells such as o2-table-row-drag-handle share the data-test prefix.
      '[data-test="dashboard-alert-list-panel-table"] tr[data-test^="o2-table-row-"]'
    );
    this.alertListEmpty = this.alertListPanel.locator('[data-test="dashboard-alert-list-panel-empty"]');
    this.alertListStateCellSelector = (alertId) => `[data-test="dashboard-alert-list-panel-state-${alertId}"]`;
    // Inline OForm field error under the panel name input (shown when the
    // panel name is empty on save — the form schema blocks submit before any
    // toast is produced).
    this.panelNameError = page.locator('[data-test="dashboard-panel-name-error"]');
    // TanStack table data rows / cells (source data-tests in TenstackTable.vue)
    this.tableDataRow = page.locator('[data-test="dashboard-panel-table"] [data-test^="o2-table-row-"]');
    // Rendered table header cells (thead th) and the prefixed per-column header
    // cells (data-test="o2-table-th-<colId>") used for sort / pivot-total checks.
    this.tableHeaderCells = page.locator('[data-test="dashboard-panel-table"] thead tr th');
    this.tableThCells = page.locator('[data-test^="o2-table-th-"]');
    // Per-cell copy button revealed on hover over a rendered table cell.
    this.tableCellCopyBtn = page.locator("[data-test^='dashboard-table-cell-copy-']");

    // Rendered chart bar + the per-panel edit dropdown/menu, used to reopen a
    // saved panel in edit mode from the dashboard view.
    this.panelBar = page.locator('[data-test="dashboard-panel-bar"]');
    this.editPanelDropdownAny = page.locator('[data-test*="dashboard-edit-panel"][data-test$="-dropdown"]');
    this.editPanelMenuItem = page.locator('[data-test="dashboard-edit-panel"]');
  }

  /**
   * Reopen the first rendered panel in edit mode: hover its bar to reveal the
   * hover-actions dropdown, open it, and click Edit. Encapsulates the
   * hover → dropdown → edit chain the config specs use to verify persistence.
   */
  async openFirstPanelEditor() {
    await this.panelBar.first().hover();
    await this.editPanelDropdownAny.first().click();
    await this.editPanelMenuItem.click();
  }

  // Returns the error toast locator for assertions
  getErrorToast() {
    return this.errorToast;
  }

  // Generic visible-text locator for query-output / error-message assertions
  // (accepts a string or RegExp). Chain .first() as needed.
  getVisibleText(text) {
    return this.page.getByText(text);
  }

  // Returns the inline panel-name validation error locator for assertions
  getPanelNameError() {
    return this.panelNameError;
  }

  // Returns the auto-generated panel-name display locator (the read-only value
  // span shown in display mode) for asserting a name is always present.
  getPanelNameValue() {
    return this.panelNameValue;
  }

  // Returns all dashboard panel table data rows
  getTableDataRows() {
    return this.tableDataRow;
  }

  // Returns the first per-cell copy button (revealed on hovering a table cell)
  getFirstTableCellCopyButton() {
    return this.tableCellCopyBtn.first();
  }

  // Returns the nth data cell (data-test="o2-table-cell-<columnId>") of the first data row.
  // Excludes the nested o2-table-cell-copy-* / o2-table-cell-hover-actions-* elements,
  // which share the o2-table-cell- prefix but are not data cells.
  firstRowNthCell(index) {
    return this.tableDataRow
      .first()
      .locator(
        '[data-test^="o2-table-cell-"]:not([data-test^="o2-table-cell-copy-"]):not([data-test^="o2-table-cell-hover-actions-"])'
      )
      .nth(index);
  }

  //Verify no-data element is visible
  async verifyNoDataVisible() {
    await this.noDataElement.waitFor({ state: "visible" });
  }

  //Get the no-data locator (for use with expect)
  getNoDataLocator() {
    return this.noDataElement;
  }

  // Get chart-renderer canvas locator
  getChartRendererCanvas() {
    return this.chartRendererCanvas;
  }

  // Get the inner <canvas> element inside the chart-renderer
  getChartRendererCanvasElement() {
    return this.chartRendererCanvasEl;
  }

  getErrorToastWithText(text) {
    return this.errorToast.filter({ hasText: text });
  }

  // Get dashboard-error locator
  // DashboardErrors.vue has two nested elements with the same data-test attribute;
  // use .first() to avoid Playwright strict-mode throws on multi-element locators.
  getDashboardErrorLocator() {
    return this.page.locator('[data-test="dashboard-error"]').first();
  }

  // Generate a unique panel name
  generateUniquePanelName(prefix = "panel") {
    const randomStr = Math.random().toString(36).substring(2, 7);
    return `${prefix}_${Date.now()}_${randomStr}`;
  }

  // Add panel name
  async addPanelName(panelName) {
    // The panel name input is NOT a plain text box — when left untouched it
    // mirrors an auto-generated name derived from the chart config ("Count of
    // Kubernetes Namespace Name, Count of ... by ..."). Every config change
    // recomputes that name and re-renders the input, replacing the DOM node.
    //
    // A fill() issued while such a re-render is in flight hits a node that is
    // detached mid-action; Playwright retries internally but keeps resolving
    // into nodes that are themselves replaced, so it burns the full timeout
    // ("element was detached from the DOM, retrying"). A re-render landing
    // just AFTER a successful fill is equally bad: it silently restores the
    // auto-generated name and the panel saves under the wrong title.
    //
    // Re-open and re-fill until the value actually sticks, so a re-render
    // costs one attempt rather than the whole call, and verify the result
    // instead of assuming the fill held.
    const maxAttempts = 3;
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        // The trigger is only present while the editor is closed — clicking it
        // when the input is already open would toggle the editor shut.
        if (!(await this.panelNameInput.isVisible().catch(() => false))) {
          await this.panelNameTrigger.click({ timeout: 10000 });
        }
        await this.panelNameInput.waitFor({ state: "visible", timeout: 10000 });
        await this.panelNameInput.fill(panelName, { timeout: 10000 });

        // Confirm the value survived any re-render that raced the fill.
        if ((await this.panelNameInput.inputValue()) === panelName) return;
        lastError = new Error(
          `panel name reverted after fill (auto-generated name won the race)`
        );
      } catch (e) {
        lastError = e;
      }
    }

    throw new Error(
      `addPanelName: could not set panel name to "${panelName}" after ${maxAttempts} attempts. Last error: ${lastError?.message}`
    );
  }

  // Save panel button locator (for callers that only need a raw click)
  getPanelSaveBtn() {
    return this.panelSaveBtn;
  }

  // Raw discard-button locator for callers that answer the in-app leave dialog
  // themselves (discardPanel() answers it with Discard).
  getPanelDiscardBtn() {
    return this.discardPanelBtn;
  }

  getPanelBar() {
    return this.panelBar;
  }

  // Scoped to the rendered layout branch: PanelEditor.vue mounts the field list
  // twice, so the bare data-test matches 2 nodes.
  getFieldListSearchInput() {
    return this.page.locator(visibleOnly(SELECTORS.FIELD_LIST_SEARCH)).first();
  }

  // Save panel button
  async savePanel() {
    await this.panelSaveBtn.waitFor({ state: "visible" });
    await this.panelSaveBtn.click();
    // Wait for one of: successful navigation away from add_panel, a validation
    // error toast (deeper chart/query validation), or the inline panel-name
    // field error (empty name is blocked by the OForm schema before any toast
    // is produced). On success the URL changes; on failure one of the errors
    // surfaces and navigation never happens — without this race the whole call
    // would sit on the URL wait until it times out.
    await Promise.race([
      this.page.waitForURL(
        (url) => !url.pathname.includes("/add_panel"),
        { timeout: 20000 }
      ),
      this.errorToast.waitFor({ state: "visible", timeout: 20000 }),
      this.panelNameError.waitFor({ state: "visible", timeout: 20000 }),
    ]).catch(() => {});
  }

  /** Dismiss every visible error toast and wait until none is left. */
  async dismissErrorToasts() {
    for (let i = 0; i < 10 && (await this.errorToastDismissBtn.count()) > 0; i++) {
      await this.errorToastDismissBtn.first().click().catch(() => {});
    }
    await expect(this.errorToast).toHaveCount(0, { timeout: 10000 });
  }

  /**
   * Click Save on a panel whose config is invalid and prove the save was blocked.
   *
   * savePanel() alone cannot prove this on a repeat attempt: an error toast left over
   * from an earlier failed save resolves its wait at once, and the URL check that follows
   * passes before any navigation could happen. So this clears old error toasts first,
   * waits for a fresh toast naming the expected reason, and fails if the dashboard
   * save request (PUT/POST /api/{org}/dashboards/{id}) was sent.
   *
   * @param {string} expectedError - text the new error toast must contain
   */
  async savePanelExpectingBlocked(expectedError) {
    await this.dismissErrorToasts();
    const saveRequests = [];
    const onRequest = (request) => {
      const { pathname } = new URL(request.url());
      if (
        ["PUT", "POST"].includes(request.method()) &&
        /^\/api\/[^/]+\/dashboards\/(?!bulk$|move$)[^/]+$/.test(pathname)
      ) {
        saveRequests.push(`${request.method()} ${pathname}`);
      }
    };
    this.page.on("request", onRequest);
    try {
      await this.panelSaveBtn.waitFor({ state: "visible" });
      await this.panelSaveBtn.click();
      await expect(this.getErrorToastWithText(expectedError)).toBeVisible({ timeout: 20000 });
      await expect(this.page).toHaveURL(/\/add_panel/);
    } finally {
      this.page.off("request", onRequest);
    }
    expect(saveRequests, "a blocked save must not send the dashboard save request").toEqual([]);
  }

  /**
   * Save from the Save split button's menu and stay in the editor. A new panel's
   * URL switches to its panelId; the "Panel saved" toast confirms the save.
   */
  async saveAndKeepEditing() {
    await this.page.locator('[data-test="dashboard-panel-save-options-btn"]').click();
    await this.page.locator('[data-test="dashboard-panel-save-and-stay"]').click();
    await this.page.waitForURL((url) => url.searchParams.has("panelId"), { timeout: 20000 });
  }

  /** Ctrl/Cmd+S in the panel editor is Save and keep editing. */
  async saveAndKeepEditingWithShortcut() {
    await this.page.keyboard.press("ControlOrMeta+s");
    await this.page.waitForURL((url) => url.searchParams.has("panelId"), { timeout: 20000 });
  }

  async getErrorToastText() {
    await this.errorToast.first().waitFor({ state: "visible", timeout: 20000 });
    return (await this.errorToast.first().innerText()).replace(/\s+/g, " ").trim();
  }

  /**
   * Discard the current panel and return to the dashboard view page.
   * Use this for teardown when the panel intentionally holds an
   * incomplete/invalid config (which cannot pass save validation) or when the
   * test does not need to persist the panel. Discarding a panel with edits
   * opens the in-app "Leave with unsaved changes?" dialog, answered with
   * Discard so no browser draft lingers.
   * (Same handling as dashboard-multi-sql.js discardPanel; this is the
   * generic home for it since discard is not a multi-SQL-specific action.)
   */
  async discardPanel() {
    const discardBtn = this.page.locator('[data-test="dashboard-panel-discard"]');
    const dialogHandler = (dialog) => dialog.accept();
    this.page.on("dialog", dialogHandler);
    try {
      await discardBtn.waitFor({ state: "visible", timeout: 15000 });
      await discardBtn.click();
      return await settlePanelLeave(this.page);
    } finally {
      this.page.off("dialog", dialogHandler);
    }
  }

  //Apply dashboard button
  async applyDashboardBtn() {
    // Wait for the apply button to exist and be visible. If a stale picker
    // overlay (e.g. still-closing date-time portal) intercepts the click,
    // press Escape and retry — and fall back to a programmatic click that
    // ignores overlay interception entirely.
    await this.applyDashboard.waitFor({ state: "visible", timeout: 15000 });
    try {
      await this.applyDashboard.click({ timeout: 5000 });
    } catch {
      // Try to dismiss any lingering portal that's blocking the click.
      await this.page.keyboard.press("Escape").catch(() => {});
      await this.page.waitForTimeout(300);
      try {
        await this.applyDashboard.click({ timeout: 5000 });
      } catch {
        // Last resort — fire the click via the DOM. The handler is bound on
        // the button itself, so dispatching the event directly is safe.
        await this.applyDashboard.evaluate((el) => el.click());
      }
    }
  }

  // Wait for the apply button to be visible
  async waitForApplyVisible() {
    await this.applyDashboard.waitFor({ state: "visible" });
  }

  // Wait for the chart renderer element to be visible
  async waitForChartRendererVisible() {
    await this.chartRendererCanvas.waitFor({ state: "visible" });
  }

  // Take a screenshot of the chart renderer element
  async takeChartRendererScreenshot(filePath) {
    await this.chartRendererCanvas.screenshot({ path: filePath });
  }

  // Wait for chart to render
  async waitForChartToRender() {
    // On enterprise: while query runs the button switches to data-test="dashboard-cancel",
    // reverting to data-test="dashboard-apply" when done.
    // On non-enterprise: data-test="dashboard-apply" stays but the button is disabled while loading.
    // Either way, wait for the apply button to exist and not be disabled.
    await this.page.waitForFunction(() => {
      const applyBtn = document.querySelector('[data-test="dashboard-apply"]');
      if (!applyBtn) return false;
      return !applyBtn.disabled;
    }, undefined, { timeout: 30000 });
  }

  // The apply button stays enabled for ~100ms after the click, so waitForChartToRender alone can pass before the query starts and the table later resets to empty.
  async applyAndWaitForPromQLQuery(isTarget = () => true) {
    const promqlResponse = this.page.waitForResponse(
      (res) => res.url().includes("/prometheus/api/v1/query_range") && isTarget(new URL(res.url())),
      { timeout: 30000 }
    );
    await this.applyDashboardBtn();
    const response = await promqlResponse;
    // A streamed (text/event-stream) response may never report finished; waitForChartToRender covers completion.
    if (!(await response.headerValue("content-type"))?.includes("text/event-stream")) {
      await response.finished();
    }
    await this.waitForChartToRender();
    return response;
  }

  // Apply, then wait for its _search_stream query: Apply stays enabled briefly after the click,
  // so waitForChartToRender alone can pass before the query even starts.
  async applyAndWaitForSqlQuery() {
    const searchRequest = this.page
      .waitForRequest((req) => new URL(req.url()).pathname.endsWith("/_search_stream"), { timeout: 5000 })
      .catch(() => null);
    await this.applyDashboardBtn();
    const request = await searchRequest;
    if (request) {
      await request.response().catch(() => null);
    }
    await this.waitForChartToRender();
    return Boolean(request);
  }

  /** Resolves with the URL of the next PromQL query_range request; call before the action that fires it. */
  nextPromQLQueryRangeRequest() {
    return this.page
      .waitForRequest((req) => req.url().includes("/prometheus/api/v1/query_range"), { timeout: 30000 })
      .then((req) => new URL(req.url()));
  }

  //Dashboard panel actions(Edit, Layout, Duplicate, Inspector, Move, Delete)

  // Returns the per-panel edit dropdown locator (data-test keyed by panel name)
  getEditPanelDropdown(panelName) {
    return this.page.locator(
      `[data-test="dashboard-edit-panel-${panelName}-dropdown"]`
    );
  }

  /** Sorted sample values of every series in a PromQL query_range event-stream response. */
  async promqlSampleValues(response) {
    // The browser can abort the stream after the last event and keep no body, so fetch the same absolute range again.
    return (await (await this.page.request.get(response.url())).text())
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => {
        try {
          return JSON.parse(line.slice("data: ".length));
        } catch {
          return null;
        }
      })
      .flatMap((event) => event?.data?.result ?? [])
      .map((series) => Number((series.value ?? series.values?.at(-1))?.[1]))
      .sort((a, b) => a - b);
  }

  async selectPanelAction(panelName, action) {
    const actionDataTestIds = {
      Edit: "dashboard-edit-panel",
      Layout: "dashboard-edit-layout",
      Duplicate: "dashboard-duplicate-panel",
      Inspector: "dashboard-query-inspector-panel",
      Move: "dashboard-move-to-another-panel",
      Delete: "dashboard-delete-panel",
    };

    const actionTestId = actionDataTestIds[action];
    if (!actionTestId) throw new Error(`Unknown action: ${action}`);

    // The panel menu offers "Edit layout" only in layout edit mode, and only that item there.
    if (action === "Layout") await this.enterLayoutEdit();

    await this.page
      .locator(`[data-test="dashboard-edit-panel-${panelName}-dropdown"]`)
      .click();
    await this.page.locator(`[data-test="${actionTestId}"]`).click();
  }

  async enterLayoutEdit() {
    await this.layoutEditBtn.waitFor({ state: "visible" });
    await this.layoutEditBtn.click();
    await this.layoutEditSaveBtn.waitFor({ state: "visible" });
  }

  async saveLayoutEdit() {
    await this.layoutEditSaveBtn.click();
    await this.layoutEditSaveBtn.waitFor({ state: "hidden" });
  }

  async discardLayoutEdit() {
    await this.layoutEditDiscardBtn.click();
    const confirm = this.page.locator(
      '[data-test="dashboard-edit-discard-dialog"] [data-test="o-dialog-primary-btn"]'
    );
    await Promise.race([
      confirm.waitFor({ state: "visible" }),
      this.layoutEditSaveBtn.waitFor({ state: "hidden" }),
    ]).catch(() => {});
    if (await confirm.isVisible()) await confirm.click();
    await this.layoutEditSaveBtn.waitFor({ state: "hidden" });
  }

  getTabRenameBtn(tabId) {
    return this.page.locator(`[data-test="dashboard-tab-${tabId}-rename-btn"]`);
  }

  async openPanelMenu(panelName) {
    const dropdown = this.getEditPanelDropdown(panelName);
    await dropdown.waitFor({ state: "visible", timeout: 30000 });
    await dropdown.click();
  }

  async closePanelMenu() {
    await this.page.keyboard.press("Escape");
  }

  // Already in layout edit mode: the dialog's Apply only adds a draft step, it never saves.
  async applyPanelHeight(panelName, height) {
    await this.openPanelMenu(panelName);
    await this.panelMenuEditLayout.click();
    await this.layoutSettingsHeightInput.waitFor({ state: "visible" });
    await this.layoutSettingsHeightInput.fill(String(height));
    await this.layoutSettingsApplyBtn.click();
    await this.layoutSettingsHeightInput.waitFor({ state: "hidden" });
  }

  async undoLayoutEdit() {
    await this.layoutEditUndoBtn.click();
  }

  async redoLayoutEdit() {
    await this.layoutEditRedoBtn.click();
  }

  async requestLayoutDiscard() {
    await this.layoutEditDiscardBtn.click();
  }

  async confirmLayoutDiscard() {
    await this.layoutDiscardConfirmBtn.click();
    await this.layoutDiscardDialog.waitFor({ state: "hidden" });
  }

  async cancelLayoutDiscard() {
    await this.layoutDiscardCancelBtn.click();
    await this.layoutDiscardDialog.waitFor({ state: "hidden" });
  }

  async clickDashboardBack() {
    await this.dashboardBackBtn.click();
  }

  async pressLayoutShortcut(combo) {
    await this.page.keyboard.press(combo);
  }

  /**
   * Open a dashboard's view page directly by id.
   */
  async openDashboardById(dashboardId, { folderId = 'default', tabId = 'default' } = {}) {
    const url =
      `${process.env["ZO_BASE_URL"]}/web/dashboards/view` +
      `?org_identifier=${process.env["ORGNAME"]}` +
      `&dashboard=${dashboardId}&folder=${folderId}&tab=${tabId}`;
    await this.page.goto(url, { waitUntil: 'domcontentloaded' });
    await this.page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    await this.page
      .locator('[data-test="dashboard-panel-container"]')
      .first()
      .waitFor({ state: 'visible', timeout: 30000 });
  }

  // A single-query, single-stream panel hands straight to the alert form; only a lossy prefill asks first.
  /** Open the panel menu and pick "Create Alert". */
  async openCreateAlertFromPanel(panelName) {
    const dropdown = this.getEditPanelDropdown(panelName);
    await dropdown.waitFor({ state: "visible", timeout: 30000 });
    await dropdown.click();
    const createAlert = this.page.locator(
      '[data-test="dashboard-create-alert-from-panel"]'
    );
    await createAlert.waitFor({ state: "visible", timeout: 10000 });
    await createAlert.click();
  }

  /**
   * Click the add panel button to add a new panel after saving the previous one
   * Waits for UI to stabilize before clicking
   */
  async addNextPanel() {
    await this.page.waitForTimeout(2000);
    await this.addPanelBtn.waitFor({ state: "visible", timeout: 30000 });
    await this.addPanelBtn.click();
  }

  /**
   * Get the count of data rows in the dashboard panel table
   * Excludes empty header/footer rows within tbody
   * @returns {Promise<number>} Number of data rows
   */
  async getTableRowCount() {
    await this.page.waitForTimeout(2000);
    const rows = this.dashboardTable.locator('tbody tr');
    const totalRows = await rows.count();

    let dataRowCount = 0;
    for (let i = 0; i < totalRows; i++) {
      const firstCell = rows.nth(i).locator('td').first();
      const cellText = await firstCell.textContent().catch((err) => {
        // Cell may be detached or empty - return empty string to skip counting
        return '';
      });
      if (cellText && cellText.trim() !== '') {
        dataRowCount++;
      }
    }
    return dataRowCount;
  }

  /**
   * Verify that the chart or table renders successfully
   * @param {Function} expect - Playwright expect function
   */
  async verifyChartRenders(expect) {
    await expect(this.chartRenderer.first()).toBeVisible({ timeout: 15000 });
  }

  /**
   * Wait for a custom (ECharts) chart panel to actually render. ECharts stamps
   * the `_echarts_instance_` attribute on its host element only after init()
   * runs and the chart options are applied, so a visible host carrying that
   * attribute is proof the custom chart engine mounted and drew the option —
   * without depending on canvas pixel reads (the custom-chart canvas reports a
   * 0-width drawing buffer under headless layout, so a pixel scan can't work).
   * Polls because the custom chart applies its option asynchronously after Apply.
   * @param {Function} expect - Playwright expect function
   * @param {number} timeout
   */
  async expectCustomChartRendered(expect, timeout = 20000) {
    await expect(this.chartRendererCanvas.first()).toBeVisible({ timeout });
    await expect
      .poll(
        async () =>
          await this.page.evaluate(() =>
            Array.from(
              document.querySelectorAll('[data-test="chart-renderer"]')
            ).some(
              (h) => h.hasAttribute("_echarts_instance_") && h.offsetParent !== null
            )
          ),
        { timeout, intervals: [500, 1000, 1000, 2000, 2000] }
      )
      .toBe(true);
  }

  /** Waits for a Custom Chart panel, which draws inside a sandboxed iframe, not in [data-test="chart-renderer"]. */
  async expectSandboxChartRendered(expect, timeout = 20000) {
    const frame = this.page
      .frameLocator('[data-test="dashboard-custom-chart-sandbox"] iframe')
      .first();
    await expect(frame.locator("#chart[_echarts_instance_]")).toBeVisible({ timeout });
  }

  /**
   * Wait for the dashboard table panel to render AND contain at least one
   * populated data cell. Encapsulates a `page.waitForFunction` scoped to the
   * `data-test="dashboard-panel-table"` host (approved evaluate pattern) so
   * the spec doesn't inline `document.querySelector` / `td` element scans.
   * @param {number} timeout
   */
  async waitForTablePanelWithData(timeout = 15000) {
    await this.dashboardTable.waitFor({ state: "visible", timeout });
    await this.page.waitForFunction(
      () => {
        const table = document.querySelector(
          '[data-test="dashboard-panel-table"]',
        );
        if (!table) return false;
        const cells = table.querySelectorAll("td");
        return Array.from(cells).some(
          (cell) =>
            cell.offsetParent !== null && cell.textContent.trim().length > 0,
        );
      },
      undefined,
      { timeout },
    );
  }

  /**
   * Verify that actual data is plotted on the chart canvas.
   * Checks two things:
   *   1. No "no-data" placeholder is visible
   *   2. At least one canvas has colored (non-background, non-transparent) pixels
   *
   * Uses the same canvas pixel-scan approach as the multiwindow color spec.
   * @param {Function} expect - Playwright expect function
   */
  async verifyChartHasData(expect) {
    // 1. No "no data" placeholder
    const noDataVisible = await this.noDataElement.isVisible().catch(() => false);
    expect(noDataVisible).toBe(false);

    // 2. Canvas has non-background pixels; polled because a mounted canvas can still be awaiting its query.
    const scanCanvases = () => this.page.evaluate(() => {
      const canvases = document.querySelectorAll("canvas");
      for (const canvas of canvases) {
        if (canvas.width < 10 || canvas.height < 10) continue;
        try {
          const ctx = canvas.getContext("2d");
          if (!ctx) continue;
          const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
          let coloredPixels = 0;
          // Sample every 4th pixel for performance
          for (let i = 0; i < data.length; i += 16) {
            const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
            // Skip transparent and near-white (background) pixels
            if (a > 200 && !(r > 240 && g > 240 && b > 240)) {
              coloredPixels++;
            }
          }
          if (coloredPixels > 10) return true;
        } catch (_) {
          // Cross-origin canvas — skip
        }
      }
      return false;
    });
    await expect.poll(scanCanvases, { timeout: 15000 }).toBe(true);
  }

  /**
   * Verify no data element is hidden (data is present)
   * @param {Function} expect - Playwright expect function
   */
  async verifyNoErrors(expect) {
    const noErrors = await this.noDataElement.isHidden();
    expect(noErrors).toBeTruthy();
  }

  /**
   * Wait for the dashboard search input to be visible
   */
  async waitForDashboardSearchVisible() {
    await this.dashboardSearchInput.waitFor({ state: 'visible', timeout: 30000 });
    // Wait for the dashboard data to finish loading before returning so that
    // any subsequent search/filter operates on already-loaded data.
    await this.page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    await this.page.waitForTimeout(1000);
  }

  async getChartSeriesNames(scopeSelector = '[data-test="chart-renderer"]') {
    const names = (await this.getChartSeries(scopeSelector)).map((s) => s.name).filter(Boolean);
    return [...new Set(names)];
  }

  async getChartSeries(scopeSelector = '[data-test="chart-renderer"]') {
    const charts = await this.getChartOptionSnapshots(scopeSelector);
    return charts.flatMap((chart) =>
      chart.series.map((s) => ({
        name: s.name,
        values: s.points.map((point) =>
          Array.isArray(point) ? point[point.length - 1] : point,
        ),
      })),
    );
  }

  /**
   * Legend entries of the first rendered pie/donut, as its live legend formatter prints them.
   * @param {string} scopeSelector
   * @returns {Promise<Array<{name: string, value: number, label: string, valuesText: string}>>}
   */
  async getPieLegendEntries(scopeSelector = '[data-test="chart-renderer"]') {
    const [chart] = await this.getChartOptionSnapshots(scopeSelector);
    return chart?.legendEntries ?? [];
  }

  /**
   * Poll until the first pie/donut's legend entries satisfy `predicate`, then return them.
   * The formatter is swapped on every render, so a single read right after Apply can see the old one.
   * @param {(entries: Array<{name: string, value: number, label: string, valuesText: string}>) => boolean} predicate
   * @param {number} timeout
   */
  async waitForPieLegendEntries(predicate, timeout = 20000) {
    let entries = [];
    await expect
      .poll(
        async () => {
          entries = await this.getPieLegendEntries();
          return entries.length > 0 && predicate(entries);
        },
        { timeout, intervals: [300, 500, 1000, 2000] }
      )
      .toBe(true);
    return entries;
  }

  /**
   * Splits a legend entry's values text ("2002.00  52.05%") into its tokens; no values means none.
   * @param {{valuesText: string}} entry
   * @returns {string[]}
   */
  getPieLegendTokens(entry) {
    return entry.valuesText ? entry.valuesText.split(/\s{2,}/) : [];
  }

  /**
   * Poll until every pie legend entry shows exactly `count` value tokens, then return the entries.
   * @param {number} count - 1 for Value or Percent alone, 2 for both
   */
  async waitForPieLegendTokenCount(count) {
    return this.waitForPieLegendEntries((entries) =>
      entries.every((entry) => this.getPieLegendTokens(entry).length === count)
    );
  }

  /**
   * Assert every entry reads "<value>  <percent>%" with `decimals` digits, the value matching its slice
   * (a K/M/B/T abbreviation is expanded) and the percent matching its share of the positive total.
   * @param {Array<{name: string, value: number, valuesText: string}>} entries
   * @param {number} decimals - panel Decimals setting
   */
  async expectPieLegendValueAndPercent(entries, decimals = 2) {
    // Summed from the same snapshot: a second read can land on a later render with different data.
    const total = entries
      .map((entry) => entry.value)
      .filter((v) => Number.isFinite(v) && v > 0)
      .reduce((a, b) => a + b, 0);
    expect(total, "pie slice total").toBeGreaterThan(0);
    for (const entry of entries) {
      const [valueText, percentText] = this.getPieLegendTokens(entry);
      this._expectLegendValueMatches(entry, valueText, decimals);
      this._expectLegendPercentMatches(entry, percentText, decimals, total);
    }
  }

  /**
   * Assert every entry shows its name alone, with no value or percent appended.
   * @param {Array<{name: string, valuesText: string}>} entries
   */
  expectPieLegendNamesOnly(entries) {
    for (const entry of entries) {
      expect(entry.valuesText, `legend of ${entry.name} has no values`).toBe("");
    }
  }

  /**
   * Assert every entry shows only its value, with no percent.
   * @param {Array<{name: string, value: number, valuesText: string}>} entries
   * @param {number} decimals - panel Decimals setting
   */
  expectPieLegendValueOnly(entries, decimals = 2) {
    for (const entry of entries) {
      const tokens = this.getPieLegendTokens(entry);
      expect(tokens, `legend tokens of ${entry.name}`).toHaveLength(1);
      expect(tokens[0], `legend of ${entry.name}`).not.toContain("%");
      this._expectLegendValueMatches(entry, tokens[0], decimals);
    }
  }

  /**
   * Assert every entry shows only a percent with `decimals` digits.
   * @param {Array<{name: string, valuesText: string}>} entries
   * @param {number} decimals - panel Decimals setting
   */
  expectPieLegendPercentOnly(entries, decimals = 2) {
    const fraction = decimals > 0 ? `\\.\\d{${decimals}}` : "";
    for (const entry of entries) {
      expect(entry.valuesText, `legend of ${entry.name}`).toMatch(new RegExp(`^\\d+${fraction}%$`));
    }
  }

  _expectLegendValueMatches(entry, valueText, decimals) {
    const fraction = decimals > 0 ? `\\.\\d{${decimals}}` : "";
    // A metric declared as percent seeds the panel unit, so the value can carry "%" as well as a K/M/B/T scale.
    const match = String(valueText).match(new RegExp(`^(-?\\d+${fraction})(?:([KMBT])|%)?$`));
    expect(match, `value of ${entry.name} ("${valueText}")`).not.toBeNull();
    const multiplier = PIE_VALUE_SUFFIX_MULTIPLIER[match[2] ?? ""];
    // Half a unit of the last printed digit, scaled by the abbreviation.
    const tolerance = 0.5 * Math.pow(10, -decimals) * multiplier + 1e-9;
    expect(
      Math.abs(Number(match[1]) * multiplier - entry.value),
      `value of ${entry.name} ("${valueText}" vs ${entry.value})`
    ).toBeLessThanOrEqual(tolerance);
  }

  _expectLegendPercentMatches(entry, percentText, decimals, total) {
    const fraction = decimals > 0 ? `\\.\\d{${decimals}}` : "";
    expect(percentText, `percent of ${entry.name}`).toMatch(new RegExp(`^\\d+${fraction}%$`));
    const exactShare = (Math.max(entry.value, 0) / total) * 100;
    // Largest-remainder rounding puts a shown percent at most one last digit off its exact share.
    const tolerance = 1.01 * Math.pow(10, -decimals);
    expect(
      Math.abs(parseFloat(percentText) - exactShare),
      `percent of ${entry.name} ("${percentText}" vs ${exactShare.toFixed(4)})`
    ).toBeLessThanOrEqual(tolerance);
  }

  /**
   * Value-axis bounds and stacked series of the first rendered chart, read from the live ECharts option.
   * @param {"yAxis"|"xAxis"} valueAxis - the axis that carries values (xAxis for h-stacked)
   * @param {string} scopeSelector
   * @returns {Promise<{min: number|null, max: number|null, series: Array<{name: string, stack: string|null, points: Array}>}|null>}
   */
  async getChartValueAxisFit(valueAxis = "yAxis", scopeSelector = '[data-test="chart-renderer"]') {
    const [chart] = await this.getChartOptionSnapshots(scopeSelector);
    if (!chart) return null;
    const bounds = chart[valueAxis]?.[0] ?? {};
    return { min: bounds.min ?? null, max: bounds.max ?? null, series: chart.series };
  }

  // page.evaluate cannot share code, so the Vue-tree chart lookup lives in one page-side function handed to each reader.
  // Walks `_vnode` because `__vueParentComponent` is dev-only; returns [{ chart, host }] for charts inside the scope.
  async _withLiveCharts(scopeSelector, reader) {
    const finder = await this.page.evaluateHandle(() => (scopeSel) => {
      const scopes = Array.from(document.querySelectorAll(scopeSel));
      const found = [];
      const visited = new Set();
      const walk = (node, depth) => {
        if (!node || typeof node !== "object" || depth > 400 || visited.has(node)) return;
        visited.add(node);
        const comp = node.component;
        if (comp) {
          const state = comp.setupState || {};
          let chart = null;
          try {
            chart = "chart" in state ? state.chart : null;
          } catch {
            chart = null;
          }
          const host = state.chartRef;
          if (
            chart &&
            typeof chart.getOption === "function" &&
            host instanceof Element &&
            scopes.some((scope) => scope.contains(host))
          ) {
            found.push({ chart, host });
          }
          walk(comp.subTree, depth + 1);
        }
        if (node.suspense) walk(node.suspense.activeBranch, depth + 1);
        if (Array.isArray(node.children)) for (const c of node.children) walk(c, depth + 1);
      };
      walk(document.querySelector("#app")?._vnode, 0);
      return found;
    });
    try {
      return await finder.evaluate(reader, { scopeSel: scopeSelector });
    } finally {
      await finder.dispose();
    }
  }

  // Legend and axes are canvas-painted, so read the live option off each ECharts instance.
  async getChartOptionSnapshots(scopeSelector = '[data-test="chart-renderer"]') {
    return this._withLiveCharts(scopeSelector, (findCharts, { scopeSel }) => {
      const charts = [];
      const numberOrNull = (value) => (typeof value === "number" ? value : null);
      const axesOf = (axis) =>
        (Array.isArray(axis) ? axis : axis ? [axis] : []).map((a) => ({
          type: a?.type ?? null,
          min: numberOrNull(a?.min),
          max: numberOrNull(a?.max),
        }));
      const pointOf = (point) => {
        if (Array.isArray(point)) return point.map((v) => (v instanceof Date ? v.getTime() : v));
        return point !== null && typeof point === "object" ? point.value : point;
      };
      // Runs the live legend formatter per pie slice; "{b|name}  v  p%" rich text is split into label and values.
      const legendEntriesOf = (option) => {
        const legend = Array.isArray(option.legend) ? option.legend[0] : option.legend;
        const slices = (option.series?.[0]?.data ?? []).filter(
          (d) => d !== null && typeof d === "object" && d.name,
        );
        return slices.map((d) => {
          let raw = String(d.name);
          try {
            if (typeof legend?.formatter === "function") raw = String(legend.formatter(d.name));
          } catch {
            // Non-pie formatters may expect ECharts params; the snapshot must not drop the chart.
          }
          const match = raw.match(/^\{[a-z]+\|([^}]*)\}(?:\s+(.*))?$/);
          return {
            name: String(d.name),
            value: typeof d.value === "number" ? d.value : Number(d.value),
            label: match ? match[1] : raw,
            valuesText: match ? (match[2] ?? "").trim() : "",
          };
        });
      };
      for (const { chart, host } of findCharts(scopeSel)) {
        try {
          const option = chart.getOption() ?? {};
          charts.push({
            width: chart.getWidth(),
            height: chart.getHeight(),
            hostWidth: host.clientWidth,
            hostHeight: host.clientHeight,
            xAxis: axesOf(option.xAxis),
            yAxis: axesOf(option.yAxis),
            series: (option.series ?? []).map((s) => ({
              name: s?.name ? String(s.name) : "",
              type: s?.type ?? null,
              silent: s?.silent === true,
              stack: s?.stack === undefined || s?.stack === null ? null : String(s.stack),
              radius: s?.radius ?? null,
              center: Array.isArray(s?.center) ? s.center.map(String) : null,
              min: numberOrNull(s?.min),
              max: numberOrNull(s?.max),
              points: (s?.data ?? []).map(pointOf),
              pointNames: (s?.data ?? []).map((point) =>
                point !== null && typeof point === "object" && !Array.isArray(point) ? String(point.name ?? "") : "",
              ),
            })),
            legendEntries: legendEntriesOf(option),
          });
        } catch {
          // A disposed instance throws; it draws nothing anyway.
        }
      }
      return charts;
    });
  }

  // Segments are [start, end, rowIndex, styleIndex] with styleIndex -1 for "no data" (dropped here);
  // the hidden line series has one point per distinct sample time.
  async getStateTimelineLayout(scopeSelector = this.chartRendererSelector) {
    const [chart] = await this.getChartOptionSnapshots(scopeSelector);
    if (!chart) return null;
    const segmentSeries = chart.series.find((s) => s.type === "custom" && s.points.length > 0);
    const sampleSeries = chart.series.find((s) => s.type === "line");
    const rows = [];
    for (const [start, end, rowIndex, styleIndex] of segmentSeries?.points ?? []) {
      rows[rowIndex] ??= [];
      if (styleIndex !== -1) rows[rowIndex].push({ start, end });
    }
    return { rows: Array.from(rows, (row) => row ?? []), sampleTimes: sampleSeries?.points.length ?? 0 };
  }

  // Polls because freshly ingested samples can miss the panel's first query.
  async waitForStateTimelineLayout(rowCount, scopeSelector = this.chartRendererSelector) {
    let layout = null;
    await expect
      .poll(
        async () => {
          layout = await this.getStateTimelineLayout(scopeSelector);
          return layout ? layout.rows.filter((row) => row.length > 0).length : 0;
        },
        { timeout: 30000, message: `state timeline never drew ${rowCount} rows with data` },
      )
      .toBe(rowCount);
    return layout;
  }

  async applyAndGetStateTimelineLayout(rowCount) {
    await this.applyDashboardBtn();
    await this.waitForChartToRender();
    return this.waitForStateTimelineLayout(rowCount);
  }

  // Each seeded row holds one state, so Bands must join neighbours into segments wider than a bucket.
  expectStateTimelineBands(layout, bucketMs) {
    for (const row of layout.rows) {
      expect(row.length).toBeLessThan(layout.sampleTimes);
      expect(row.some((segment) => segment.end - segment.start > bucketMs)).toBe(true);
    }
  }

  // Cells never join equal neighbours: one cell per sample, none wider than its bucket.
  expectStateTimelineCells(layout, bucketMs) {
    for (const row of layout.rows) {
      expect(row.length).toBe(layout.sampleTimes);
      expect(row.every((segment) => segment.end - segment.start <= bucketMs)).toBe(true);
    }
  }

  // A sunburst is canvas-painted, so its rings, view root and slice positions are read off the live ECharts
  // instance; ECharts can still hand back a sector it detached on re-root, hence the `el.parent` check.
  async getSunburstState(scopeSelector = this.chartRendererSelector) {
    return this._withLiveCharts(scopeSelector, (findCharts, { scopeSel }) => {
      const found = findCharts(scopeSel)
        .map(({ chart }) => chart)
        .find((chart) => {
          try {
            return chart.getOption()?.series?.[0]?.type === "sunburst";
          } catch {
            return false; // A disposed instance throws.
          }
        });
      if (!found) return null;

      const series = found.getOption().series[0];
      const treeDepth = (nodes) =>
        Array.isArray(nodes) && nodes.length ? 1 + Math.max(...nodes.map((n) => treeDepth(n.children))) : 0;
      const seriesModel = found.getModel().getSeriesByIndex(0);
      const data = seriesModel.getData();
      const rect = found.getDom().getBoundingClientRect();
      const slices = [];
      for (let i = 0; i < data.count(); i++) {
        const el = data.getItemGraphicEl(i);
        const treeNode = data.tree.getNodeByDataIndex(i);
        if (!el?.shape || !el.parent || el.invisible || el.ignore || !treeNode || treeNode.depth < 1) continue;
        const { cx, cy, r0, r, startAngle, endAngle } = el.shape;
        const angle = (startAngle + endAngle) / 2;
        const radius = (r0 + r) / 2;
        slices.push({
          name: String(treeNode.name ?? ""),
          depth: treeNode.depth,
          value: Number(treeNode.getValue?.() ?? 0),
          x: rect.left + cx + radius * Math.cos(angle),
          y: rect.top + cy + radius * Math.sin(angle),
        });
      }
      return {
        depth: treeDepth(series.data),
        rootNames: (series.data ?? []).map((n) => String(n.name ?? "")),
        labelsShown: series.label?.show !== false,
        nodeClick: series.nodeClick ?? null,
        viewRoot: String(seriesModel.getViewRoot?.()?.name ?? ""),
        slices,
      };
    });
  }

  /** Poll until a sunburst is drawn, and return its state. */
  async waitForSunburst(timeout = 20000) {
    let state = null;
    await expect
      .poll(async () => {
        state = await this.getSunburstState();
        return state?.slices?.length ?? 0;
      }, { timeout, message: "sunburst never drew any slice" })
      .toBeGreaterThan(0);
    return state;
  }

  // The largest slice is the easiest real click target; ring 1 is the innermost ring.
  async clickLargestSunburstSlice(ringDepth = 1) {
    const state = await this.waitForSunburst();
    const ring = state.slices.filter((slice) => slice.depth === ringDepth);
    if (!ring.length) throw new Error(`No sunburst slice drawn on ring ${ringDepth}`);
    const slice = ring.reduce((a, b) => (b.value > a.value ? b : a));
    await this.page.mouse.move(slice.x, slice.y);
    await this.page.mouse.click(slice.x, slice.y);
    return slice;
  }

  // A funnel is canvas-painted too: each stage is an ECharts polygon, so its drawn centre (page coordinates)
  // and its rendered label text are read off the live instance. Stages come back in data (query) order.
  async getFunnelState(scopeSelector = this.chartRendererSelector) {
    return this._withLiveCharts(scopeSelector, (findCharts, { scopeSel }) => {
      const found = findCharts(scopeSel)
        .map(({ chart }) => chart)
        .find((chart) => {
          try {
            return chart.getOption()?.series?.[0]?.type === "funnel";
          } catch {
            return false; // A disposed instance throws.
          }
        });
      if (!found) return null;

      const series = found.getOption().series[0];
      const data = found.getModel().getSeriesByIndex(0).getData();
      const rect = found.getDom().getBoundingClientRect();
      const stages = [];
      for (let i = 0; i < data.count(); i++) {
        const el = data.getItemGraphicEl(i);
        const points = el?.shape?.points;
        if (!Array.isArray(points) || !points.length || el.invisible || el.ignore) continue;
        const cx = points.reduce((sum, p) => sum + p[0], 0) / points.length;
        const cy = points.reduce((sum, p) => sum + p[1], 0) / points.length;
        const label = el.getTextContent?.();
        stages.push({
          name: String(data.getName(i) ?? ""),
          value: Number(data.get("value", i) ?? 0),
          labelText: label && !label.ignore && !label.invisible ? String(label.style?.text ?? "") : "",
          x: rect.left + cx,
          y: rect.top + cy,
        });
      }
      return {
        sort: series.sort ?? null,
        orient: series.orient ?? null,
        stages,
      };
    });
  }

  /** Poll until a funnel is drawn, and return its state. */
  async waitForFunnel(timeout = 20000) {
    let state = null;
    await expect
      .poll(async () => {
        state = await this.getFunnelState();
        return state?.stages?.length ?? 0;
      }, { timeout, message: "funnel never drew any stage" })
      .toBeGreaterThan(0);
    return state;
  }

  /** Stage names as drawn: top to bottom when vertical, left to right when horizontal. */
  funnelDrawOrder(state) {
    const axis = state.orient === "horizontal" ? "x" : "y";
    return [...state.stages].sort((a, b) => a[axis] - b[axis]).map((stage) => stage.name);
  }

  /** Stage names ordered by value, largest first (smallest first with `ascending`). */
  funnelNamesByValue(state, ascending = false) {
    return [...state.stages]
      .sort((a, b) => (ascending ? a.value - b.value : b.value - a.value))
      .map((stage) => stage.name);
  }

  /** Rendered label text of the named funnel stage, or "" while it is not drawn. */
  async getFunnelStageLabel(name) {
    const state = await this.getFunnelState();
    return state?.stages.find((stage) => stage.name === name)?.labelText ?? "";
  }

  // The largest stage is the widest, so it is the easiest real click target.
  async clickLargestFunnelStage() {
    const state = await this.waitForFunnel();
    const stage = state.stages.reduce((a, b) => (b.value > a.value ? b : a));
    await this.page.mouse.move(stage.x, stage.y);
    await this.page.mouse.click(stage.x, stage.y);
    return stage;
  }

  // Canvas-painted, so the drawn nodes (page positions, label text) and edges (drawn label text) are read
  // off the live ECharts instance.
  async getNodeGraphState(scopeSelector = this.chartRendererSelector) {
    return this._withLiveCharts(scopeSelector, (findCharts, { scopeSel }) => {
      const found = findCharts(scopeSel)
        .map(({ chart }) => chart)
        .find((chart) => {
          try {
            return chart.getOption()?.series?.[0]?.type === "graph";
          } catch {
            return false; // A disposed instance throws.
          }
        });
      if (!found) return null;

      const series = found.getOption().series[0];
      // A lazy setOption (e.g. right after a node drop) leaves the series without its graph for a frame.
      const seriesModel = found.getModel()?.getSeriesByIndex(0);
      const nodeData = seriesModel?.getData?.();
      const edgeData = nodeData?.graph?.edgeData;
      if (!nodeData || !edgeData) return null;
      const rect = found.getDom().getBoundingClientRect();
      const shownText = (label) =>
        label && !label.ignore && !label.invisible ? String(label.style?.text ?? "") : "";
      const nodes = [];
      for (let i = 0; i < nodeData.count(); i++) {
        const item = (series.data ?? [])[i] ?? {};
        const layout = nodeData.getItemLayout(i);
        const [px, py] = layout ? found.convertToPixel({ seriesIndex: 0 }, layout) : [NaN, NaN];
        const el = nodeData.getItemGraphicEl(i);
        nodes.push({
          name: String(nodeData.getName(i) ?? ""),
          value: Number(item.value ?? 0),
          self: item.self ?? null,
          symbolSize: Number(item.symbolSize ?? 0),
          labelText: shownText(el?.getSymbolPath?.()?.getTextContent?.()),
          x: rect.left + px,
          y: rect.top + py,
        });
      }
      const edges = (series.links ?? []).map((link, i) => ({
        source: String(link.source),
        target: String(link.target),
        value: Number(link.value ?? 0),
        labelText: shownText(edgeData.getItemGraphicEl(i)?.getTextContent?.()),
      }));
      return { nodes, edges };
    });
  }

  /** Poll until a node graph is drawn with at least one node, and return its state. */
  async waitForNodeGraph(timeout = 20000) {
    let state = null;
    await expect
      .poll(async () => {
        state = await this.getNodeGraphState();
        return state?.nodes?.length ?? 0;
      }, { timeout, message: "node graph never drew any node" })
      .toBeGreaterThan(0);
    return state;
  }

  /** The named node of a node graph state; throws when it is not drawn. */
  nodeGraphNode(state, name) {
    const node = state?.nodes.find((n) => n.name === name);
    if (!node) throw new Error(`Node graph has no node "${name}"`);
    return node;
  }

  /** The source → target edge of a node graph state, or undefined when it is not drawn. */
  nodeGraphEdge(state, source, target) {
    return state?.edges.find((e) => e.source === source && e.target === target);
  }

  /** The named node as drawn now, or null while the chart is mid-redraw (so a poll waits instead of throwing). */
  async getNodeGraphNodeOrNull(name) {
    const state = await this.getNodeGraphState();
    return state?.nodes.find((n) => n.name === name) ?? null;
  }

  /** Drawn value label of the source → target edge: "" when hidden, null while the chart is mid-redraw. */
  async getNodeGraphEdgeLabel(source, target) {
    const state = await this.getNodeGraphState();
    if (!state?.nodes?.length) return null;
    return this.nodeGraphEdge(state, source, target)?.labelText ?? "";
  }

  /** Node names, sorted. */
  nodeGraphNodeNames(state) {
    return state.nodes.map((n) => n.name).sort();
  }

  /** Edges as sorted "source->target" strings. */
  nodeGraphEdgePairs(state) {
    return state.edges.map((e) => `${e.source}->${e.target}`).sort();
  }

  /** Edges whose value label is drawn (not hover-only). */
  nodeGraphDrawnEdgeLabels(state) {
    return state.edges.filter((e) => e.labelText);
  }

  /** Page position of each node, by name. */
  nodeGraphPositions(state) {
    return Object.fromEntries(state.nodes.map((n) => [n.name, [n.x, n.y]]));
  }

  /** Centre of the drawn nodes, in page pixels. */
  nodeGraphCentre(state) {
    const count = state.nodes.length;
    return {
      x: state.nodes.reduce((sum, n) => sum + n.x, 0) / count,
      y: state.nodes.reduce((sum, n) => sum + n.y, 0) / count,
    };
  }

  /** Spread of the nodes' distances from their centre: near 0 on a ring (circular layout), larger otherwise. */
  nodeGraphRingSpread(state) {
    const centre = this.nodeGraphCentre(state);
    const radii = state.nodes.map((n) => Math.hypot(n.x - centre.x, n.y - centre.y));
    return { spread: Math.max(...radii) - Math.min(...radii), minRadius: Math.min(...radii) };
  }

  /** Current ring spread, or null while the chart is mid-redraw (fails any numeric matcher, so a poll retries). */
  async getNodeGraphRingSpread() {
    const state = await this.getNodeGraphState();
    return state?.nodes?.length ? this.nodeGraphRingSpread(state).spread : null;
  }

  /** Click the named node at its drawn centre; returns the node clicked. */
  async clickNodeGraphNode(name) {
    const node = this.nodeGraphNode(await this.waitForNodeGraph(), name);
    await this.page.mouse.move(node.x, node.y);
    await this.page.mouse.click(node.x, node.y);
    return node;
  }

  /** Drag the named node by (dx, dy) page pixels in small steps, the way a user would. */
  async dragNodeGraphNode(name, dx, dy) {
    const node = this.nodeGraphNode(await this.waitForNodeGraph(), name);
    await this.page.mouse.move(node.x, node.y);
    await this.page.mouse.down();
    await this.page.mouse.move(node.x + dx, node.y + dy, { steps: 10 });
    await this.page.mouse.up();
    return node;
  }

  // ========== Alert list panel ==========

  // Rows have no id hook; the state cell is the only element keyed by the alert id.
  alertListRowById(alertId) {
    return this.alertListRows.filter({ has: this.page.locator(this.alertListStateCellSelector(alertId)) });
  }

  // Only the first line of the Name cell: ack/muted chips render after the name.
  async getAlertListRowNames() {
    return this.alertListRows.evaluateAll((rows) =>
      rows.map((row) => (row.querySelector("td")?.innerText ?? "").split("\n")[0].trim())
    );
  }

  async expectAlertListRowNames(names, timeout = 20000) {
    await expect
      .poll(() => this.getAlertListRowNames(), { timeout, message: `alert list never showed ${JSON.stringify(names)}` })
      .toEqual(names);
  }

  async expectAlertListVisible() {
    await expect(this.alertListPanel).toBeVisible();
  }

  async expectAlertListAbsent() {
    await expect(this.alertListPanel).toHaveCount(0);
  }

  async expectAlertListEmpty(text) {
    await expect(this.alertListEmpty).toBeVisible();
    await expect(this.alertListEmpty).toContainText(text);
    await expect(this.alertListRows).toHaveCount(0);
  }

  async clickAlertListRow(alertId) {
    await this.alertListRowById(alertId).click();
  }

  // In the panel editor a row opens a new tab, so the unsaved panel is kept.
  async clickAlertListRowExpectingNewTab(alertId) {
    const [popup] = await Promise.all([
      this.page.context().waitForEvent("page"),
      this.alertListRowById(alertId).click(),
    ]);
    return popup;
  }

  // Matches every /_search* endpoint (_multi, _partition, _stream): panels use all of them.
  recordSearchRequests() {
    const urls = [];
    this.page.on("request", (request) => {
      if (/\/_search/.test(new URL(request.url()).pathname)) urls.push(request.url());
    });
    return urls;
  }

  waitForAlertListFetch(folderId, timeout = 15000) {
    return this.page.waitForResponse(
      (response) => response.url().includes("/alerts?") && response.url().includes(`folder=${folderId}`),
      { timeout }
    );
  }

  // A box plot is canvas-painted: read its categories, five-number boxes and outlier points off the live
  // instance. Each box's page position is its median, which always lies inside the drawn box.
  async getBoxplotState(scopeSelector = this.chartRendererSelector) {
    return this._withLiveCharts(scopeSelector, (findCharts, { scopeSel }) => {
      const found = findCharts(scopeSel)
        .map(({ chart }) => chart)
        .find((chart) => {
          try {
            return (chart.getOption()?.series ?? []).some((s) => s.type === "boxplot");
          } catch {
            return false; // A disposed instance throws.
          }
        });
      if (!found) return null;

      const option = found.getOption();
      const boxSeries = option.series.find((s) => s.type === "boxplot");
      const boxSeriesIndex = option.series.indexOf(boxSeries);
      const outlierSeries = option.series.find((s) => s.type === "scatter");
      const categories = (option.xAxis?.[0]?.data ?? []).map((c) => String(c?.value ?? c));
      const rect = found.getDom().getBoundingClientRect();
      const boxes = (boxSeries.data ?? []).map((item, i) => {
        const [low, q1, median, q3, high] = (item?.value ?? item).map(Number);
        const [px, py] = found.convertToPixel({ seriesIndex: boxSeriesIndex }, [i, median]) ?? [NaN, NaN];
        return { name: categories[i], low, q1, median, q3, high, x: rect.left + px, y: rect.top + py };
      });
      return {
        seriesName: boxSeries.name ?? null,
        categories,
        boxes,
        outliers: (outlierSeries?.data ?? []).map((d) => (d?.value ?? d).map(Number)),
        legendShown: Boolean(option.legend?.[0]?.show),
      };
    });
  }

  /** Poll until a box plot draws at least `minBoxes` boxes, and return its state. */
  async waitForBoxplot(minBoxes = 1, timeout = 20000) {
    let state = null;
    await expect
      .poll(async () => {
        state = await this.getBoxplotState();
        return state?.boxes?.length ?? 0;
      }, { timeout, message: `box plot never drew ${minBoxes} box(es)` })
      .toBeGreaterThanOrEqual(minBoxes);
    return state;
  }

  /** Click the box of the given category (the first box when omitted) and return it. */
  async clickBoxplotBox(name) {
    const state = await this.waitForBoxplot();
    const box = name ? state.boxes.find((b) => b.name === name) : state.boxes[0];
    if (!box) throw new Error(`No box named "${name}" in ${JSON.stringify(state.categories)}`);
    await this.page.mouse.move(box.x, box.y);
    await this.page.mouse.click(box.x, box.y);
    return box;
  }

  async getGaugeLayoutProblems(expected = {}, scopeSelector = this.chartRendererSelector) {
    const charts = await this.getChartOptionSnapshots(scopeSelector);
    if (charts.length !== 1) return [`expected one rendered chart, found ${charts.length}`];
    const [chart] = charts;
    const problems = [];
    const { width, height } = chart;
    if (!(width > 0 && height > 0)) problems.push(`canvas has no size: ${width}x${height}`);
    // A dial sized against a stale container overflows the canvas, which is the distortion itself.
    if (Math.abs(width - chart.hostWidth) > 1 || Math.abs(height - chart.hostHeight) > 1) {
      problems.push(`canvas ${width}x${height} does not match its container ${chart.hostWidth}x${chart.hostHeight}`);
    }
    // A display-name override adds a silent title-only gauge on top of its dial; it is not a dial.
    const dials = chart.series.filter((s) => !s.silent);
    if (expected.count !== undefined && dials.length !== expected.count) {
      problems.push(`expected ${expected.count} dials, found ${dials.length}`);
    }
    if (dials.length === 0) problems.push("no gauge series");
    const placed = [];
    dials.forEach((dial, i) => {
      const label = `dial ${i} (${dial.name || "unnamed"})`;
      if (dial.type !== "gauge") problems.push(`${label}: type is ${dial.type}`);
      const radius = parseFloat(dial.radius);
      if (!/px$/.test(String(dial.radius)) || !Number.isFinite(radius) || radius <= 0) {
        problems.push(`${label}: bad radius ${dial.radius}`);
        return;
      }
      const [cxPct, cyPct] = (dial.center ?? []).map((c) => parseFloat(c));
      if (!Number.isFinite(cxPct) || !Number.isFinite(cyPct) || cxPct < 0 || cxPct > 100 || cyPct < 0 || cyPct > 100) {
        problems.push(`${label}: bad center ${JSON.stringify(dial.center)}`);
        return;
      }
      const cx = (cxPct * width) / 100;
      const cy = (cyPct * height) / 100;
      if (cx - radius < -2 || cx + radius > width + 2 || cy - radius < -2 || cy + radius > height + 2) {
        problems.push(`${label}: radius ${radius}px at (${cx.toFixed(0)},${cy.toFixed(0)}) overflows ${width}x${height}`);
      }
      for (const other of placed) {
        if (Math.hypot(cx - other.cx, cy - other.cy) < radius + other.radius - 2) {
          problems.push(`${label}: overlaps dial ${other.i}`);
        }
      }
      placed.push({ i, cx, cy, radius });
      if (dial.min === null || dial.max === null || !(dial.min < dial.max)) {
        problems.push(`${label}: bad range ${dial.min}..${dial.max}`);
      }
      if (expected.min !== undefined && dial.min !== expected.min) problems.push(`${label}: min ${dial.min}, expected ${expected.min}`);
      if (expected.max !== undefined && dial.max !== expected.max) problems.push(`${label}: max ${dial.max}, expected ${expected.max}`);
      const value = dial.points[0];
      if (typeof value !== "number" || !Number.isFinite(value)) problems.push(`${label}: value is ${value}`);
    });
    return problems;
  }

  async expectGaugeWellFormed(expect, expected = {}, scopeSelector = this.chartRendererSelector) {
    await expect
      .poll(() => this.getGaugeLayoutProblems(expected, scopeSelector), {
        timeout: 20000,
        intervals: [500, 1000, 1000, 2000],
      })
      .toEqual([]);
  }

  async getGaugeDialNames(scopeSelector = this.chartRendererSelector) {
    const [chart] = await this.getChartOptionSnapshots(scopeSelector);
    return chart ? chart.series.filter((s) => s.type === "gauge" && !s.silent).map((s) => s.pointNames[0] ?? "") : [];
  }

  /**
   * Get a dashboard row by name for clicking
   * @param {string} dashboardName - Name of the dashboard
   * @returns {Locator} The dashboard row locator
   */
  getDashboardRow(dashboardName) {
    return this.page.locator(`[data-test="dashboard-name-cell-${dashboardName}"]`);
  }
}
