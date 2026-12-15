import { expect } from '@playwright/test';
const { randomUUID } = require('crypto');
const { api, urls } = require('../../playwright-tests/utils/alerts-api-helpers.js');
const { readOrgConfig, resolveIncident } = require('../../playwright-tests/utils/regression-alert-fixtures.js');

const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z');

export class IncidentMapPage {
  constructor(page) {
    this.page = page;

    this.mapPage = '[data-test="incident-map-page"]';
    this.detailPage = '[data-test="incident-detail-page"]';

    this.notInGraphGroup = '[data-test="incident-map-not-on-graph-not_in_graph"]';
    this.serviceMapTab = '[data-test="incident-service-map-tab"]';
    this.serviceMapPane = '[data-test="incident-service-map"]';
    this.unplacedNotInGraph = '[data-test="incident-map-unplaced-not_in_graph"]';
    this.forbidden = '[data-test="incident-map-forbidden"]';
    this.loading = '[data-test="service-graph-loading"]';
    this.chart = '[data-test="service-graph-chart"]';
    // Each node is drawn as one SVG image symbol.
    this.chartNode = `${this.chart} svg image`;

    this.seeded = null;
  }

  // One firing Alertmanager alert whose service has no traces, so its incident has a service
  // but no node on the service graph.
  async seedIncident() {
    const config = await readOrgConfig(this.page);
    expect(config.incidents_enabled, 'incidents must be enabled on this server').toBe(true);

    const seed = `e2e_incident_map_${Date.now()}_${randomUUID().slice(0, 6)}`;
    const alertName = `${seed}_alert`;
    const service = `${seed}_svc`;
    const integration = await api(this.page, 'post', `${urls().v2}/incidents/integrations`, {
      name: seed,
      source_type: 'alertmanager',
      destinations: [],
    });
    expect(integration.status(), await integration.text()).toBe(200);
    const { id: integrationId, url } = await integration.json();
    this.seeded = { integrationId, incidentId: null, service };

    const base = urls().v2.replace(/\/api\/v2\/.*$/, '');
    const posted = await api(this.page, 'post', `${base}${url}`, {
      version: '4',
      status: 'firing',
      receiver: 'o2',
      groupLabels: {},
      commonLabels: {},
      commonAnnotations: {},
      externalURL: 'http://am.test.invalid',
      alerts: [
        {
          status: 'firing',
          labels: { alertname: alertName, service, severity: 'critical' },
          annotations: {},
          startsAt: iso(2 * 60 * 1000),
          endsAt: '0001-01-01T00:00:00Z',
          generatorURL: 'http://am.test.invalid/graph',
          fingerprint: randomUUID().replace(/-/g, '').slice(0, 16),
        },
      ],
    });
    expect(posted.status(), await posted.text()).toBe(202);

    const list = await api(this.page, 'get', `${urls().v2}/alerts/incidents?limit=100`);
    expect(list.status(), await list.text()).toBe(200);
    const incident = ((await list.json()).incidents || []).find(
      (i) => (i.group_values || {}).service === service || (i.title || '').startsWith(alertName)
    );
    expect(incident, `the alert ${alertName} must open an incident`).toBeTruthy();
    this.seeded.incidentId = incident.id;
    // The map places an incident by `group_values.service` (mapIncidentOf / service_of).
    const incidentService = (incident.group_values || {}).service;
    expect(incidentService, 'the incident must take its service from the alert').toBe(service);
    return { ...this.seeded };
  }

  // Runs both steps even when one fails, then fails loudly so a leaked fixture is reported.
  async cleanupSeededIncident() {
    const seeded = this.seeded;
    this.seeded = null;
    if (!seeded) return;
    const failures = [];
    if (seeded.incidentId) {
      const resolved = await resolveIncident(this.page, seeded.incidentId);
      if (!resolved.ok()) failures.push(`resolving incident ${seeded.incidentId}: HTTP ${resolved.status()}`);
    }
    const deleted = await api(this.page, 'delete', `${urls().v2}/incidents/integrations/${seeded.integrationId}`);
    if (!deleted.ok()) failures.push(`deleting integration ${seeded.integrationId}: HTTP ${deleted.status()}`);
    if (failures.length) throw new Error(`Incident map cleanup failed: ${failures.join('; ')}`);
  }

  // Registered before the action that triggers the read, so a fast answer is not missed.
  watchTopology() {
    const answered = this.page.waitForResponse(
      (response) =>
        response.request().method() === 'GET' &&
        response.url().includes('/service_graph/topology/current'),
      { timeout: 30000 }
    );
    // Awaited later in expectTopologyAnswered; this only stops an unawaited rejection.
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
    await expect(this.page.locator(this.mapPage)).toBeVisible({ timeout: 30000 });
  }

  async expectHeader() {
    await expect(this.page.locator(this.mapPage)).toContainText('Incident Map');
  }

  async expectListedNotInGraph(incidentId, service) {
    const item = this.page.locator(
      `${this.mapPage} ${this.notInGraphGroup} [data-test="incident-map-not-on-graph-item-${incidentId}"]`
    );
    await expect(item).toBeVisible({ timeout: 30000 });
    await expect(item).toContainText(service);
  }

  async expectDetailPage() {
    await expect(this.page.locator(this.detailPage)).toBeVisible({ timeout: 30000 });
  }

  async openServiceMapTab() {
    const tab = this.page.locator(this.serviceMapTab);
    await expect(tab).toBeVisible({ timeout: 30000 });
    this.watchTopology();
    await tab.click();
  }

  async expectServiceNotInGraph(service) {
    const pane = this.page.locator(this.serviceMapPane);
    await expect(pane).toBeVisible({ timeout: 30000 });
    const reason = pane.locator(this.unplacedNotInGraph);
    await expect(reason).toBeVisible({ timeout: 30000 });
    await expect(reason).toContainText(service);
    await expect(pane.locator(this.chartNode)).toHaveCount(0);
    await expect(pane.locator(this.forbidden)).toHaveCount(0);
  }
}
