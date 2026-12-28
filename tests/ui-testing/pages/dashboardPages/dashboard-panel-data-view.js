// Backs dashboard-panel-data-view.spec.js: the per-viewer Chart | Data switch (openobserve#16059).
import { SELECTORS } from "./dashboard-selectors.js";

const SEL = {
  MENU_TOGGLE_ITEM: '[data-test="dashboard-panel-data-view-toggle"]',
  MENU_EDIT_PANEL_ITEM: '[data-test="dashboard-edit-panel"]',
  VIEW_PANEL: '[data-test="view-panel-screen"]',
  VIEW_PANEL_CLOSE_BTN: '[data-test="dashboard-viewpanel-close-btn"]',
  FULLSCREEN_BTN: '[data-test="dashboard-panel-fullscreen-btn"]',
  CHART_RENDERER: '[data-test="chart-renderer"]',
  PANEL_LEGENDS_BTN: '[data-test="dashboard-show-legends-btn"]',
  PANEL_ANNOTATION_BTN: '[data-test="panel-schema-renderer-annotation-button"]',
  EDITOR_LEGENDS_BTN: '[data-test="panel-editor-show-legends-btn"]',
  TABLE_ROW: "tbody tr:has(td[data-test^='o2-table-cell-'])",
  panelKebab: (title) => `[data-test="dashboard-edit-panel-${title}-dropdown"]`,
  dataView: (prefix) => `[data-test="${prefix}-data-view"]`,
  tableHeader: (columnId) => `thead th[data-test="o2-table-th-${columnId}"]`,
  viewToggle: (prefix) => `[data-test="${prefix}-preview-view-toggle"]`,
  viewToggleChart: (prefix) => `[data-test="${prefix}-preview-view-chart"]`,
  viewToggleData: (prefix) => `[data-test="${prefix}-preview-view-data"]`,
};

export default class DashboardPanelDataView {
  constructor(page) {
    this.page = page;
    this.menuToggleItem = page.locator(SEL.MENU_TOGGLE_ITEM);
    this.menuEditPanelItem = page.locator(SEL.MENU_EDIT_PANEL_ITEM);
    this.viewPanel = page.locator(SEL.VIEW_PANEL);
    this.viewPanelCloseBtn = page.locator(SEL.VIEW_PANEL_CLOSE_BTN);
    this.editorLegendsBtn = page.locator(SEL.EDITOR_LEGENDS_BTN);
  }

  panelContainer(title) {
    return this.page.locator(`${SELECTORS.PANEL_CONTAINER}[data-test-panel-title="${title}"]`);
  }

  panelKebab(title) {
    return this.page.locator(SEL.panelKebab(title));
  }

  panelChart(title) {
    return this.panelContainer(title).locator(SEL.CHART_RENDERER);
  }

  panelLegendsBtn(title) {
    return this.panelContainer(title).locator(SEL.PANEL_LEGENDS_BTN);
  }

  panelAnnotationBtn(title) {
    return this.panelContainer(title).locator(SEL.PANEL_ANNOTATION_BTN);
  }

  /** prefix is "dashboard-panel", "dashboard-viewpanel" or "panel-editor". */
  dataView(prefix, scope = this.page) {
    return scope.locator(SEL.dataView(prefix));
  }

  dataViewHeader(prefix, columnId, scope = this.page) {
    return this.dataView(prefix, scope).locator(SEL.tableHeader(columnId));
  }

  dataViewRows(prefix, scope = this.page) {
    return this.dataView(prefix, scope).locator(SEL.TABLE_ROW);
  }

  viewToggle(prefix) {
    return this.page.locator(SEL.viewToggle(prefix));
  }

  viewToggleChart(prefix) {
    return this.page.locator(SEL.viewToggleChart(prefix));
  }

  viewToggleData(prefix) {
    return this.page.locator(SEL.viewToggleData(prefix));
  }

  async refreshPanel(title) {
    const container = this.panelContainer(title);
    await container.hover();
    await container.locator(SELECTORS.PANEL_REFRESH_BTN).click();
  }

  async switchToDataView(prefix) {
    await this.viewToggleData(prefix).click();
  }

  async switchToChartView(prefix) {
    await this.viewToggleChart(prefix).click();
  }

  async reloadPage() {
    await this.page.reload();
  }

  async openPanelMenu(title) {
    const kebab = this.panelKebab(title);
    await kebab.waitFor({ state: "visible", timeout: 15000 });
    await kebab.click();
    // Reka UI dropdowns can drop a click that lands mid-animation, so reopen once.
    try {
      await this.menuEditPanelItem.waitFor({ state: "visible", timeout: 3000 });
    } catch {
      await this.closePanelMenu();
      await kebab.click();
      await this.menuEditPanelItem.waitFor({ state: "visible", timeout: 10000 });
    }
  }

  async closePanelMenu() {
    await this.page.keyboard.press("Escape");
  }

  /** Opens the panel menu and returns the Show raw data / Show chart item. */
  async getMenuToggleItem(title) {
    await this.openPanelMenu(title);
    return this.menuToggleItem;
  }

  async clickMenuToggle(title) {
    const item = await this.getMenuToggleItem(title);
    await item.waitFor({ state: "visible", timeout: 10000 });
    await item.click();
    await item.waitFor({ state: "hidden", timeout: 10000 });
  }

  async hoverPanel(title) {
    await this.panelContainer(title).hover();
  }

  async openViewPanel(title) {
    const container = this.panelContainer(title);
    await container.hover();
    await container.locator(SEL.FULLSCREEN_BTN).click();
    await this.viewPanel.waitFor({ state: "visible", timeout: 15000 });
  }

  async closeViewPanel() {
    await this.viewPanelCloseBtn.click();
    await this.viewPanel.waitFor({ state: "hidden", timeout: 15000 });
  }

  /** Counts search requests fired while `action` runs and for `settleMs` after it. */
  async countSearchRequestsDuring(action, settleMs = 2000) {
    let count = 0;
    const onRequest = (req) => {
      const path = new URL(req.url()).pathname;
      if (path.endsWith("/_search_stream") || path.endsWith("/_search")) count += 1;
    };
    this.page.on("request", onRequest);
    try {
      await action();
      // Proving that no request fires needs a quiet window; there is no event to wait on.
      await this.page.waitForTimeout(settleMs);
    } finally {
      this.page.off("request", onRequest);
    }
    return count;
  }
}
