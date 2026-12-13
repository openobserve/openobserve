import { expect } from '@playwright/test';

export class IncidentMapPage {
  constructor(page) {
    this.page = page;

    this.mapPage = '[data-test="incident-map-page"]';
    this.mapEmpty = '[data-test="incident-map-empty"]';
    this.graphToolbar = '[data-test="service-graph-toolbar"]';

    this.incidentRow = '[data-test="incident-list-table"] [data-test^="o2-table-row-"]';
    this.serviceMapTab = '[data-test="incident-service-map-tab"]';
    this.serviceMapPane = '[data-test="incident-service-map"]';
    this.noService = '[data-test="incident-service-map-no-service"]';
    this.unplaced = '[data-test^="incident-map-unplaced-"]';
    this.forbidden = '[data-test="incident-map-forbidden"]';
  }

  // Same URL shape as IncidentsPage.goto.
  async goto() {
    const org = process.env.ORGNAME || 'default';
    const base = (process.env.ZO_BASE_URL || '').replace(/\/+$/, '');
    await this.page.goto(`${base}/web/incident-map?org_identifier=${org}`);
    await this.page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    await expect(this.page.locator(this.mapPage)).toBeVisible({ timeout: 30000 });
  }

  async expectHeader() {
    await expect(this.page.locator(this.mapPage)).toContainText('Incident Map');
  }

  // The graph, or its empty state, once the first read settles.
  async expectGraphOrEmptyState() {
    await expect(
      this.page.locator(`${this.mapPage} ${this.graphToolbar}, ${this.mapPage} ${this.mapEmpty}`).first()
    ).toBeVisible({ timeout: 30000 });
  }

  async openFirstIncident() {
    await this.page.locator(this.incidentRow).first().click();
    await expect(this.page.locator('[data-test="incident-detail-page"]')).toBeVisible({ timeout: 30000 });
  }

  async openServiceMapTab() {
    const tab = this.page.locator(this.serviceMapTab);
    await expect(tab).toBeVisible({ timeout: 30000 });
    await tab.click();
  }

  // The graph, the reason the incident is not on it, or the no-access state.
  async expectServiceMapOutcome() {
    const pane = this.page.locator(
      [
        `${this.serviceMapPane} ${this.graphToolbar}`,
        this.noService,
        `${this.serviceMapPane} ${this.unplaced}`,
        `${this.serviceMapPane} ${this.forbidden}`,
      ].join(', ')
    );
    await expect(pane.first()).toBeVisible({ timeout: 30000 });
  }
}
