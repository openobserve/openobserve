import { expect } from '@playwright/test';

export class IncidentMapPage {
  constructor(page) {
    this.page = page;

    this.mapPage = '[data-test="incident-map-page"]';
    this.mapEmpty = '[data-test="incident-map-empty"]';
    this.graphToolbar = '[data-test="service-graph-toolbar"]';

    this.incidentRow = '[data-test="incident-list-table"] [data-test^="o2-table-row-"]';
    this.incidentListEmpty = '[data-test="incident-list-table"] [data-test="o2-table-empty"]';
    this.serviceMapTab = '[data-test="incident-service-map-tab"]';
    this.serviceMapPane = '[data-test="incident-service-map"]';
    this.noService = '[data-test="incident-service-map-no-service"]';
    this.unplaced = '[data-test^="incident-map-unplaced-"]';
    this.forbidden = '[data-test="incident-map-forbidden"]';
    this.loading = '[data-test="service-graph-loading"]';
    this.chart = '[data-test="service-graph-chart"]';
    // Each node is drawn as one SVG image symbol.
    this.chartNode = `${this.chart} svg image`;
  }

  // Registered before the action that triggers the read, so a fast answer is not missed.
  watchTopology() {
    const answered = this.page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        response.url().includes('/service_graph/topology/current'),
      { timeout: 30000 }
    );
    answered.catch(() => {});
    this.topology = answered;
  }

  // The read must answer with the expected status, and the loading state must end.
  async expectTopologyAnswered(status = 200) {
    const response = await this.topology;
    expect(response.status()).toBe(status);
    await expect(this.page.locator(this.loading)).toHaveCount(0, { timeout: 30000 });
  }

  // Same URL shape as IncidentsPage.goto.
  async goto() {
    const org = process.env.ORGNAME || 'default';
    const base = (process.env.ZO_BASE_URL || '').replace(/\/+$/, '');
    this.watchTopology();
    await this.page.goto(`${base}/web/incident-map?org_identifier=${org}`);
    await this.page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    await expect(this.page.locator(this.mapPage)).toBeVisible({ timeout: 30000 });
  }

  async expectHeader() {
    await expect(this.page.locator(this.mapPage)).toContainText('Incident Map');
  }

  // A 200 read, then a canvas with at least one node, or the empty state.
  async expectGraphOrEmptyState() {
    await this.expectTopologyAnswered();
    await expect(
      this.page.locator(`${this.mapPage} ${this.chartNode}, ${this.mapPage} ${this.mapEmpty}`).first()
    ).toBeVisible({ timeout: 30000 });
  }

  // The list settles on rows or its empty state; 0 only when the empty state is shown.
  async incidentCount() {
    await expect(this.page.locator(`${this.incidentRow}, ${this.incidentListEmpty}`).first()).toBeVisible({
      timeout: 30000,
    });
    if (await this.page.locator(this.incidentListEmpty).isVisible()) return 0;
    return this.page.locator(this.incidentRow).count();
  }

  async openFirstIncident() {
    await this.page.locator(this.incidentRow).first().click();
    await expect(this.page.locator('[data-test="incident-detail-page"]')).toBeVisible({ timeout: 30000 });
  }

  async openServiceMapTab() {
    const tab = this.page.locator(this.serviceMapTab);
    await expect(tab).toBeVisible({ timeout: 30000 });
    this.watchTopology();
    await tab.click();
  }

  // No service means no read. Otherwise a 200 read ends in a canvas with a node, the reason the
  // incident is not on it, or the empty state; a 403 ends in the no-access state.
  async expectServiceMapOutcome() {
    await expect(this.page.locator(`${this.serviceMapPane}, ${this.noService}`).first()).toBeVisible({
      timeout: 30000,
    });
    if (await this.page.locator(this.noService).isVisible()) return;
    const response = await this.topology;
    if (response.status() === 403) {
      await expect(this.page.locator(`${this.serviceMapPane} ${this.forbidden}`)).toBeVisible({
        timeout: 30000,
      });
      return;
    }
    await this.expectTopologyAnswered();
    await expect(
      this.page
        .locator(
          [
            `${this.serviceMapPane} ${this.chartNode}`,
            `${this.serviceMapPane} ${this.unplaced}`,
            `${this.serviceMapPane} ${this.mapEmpty}`,
          ].join(', ')
        )
        .first()
    ).toBeVisible({ timeout: 30000 });
  }
}
