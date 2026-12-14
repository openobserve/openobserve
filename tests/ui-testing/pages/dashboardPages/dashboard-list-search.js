// Page object for the dashboards list search box, its All folders scope and its no-match state.

import { expect } from "@playwright/test";
const {
  getOrgIdentifier,
} = require("../../playwright-tests/utils/cloud-auth.js");

const TITLE_SEARCH = /\/api\/[^/]+\/dashboards\?.*\btitle=/;

export default class DashboardListSearchPage {
  constructor(page) {
    this.page = page;
    this.searchInput = page.locator('[data-test="dashboard-search-field"]');
    this.scopeAllFolders = page.locator(
      '[data-test="dashboard-search-across-folders-toggle"]',
    );
    this.tableSettled = page.locator(
      '[data-test="o2-table"][data-test-loading="false"]',
    );
    this.emptyState = page.locator('[data-test="o2-empty-state"]');
    this.clearFiltersAction = page.locator(
      '[data-test="o2-empty-state-action-clear-filters"]',
    );
  }

  nameCell(title) {
    return this.page.locator(`[data-test="dashboard-name-cell-${title}"]`);
  }

  async open() {
    const org = getOrgIdentifier() || "default";
    await this.page.goto(`/web/dashboards?org_identifier=${org}`);
    await this.tableSettled.waitFor({ state: "visible", timeout: 30000 });
  }

  async chooseAllFolders() {
    await this.scopeAllFolders.click();
    await expect(this.scopeAllFolders).toHaveAttribute("data-state", "on", {
      timeout: 15000,
    });
  }

  /** Delays the first All-folders title search by up to 3s (less once a later search is sent), so its answer lands after the user typed more. */
  async holdFirstTitleSearch() {
    const titles = [];
    let releaseFirst;
    const firstHeld = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    await this.page.route(TITLE_SEARCH, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const title = new URL(route.request().url()).searchParams.get("title");
      titles.push(title);
      if (titles.length === 1) {
        setTimeout(releaseFirst, 3000);
        await firstHeld;
        // The app may have aborted this request by the time it is released.
        return route.fallback().catch(() => {});
      }
      releaseFirst();
      return route.fallback();
    });
    return { titles, releaseFirst };
  }

  async typeQuery(text) {
    await this.searchInput.fill(text);
  }
}
