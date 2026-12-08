// A dashboard pinned to Home applies a changed multi-select variable on Refresh, with quoted IN values (#16699, fixed by #16779).
// The legacy single-pin check (#15484) lives here too, because both tests rewrite the org-wide Home pin keys.

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const testLogger = require('../../utils/test-logger.js');
const PageManager = require('../../../pages/page-manager.js');
const {
  ORG,
  NAMESPACE_FIELD,
  STREAM,
  namespaceTablePanel,
  createDashboard,
  deleteDashboard,
  inListValues,
  LEGACY_HOME_PIN_KEY,
  readHomePin,
  setHomePin,
  clearHomePin,
  restoreHomePin,
} = require('../../utils/dashboard-auto-run-fixtures.js');

// The config runs a file's tests in parallel; overlapping, each test would see the other's pins.
test.describe.configure({ mode: 'default' });

test.describe('Home pinned dashboard variables (#16699)', {
  tag: ['@bug-16699', '@P1', '@regression', '@landingRegression', '@homePinnedDashboard'],
}, () => {
  test('a multi-select variable change applies on Refresh with quoted IN values', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    test.setTimeout(180000);
    const pm = new PageManager(page);
    const autoRun = pm.dashboardAutoRun;
    const title = `home_pin_vars_${Date.now()}_${Math.floor(Math.random() * 1e4)}`;

    await navigateToBase(page);
    await pm.ingestionPage.ingestion();
    // Auto Run would apply the change without Refresh, so it is pinned off to test the Refresh path.
    await autoRun.pinAutoQuery(false);

    const previousPin = await readHomePin();
    let dashboardId;
    try {
      dashboardId = await createDashboard(title, {
        panels: [namespaceTablePanel('p_home', 'home', `${NAMESPACE_FIELD} IN ($ns)`)],
        variables: [{
          type: 'query_values',
          name: 'ns',
          label: 'ns',
          query_data: { stream_type: 'logs', stream: STREAM, field: NAMESPACE_FIELD, max_record_size: null, filter: [] },
          // A scalar saved on a multi-select is what Home used to put into SQL unquoted.
          value: 'ziox',
          options: [],
          multiSelect: true,
          hideOnDashboard: false,
          selectAllValueForMultiSelect: 'first',
          customMultiSelectValue: [],
          escapeSingleQuotes: true,
        }],
      });
      await setHomePin([{ dashboardId, folderId: 'default', label: title }]);

      autoRun.trackRuns();
      await pm.homePage.loadHome(ORG());
      await pm.homePage.openHomeTab(`dash:default:${dashboardId}`);

      await autoRun.expectPanelRows('p_home', { shows: ['ziox'], hides: ['velero'] });
      const base = await autoRun.settledRunCount('home');
      expect(inListValues(autoRun.runsOf('home')[base - 1]), 'saved scalar is quoted as a one-item list').toEqual(["'ziox'"]);

      await autoRun.openVariableDropdown('ns');
      await autoRun.toggleVariableOptions('ns', ['velero']);
      await autoRun.closeVariableDropdownWithEscape('ns');
      await pm.homePage.clickPinnedDashboardRefresh();

      await autoRun.waitForRuns('home', base + 1);
      expect(inListValues(autoRun.runsOf('home')[base]), 'Refresh runs the panel with both selected values').toEqual(["'velero'", "'ziox'"]);
      await autoRun.expectPanelRows('p_home', { shows: ['ziox', 'velero'] });
    } finally {
      await deleteDashboard(dashboardId);
      await restoreHomePin(previousPin);
    }
  });
});

test.describe('Home pin saved before the pin list (#15484)', {
  tag: ['@bug-15484', '@P2', '@regression', '@homePinnedDashboard'],
}, () => {
  test('a legacy single pin shows as the only pinned Home tab while no list is saved', async ({ page }, testInfo) => {
    testLogger.testStart(testInfo.title, testInfo.file);
    test.setTimeout(120000);
    const pm = new PageManager(page);
    const title = `home_legacy_pin_${Date.now()}_${Math.floor(Math.random() * 1e4)}`;

    await navigateToBase(page);
    const previousList = await readHomePin();
    const previousLegacy = await readHomePin(LEGACY_HOME_PIN_KEY);
    let dashboardId;
    try {
      dashboardId = await createDashboard(title, { panels: [namespaceTablePanel('p_legacy', 'legacy')] });
      // A saved list, even an empty one, wins over the legacy key.
      await clearHomePin();
      await setHomePin({ dashboardId, folderId: 'default', label: title }, LEGACY_HOME_PIN_KEY);

      await pm.homePage.loadHome(ORG());

      await expect(page.locator('[data-test^="home-tab-dash:"]')).toHaveCount(1, { timeout: 15000 });
      await pm.homePage.openHomeTab(`dash:default:${dashboardId}`);
      await expect(pm.homePage.homeTab(`dash:default:${dashboardId}`)).toContainText(title);
    } finally {
      await deleteDashboard(dashboardId);
      await restoreHomePin(previousLegacy, LEGACY_HOME_PIN_KEY);
      await restoreHomePin(previousList);
    }
  });
});
