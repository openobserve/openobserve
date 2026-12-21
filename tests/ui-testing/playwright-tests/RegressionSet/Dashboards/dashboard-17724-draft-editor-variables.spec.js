// Panel editor variables load after the "Unsaved panel draft" dialog on a URL with no var- values (#17724, fixed by #18052).

const { test, expect, navigateToBase } = require('../../utils/enhanced-baseFixtures.js');
const PageManager = require('../../../pages/page-manager.js');
const testLogger = require('../../utils/test-logger.js');
const {
  ORG,
  STREAM,
  NAMESPACE_FIELD,
  namespaceTablePanel,
  createDashboard,
  deleteCreatedDashboards,
} = require('../../utils/dashboard-auto-run-fixtures.js');

const PANEL_ID = 'p_draft_vars';

function namespaceVariable() {
  return {
    type: 'query_values',
    name: 'ns',
    label: 'ns',
    query_data: { stream_type: 'logs', stream: STREAM, field: NAMESPACE_FIELD, max_record_size: null, filter: [] },
    value: '',
    options: [],
    multiSelect: false,
    hideOnDashboard: false,
    selectAllValueForMultiSelect: 'first',
    customMultiSelectValue: [],
    escapeSingleQuotes: true,
  };
}

test.describe('Panel editor variables after the draft dialog (#17724)', {
  tag: ['@bug-17724', '@P2', '@regression', '@dashboardRegression'],
}, () => {
  test.afterAll(async () => {
    await deleteCreatedDashboards();
  });

  for (const choice of ['continue', 'fresh']) {
    test(`a query-values variable loads its value after "${choice === 'continue' ? 'Continue draft' : 'Start fresh'}"`, async ({ page }, testInfo) => {
      testLogger.testStart(testInfo.title, testInfo.file);
      test.setTimeout(180000);
      const pm = new PageManager(page);
      const drafts = pm.dashboardPanelDraftVariables;

      await navigateToBase(page);
      await pm.ingestionPage.ingestion();
      const dashboardId = await createDashboard(`draft_vars_${choice}_${Date.now()}_${Math.floor(Math.random() * 1e4)}`, {
        panels: [namespaceTablePanel(PANEL_ID, 'draft', `${NAMESPACE_FIELD} = '$ns'`)],
        variables: [namespaceVariable()],
      });

      await pm.dashboardPanelLink.openLink(ORG(), dashboardId, { tab: 'default' });
      await pm.dashboardPanelLink.expectPanelVisible(PANEL_ID);
      await pm.dashboardPanelLink.openEditorFromPanelMenu(PANEL_ID);
      await drafts.editPanelNameAndWaitForDraft('_edited');

      await drafts.reopenEditorWithoutVariables();
      expect(drafts.urlVariable('ns'), 'the reopened editor URL carries no var-ns').toBeNull();
      await drafts.answerRestoreDialog(choice);

      await drafts.expectVariableLoaded('ns');

      await drafts.clearDrafts();
    });
  }
});
