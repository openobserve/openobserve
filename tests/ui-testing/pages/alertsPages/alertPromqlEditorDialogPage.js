import { expect } from '@playwright/test';

const WHEEL_SPACING_MS = 150;

export class AlertPromqlEditorDialogPage {
  constructor(page) {
    this.page = page;
    this.panelContainer = '[data-test="dashboard-panel-container"]';
    this.panelMenuTrigger = '[data-test^="dashboard-edit-panel-"][data-test$="-dropdown"]';
    this.createAlertFromPanel = '[data-test="dashboard-create-alert-from-panel"]';
    this.promqlModeBtn = '[data-test="query-mode-promql"]';
    this.viewEditorBtn = '[data-test="step2-view-editor-btn"]';
    this.runQueryBtn = '[data-test="alert-run-query-btn"]';
    this.dialogCard = '[data-test="query-editor-dialog-card"]';
    this.dialogRoot = '[data-test="query-editor-dialog"]';
    // The dialog holds two editors; the output pane's one sits inside sql-output-editor.
    this.promqlEditor = `${this.dialogCard} [data-test="query-editor"]:not([data-test="sql-output-editor"] [data-test="query-editor"])`;
    this.editorLine = '.view-line';
  }

  editor() {
    return this.page.locator(this.promqlEditor);
  }

  firstEditorLine() {
    return this.editor().locator(this.editorLine).first();
  }

  async openFromDashboardPanel(baseUrl, org, dashboardId) {
    await this.page.goto(`${baseUrl}/web/dashboards/view?org_identifier=${org}&dashboard=${dashboardId}&folder=default&tab=default`);
    const panel = this.page.locator(this.panelContainer).first();
    await expect(panel).toBeVisible({ timeout: 30000 });
    await panel.hover();
    await panel.locator(this.panelMenuTrigger).click();
    const createAlert = this.page.locator(this.createAlertFromPanel);
    await expect(createAlert).toBeEnabled({ timeout: 15000 });
    await createAlert.click();
    await this.page.waitForURL(/alerts\/add.*prefill=panel/, { timeout: 30000 });
    await expect(this.page.locator(this.promqlModeBtn)).toHaveAttribute('aria-pressed', 'true', { timeout: 30000 });
    await this.page.locator(this.viewEditorBtn).click();
    await expect(this.editor()).toBeVisible({ timeout: 30000 });
  }

  async expectEditorText(text) {
    await expect(this.firstEditorLine()).toHaveText(text);
  }

  /** Clicks Run query and returns the PromQL range-query response it triggers. */
  async runQueryAndCaptureRangeResponse() {
    const responsePromise = this.page.waitForResponse((res) => res.url().includes('/prometheus/api/v1/query_range'), { timeout: 30000 });
    await this.page.locator(this.runQueryBtn).click();
    return responsePromise;
  }

  async expectEventsFound(timeout = 30000) {
    await expect(this.page.locator(this.dialogCard)).toContainText(/[1-9]\d* events found/, { timeout });
  }

  /** Pre-fix the parser's "unexpected character" error showed in the dialog's status bar instead of results. */
  async expectNoParseError() {
    await expect(this.page.locator(this.dialogCard)).not.toContainText(/unexpected character/i);
  }

  /** Editor height plus its ancestors' summed scrollTop and scrollable range inside the dialog, each scrolled ancestor named in `scrollers`. */
  async measureEditor() {
    return this.editor().evaluate((el, rootSel) => {
      let scrolled = 0;
      let range = 0;
      const scrollers = [];
      let p = el.parentElement;
      for (; p && !p.matches(rootSel); p = p.parentElement) {
        scrolled += p.scrollTop;
        if (/auto|scroll/.test(getComputedStyle(p).overflowY)) range += p.scrollHeight - p.clientHeight;
        if (p.scrollTop > 0) {
          const name = p.getAttribute('data-test') || String(p.className).slice(0, 60) || p.tagName;
          scrollers.push(`${name}: ${p.scrollTop}/${p.scrollHeight - p.clientHeight}`);
        }
      }
      return { height: Math.round(el.getBoundingClientRect().height), scrolled, range, scrollers, rootFound: Boolean(p) };
    }, this.dialogRoot);
  }

  /** Returns a live list of "ResizeObserver loop" console messages and page errors from now on. */
  collectResizeObserverErrors() {
    const errors = [];
    this.page.on('console', (msg) => { if (/ResizeObserver loop/i.test(msg.text())) errors.push(msg.text()); });
    this.page.on('pageerror', (err) => { if (/ResizeObserver loop/i.test(err.message)) errors.push(err.message); });
    return errors;
  }

  async wheelOverEditor(times, deltaY) {
    const box = await this.editor().boundingBox();
    await this.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < times; i++) {
      await this.page.mouse.wheel(0, deltaY);
      // Spaced wheels give a ResizeObserver feedback loop time to grow the editor between events.
      await this.page.waitForTimeout(WHEEL_SPACING_MS);
    }
  }

  /** Polls until the editor has held the pre-wheel `baseline` height, with the dialog scroll unchanged and inside the baseline range, for `samples` consecutive reads. */
  async expectEditorSteadyAt(baseline, { samples = 8, timeout = 20000 } = {}) {
    let streak = 0;
    let last = null;
    try {
      await expect.poll(async () => {
        const prev = last;
        last = await this.measureEditor();
        // The editor hands an unconsumed wheel to the dialog by design (releaseWheelToPage), so only scroll beyond the pre-wheel range means growth.
        const settled = prev !== null && prev.scrolled === last.scrolled && last.scrolled <= baseline.range;
        streak = last.height === baseline.height && settled ? streak + 1 : 0;
        return streak;
      }, {
        timeout,
        intervals: [500],
        message: `editor must hold ${baseline.height}px and the dialog scroll must settle within its pre-wheel range of ${baseline.range}px after the wheel stops`,
      }).toBeGreaterThanOrEqual(samples);
    } catch (error) {
      // The streak alone cannot tell growth from a scrolled ancestor; the reporter prints the stack's message, so a new error carries the reading.
      throw new Error(`${error.message}\nlast reading: ${JSON.stringify(last)}`);
    }
  }

  async expectFirstLineInsideEditor() {
    await expect(this.firstEditorLine()).toBeInViewport();
    const lineBox = await this.firstEditorLine().boundingBox();
    const editorBox = await this.editor().boundingBox();
    expect(lineBox.y).toBeGreaterThanOrEqual(editorBox.y);
    expect(lineBox.y + lineBox.height).toBeLessThanOrEqual(editorBox.y + editorBox.height);
  }
}

export default AlertPromqlEditorDialogPage;
