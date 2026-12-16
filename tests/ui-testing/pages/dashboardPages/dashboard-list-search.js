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

  /** Holds the first All-folders title search until a later one has been answered, so a stale reply can only land last. */
  async holdFirstTitleSearch() {
    const titles = [];
    let releaseFirst;
    const firstHeld = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    let firstSettled;
    const firstDone = new Promise((resolve) => {
      firstSettled = resolve;
    });
    let firstRequest;
    const onDone = (request) => {
      if (request === firstRequest) firstSettled();
    };
    this.page.on("requestfinished", onDone);
    this.page.on("requestfailed", onDone);
    await this.page.route(TITLE_SEARCH, async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const title = new URL(route.request().url()).searchParams.get("title");
      titles.push(title);
      if (titles.length === 1) {
        firstRequest = route.request();
        await firstHeld;
        // The app may have aborted this request by the time it is released.
        return route.fallback().catch(() => {});
      }
      const response = await route.fetch();
      await route.fulfill({ response });
      releaseFirst();
    });
    return { titles, firstDone };
  }

  /** Lets the app render whatever a just-finished response carried. */
  async nextFrames() {
    await this.page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
  }

  async typeQuery(text) {
    await this.searchInput.fill(text);
  }
}
