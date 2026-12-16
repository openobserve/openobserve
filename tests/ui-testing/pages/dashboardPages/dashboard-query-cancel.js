// Page object for leaving a dashboard while a panel query is still running.

import { expect } from "@playwright/test";

const PANEL_SEARCH = /\/api\/[^/]+\/_search(_stream|_multi_stream)?(\?|$)/;
const CANCEL_PATH = "/query_manager/cancel";

export default class DashboardQueryCancelPage {
  constructor(page) {
    this.page = page;
    this.panelContainers = page.locator(
      '[data-test="dashboard-panel-container"]',
    );
    this.logsNavTile = page
      .locator('[data-test="navbar-main-nav"]')
      .first()
      .locator('[data-test="menu-link-/logs-item"]');
    this.logsRunQueryBtn = page.locator(
      '[data-test="logs-search-bar-refresh-btn"]',
    );
    this.loginUserField = page.locator('[data-test="login-user-id-field"]');
  }

  /** Parks every panel search until the page aborts it, and records the aborts and any query-manager cancel. */
  async holdPanelSearches() {
    const held = { arrived: 0, aborted: 0, cancels: [] };
    await this.page.route(PANEL_SEARCH, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      held.arrived += 1;
      // Never answered: the panel stays loading until it is torn down.
      await new Promise(() => {});
    });
    this.page.on("requestfailed", (req) => {
      if (PANEL_SEARCH.test(req.url())) held.aborted += 1;
    });
    this.page.on("request", (req) => {
      if (new URL(req.url()).pathname.endsWith(CANCEL_PATH))
        held.cancels.push({ method: req.method(), status: null, req });
    });
    this.page.on("response", (res) => {
      const entry = held.cancels.find((c) => c.req === res.request());
      if (entry) entry.status = res.status();
    });
    return held;
  }

  async openDashboard(url) {
    await this.page.goto(url);
    await this.panelContainers
      .first()
      .waitFor({ state: "visible", timeout: 30000 });
  }

  /** In-app navigation, so the dashboard's panels unmount the way a user's click unmounts them. */
  async leaveToLogs() {
    await this.logsNavTile.click();
    await this.page.waitForURL(/\/web\/logs/, { timeout: 30000 });
  }

  async expectStillSignedInOnLogs() {
    await this.logsRunQueryBtn
      .first()
      .or(this.loginUserField)
      .waitFor({ state: "visible", timeout: 30000 });
    await expect(this.loginUserField, "the user was signed out").toHaveCount(0);
    await expect(this.logsRunQueryBtn.first()).toBeVisible();
    expect(new URL(this.page.url()).pathname).toContain("/web/logs");
  }
}
