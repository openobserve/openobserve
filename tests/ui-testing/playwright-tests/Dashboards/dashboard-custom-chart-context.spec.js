// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

// Custom chart code gets a read-only `context`, follows the theme and keeps refreshing (openobserve#15825).
const { test, expect, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const testLogger = require('../utils/test-logger.js');
const { NAMESPACES, namespaceTablePanel, deleteCreatedDashboards } = require('../utils/dashboard-auto-run-fixtures.js');
const {
  VARIABLE,
  OWN_BACKGROUND,
  OWN_BACKGROUND_CODE,
  customChartPanel,
  rowLayout,
  namespaceVariable,
} = require('../utils/custom-chart-fixtures.js');
import PageManager from '../../pages/page-manager.js';
import { ingestion } from './utils/dashIngestion.js';

const [NAMESPACE] = NAMESPACES;
const ONE_HOUR_US = 60 * 60 * 1000 * 1000;

test.describe('Custom chart context', { tag: ['@dashboards', '@customChartContext', '@all'] }, () => {
  test.describe.configure({ mode: 'parallel' });
  let pm;
  let customChart;
  let autoRun;

  test.beforeEach(async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    await navigateToBase(page);
    await ingestion(page);
    pm = new PageManager(page);
    customChart = pm.dashboardCustomChart;
    autoRun = pm.dashboardAutoRun;
  });

  test.afterEach(async () => {
    await deleteCreatedDashboards();
  });

  async function openOneChart(name) {
    await customChart.openDashboardWith({
      name,
      panels: [customChartPanel('p_chart', 'chart', { layout: rowLayout(0) })],
      variables: [namespaceVariable()],
    });
    return customChart.panelChart('p_chart');
  }

  async function applyNamespace() {
    await pm.dashboardVariablesScoped.changeVariableValue(VARIABLE, { optionText: NAMESPACE });
    await autoRun.expectRefreshVariant('pending');
  }

  test('chart code gets the variables, queried time range, timezone and theme', { tag: ['@smoke', '@P0'] }, async () => {
    await customChart.setStoredTimezone('Asia/Tokyo');
    const chart = await openOneChart('cc_context');

    await customChart.expectContext(chart, { variables: { [VARIABLE]: null }, timezone: 'Asia/Tokyo', theme: 'light' });
    await customChart.expectHasData(chart);
    await customChart.expectTimeRangeOfLastSearch(chart, 'chart');
    const { timeRange } = await customChart.readContext(chart);
    expect(timeRange.end - timeRange.start).toBe(ONE_HOUR_US);
  });

  test('a variable reaches the chart code only once it is applied', { tag: ['@P0'] }, async () => {
    const chart = await openOneChart('cc_variable');
    await customChart.expectContext(chart, { variables: { [VARIABLE]: null } });
    const runs = await autoRun.settledRunCount('chart');

    await applyNamespace();
    await autoRun.expectNoNewRun('chart', runs);
    await customChart.expectContext(chart, { variables: { [VARIABLE]: null } });

    await autoRun.clickRefresh();
    await customChart.expectContext(chart, { variables: { [VARIABLE]: NAMESPACE } });
    await customChart.expectTimeRangeOfLastSearch(chart, 'chart');
  });

  test('chart code cannot change the context', { tag: ['@P1'] }, async () => {
    const chart = await openOneChart('cc_read_only');

    await customChart.expectContextUnchangedByChartCode(chart);
  });

  test('a theme switch redraws the chart without a new query and keeps its own background', { tag: ['@P0'] }, async () => {
    await customChart.openDashboardWith({
      name: 'cc_theme',
      panels: [
        customChartPanel('p_chart', 'chart', { layout: rowLayout(0) }),
        customChartPanel('p_own_bg', 'own', { layout: rowLayout(1), code: OWN_BACKGROUND_CODE }),
      ],
      variables: [namespaceVariable()],
    });
    const chart = customChart.panelChart('p_chart');
    const ownBackgroundChart = customChart.panelChart('p_own_bg');
    await customChart.expectContext(chart, { theme: 'light' });
    await customChart.expectBackground(ownBackgroundChart, OWN_BACKGROUND);
    const runs = await autoRun.settledRunCount('chart');

    await pm.themePage.switchToDarkMode();
    await customChart.expectContext(chart, { theme: 'dark' });
    await customChart.expectBackground(chart, 'transparent');
    await customChart.expectContext(ownBackgroundChart, { theme: 'dark' });
    await customChart.expectBackground(ownBackgroundChart, OWN_BACKGROUND);

    await pm.themePage.switchToLightMode();
    await customChart.expectContext(chart, { theme: 'light' });
    await customChart.expectHasData(chart);
    await autoRun.expectNoNewRun('chart', runs);
  });

  test('custom charts keep updating after a single panel is refreshed', { tag: ['@P0'] }, async () => {
    await customChart.openDashboardWith({
      name: 'cc_panel_refresh',
      panels: [
        customChartPanel('p_first', 'first', { layout: rowLayout(0) }),
        customChartPanel('p_second', 'second', { layout: rowLayout(1) }),
        { ...namespaceTablePanel('p_table', 'table'), layout: rowLayout(2) },
      ],
      variables: [namespaceVariable()],
    });
    const first = customChart.panelChart('p_first');
    const second = customChart.panelChart('p_second');
    await customChart.expectHasData(first);
    await customChart.expectHasData(second);
    const tableRuns = await autoRun.settledRunCount('table');
    const firstRuns = await autoRun.settledRunCount('first');
    const secondRuns = await autoRun.settledRunCount('second');

    await customChart.refreshPanel('p_table');
    await autoRun.waitForRuns('table', tableRuns + 1);
    await autoRun.waitForRefreshIdle();
    await pm.themePage.switchToDarkMode();
    await customChart.expectContext(first, { theme: 'dark' });
    await customChart.expectContext(second, { theme: 'dark' });
    await autoRun.expectNoNewRun('first', firstRuns);

    await customChart.refreshPanel('p_first');
    await autoRun.waitForRuns('first', firstRuns + 1);
    await autoRun.waitForRefreshIdle();
    await customChart.expectTimeRangeOfLastSearch(first, 'first');
    await autoRun.expectNoNewRun('second', secondRuns);

    await applyNamespace();
    await autoRun.clickRefresh();
    await customChart.expectContext(first, { variables: { [VARIABLE]: NAMESPACE } });
    await customChart.expectContext(second, { variables: { [VARIABLE]: NAMESPACE } });
  });

  test('the full screen chart gets the applied variables and the theme', { tag: ['@P1'] }, async () => {
    const chart = await openOneChart('cc_fullscreen');
    await customChart.expectContext(chart, { variables: { [VARIABLE]: null } });
    await applyNamespace();
    await autoRun.clickRefresh();
    await customChart.expectContext(chart, { variables: { [VARIABLE]: NAMESPACE } });
    await pm.themePage.switchToDarkMode();

    await autoRun.openPanelFullscreen('p_chart');
    const fullscreenChart = customChart.fullscreenChart();
    await customChart.expectContext(fullscreenChart, { variables: { [VARIABLE]: NAMESPACE }, theme: 'dark' });
    await customChart.expectHasData(fullscreenChart);
  });

  test('the panel editor preview gets the context and follows the theme', { tag: ['@P1'] }, async () => {
    const chart = await openOneChart('cc_editor');
    await customChart.expectHasData(chart);

    await pm.dashboardPanelEdit.editPanel('p_chart');
    await customChart.expectEditorIdle();
    const preview = customChart.editorChart();
    await customChart.expectContext(preview, { variables: { [VARIABLE]: null }, theme: 'light' });
    await customChart.expectHasData(preview);

    await pm.themePage.switchToDarkMode();
    await customChart.expectContext(preview, { theme: 'dark' });
    await customChart.expectBackground(preview, 'transparent');
  });

  test('the new custom chart template documents the context', { tag: ['@P2'] }, async () => {
    const dashboardId = await pm.dashboardLivePreview.createEmptyDashboard('cc_template');
    await pm.dashboardLivePreview.openNewPanel(dashboardId);

    await customChart.selectCustomChartType();
    await customChart.expectTemplateDocumentsContext();
  });
});
