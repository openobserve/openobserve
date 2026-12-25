// Full-page WCAG 2.0/2.1 A and AA scan of the main pages, in both themes.

const { test } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');
const { createDashboard, deleteDashboard, pinnedCountDashboard } = require('../utils/dashboard-seed-api.js');
const { ingestK8sClusterMetrics } = require('../utils/k8s-events-seed.js');
const { NAV_ROUTES } = require('../../pages/generalPages/navRailPage.js');
const { AccessibilityPage } = require('../../pages/generalPages/accessibilityPage.js');

const TAGS = ['@a11y', '@accessibilityPages', '@all', '@P1'];
const THEMES = ['light', 'dark'];

// Global setup seeds the e2e_automate logs, the metrics and the default trace stream these pages read.
const PAGES = [
  { name: 'home', ...NAV_ROUTES.home },
  {
    name: 'logs with results',
    path: '/logs?stream_type=logs&stream=e2e_automate&period=6h&refresh=0&sql_mode=false',
    indicator: 'o2-table-row-0',
  },
  { name: 'metrics', ...NAV_ROUTES.metrics, content: '[data-test^="metrics-explorer-card-details-"]' },
  { name: 'traces', path: '/traces?stream=default&period=6h', indicator: 'o2-table-row-0' },
  { name: 'service graph', path: '/service-graph', indicator: 'service-graph-toolbar', ent: true },
  { name: 'dashboards', ...NAV_ROUTES.dashboards },
  { name: 'alerts', ...NAV_ROUTES.alertList },
  { name: 'add alert', ...NAV_ROUTES.addAlert },
  { name: 'incidents', ...NAV_ROUTES.incidentList },
  { name: 'SLOs', ...NAV_ROUTES.sloList },
  { name: 'streams', ...NAV_ROUTES.logstreams },
  { name: 'pipelines', ...NAV_ROUTES.pipelines },
  { name: 'RUM', ...NAV_ROUTES.rum },
  { name: 'data sources', ...NAV_ROUTES.ingestion },
  { name: 'IAM users', path: '/iam/users', indicator: 'iam-users-tab' },
  { name: 'settings', path: '/settings/general', indicator: 'settings-general-page-title' },
  { name: 'Kubernetes', ...NAV_ROUTES.infraKubernetes, indicator: 'k8s2-tree-cluster' },
  { name: 'hosts', ...NAV_ROUTES.infraHosts },
  { name: 'profiles', ...NAV_ROUTES.profiles },
  { name: 'security', path: '/security/overview', indicator: 'security-overview-title', ent: true },
];

test.describe('Page accessibility', () => {
  let a11y;

  test.beforeAll(async ({ request }) => {
    await ingestK8sClusterMetrics(request, getOrgIdentifier() || 'default', ['e2e-a11y']);
  });

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    a11y = new AccessibilityPage(page);
  });

  for (const theme of THEMES) {
    for (const { name, path, indicator, content, ent } of PAGES) {
      test(`${name} has no violations in the ${theme} theme`, { tag: TAGS }, async () => {
        test.skip(Boolean(ent) && !(await a11y.isEnterprise()), `this build has no ${name} page`);
        await a11y.open(theme, path, indicator, content);
        await a11y.expectNoViolations(`${name} (${theme})`);
      });
    }

    test(`a dashboard has no violations in the ${theme} theme`, { tag: TAGS }, async ({ page }) => {
      const id = await createDashboard(page, pinnedCountDashboard(`e2e_a11y_${theme}_${Date.now().toString(36)}`));
      try {
        await a11y.open(theme, `/dashboards/view?dashboard=${id}&folder=default&tab=default&period=6h&refresh=Off`, 'dashboard-panel-table');
        await a11y.expectNoViolations(`a dashboard (${theme})`);
      } finally {
        await deleteDashboard(page, id);
      }
    });
  }
});
