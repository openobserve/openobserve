const { test, navigateToBase } = require('../utils/enhanced-baseFixtures.js');
const logData = require("../../fixtures/log.json");
const PageManager = require('../../pages/page-manager.js');
const testLogger = require('../utils/test-logger.js');
const { getOrgIdentifier } = require('../utils/cloud-auth.js');

// ============================================================================
// Alerts & Incidents Page Navigation Tests
// ============================================================================

test.describe("Alerts & Incidents Page Navigation", { tag: '@enterprise' }, () => {
    test.describe.configure({ mode: 'parallel' });
    let pm;

    test.beforeEach(async ({ page }, testInfo) => {
        testLogger.testStart(testInfo.title, testInfo.file);
        await navigateToBase(page);
        pm = new PageManager(page);

        // Navigate directly to alerts page
        await page.goto(`${logData.alertUrl}?org_identifier=${getOrgIdentifier()}`);
        await page.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
        testLogger.info('Navigated to alerts page');

        // Wait for any loading overlays to disappear
        await pm.alertsPage.waitForLoadingOverlayToDisappear();

        // Wait for alert list page to be ready
        await pm.alertsPage.waitForAlertListPageReady();
        testLogger.info('Alert page loaded successfully');
    });

    test("Page navigation and UI validation - Alerts and Incidents", {
        tag: ['@alertsPageNav', '@smoke', '@P0', '@all']
    }, async ({ page }) => {
        testLogger.info('=== PHASE 1: Verify Alerts page on load ===');

        await pm.alertsPage.expectSidebarMenuItemsVisible();
        testLogger.info('Sidebar menu items visible');

        await pm.alertsPage.expectAlertListTableVisible();
        await pm.alertsPage.expectSearchAcrossFoldersToggleVisible();
        await pm.alertsPage.expectImportButtonVisible();
        await pm.alertsPage.expectAddAlertButtonVisible();
        await pm.alertsPage.expectAlertListSplitterVisible();
        testLogger.info('All Alerts page elements visible');

        await pm.alertsPage.expectIncidentsOnlyElementsHidden();
        testLogger.info('Incidents elements hidden on Alerts page');

        testLogger.info('=== PHASE 2: Navigate to Incidents page ===');

        await pm.alertsPage.navigateToIncidentsPage();
        await pm.alertsPage.expectIncidentsViewElementsVisible();
        testLogger.info('Incidents page elements visible');

        await pm.alertsPage.expectAlertsOnlyElementsHidden();
        testLogger.info('Alerts elements hidden on Incidents page');

        testLogger.info('=== PHASE 3: Navigate back to Alerts page ===');

        await pm.alertsPage.navigateToAlertsPage();
        await pm.alertsPage.expectAlertsViewElementsVisible();
        testLogger.info('Alerts page elements restored');

        await pm.alertsPage.expectSearchAcrossFoldersToggleVisible();
        testLogger.info('Toggle visible on Alerts page');

        await pm.alertsPage.expectImportButtonVisible();
        await pm.alertsPage.expectAddAlertButtonVisible();
        testLogger.info('Import and Add buttons visible on Alerts page');

        await pm.alertsPage.expectIncidentsOnlyElementsHidden();
        testLogger.info('Incidents elements hidden again');

        testLogger.info('=== Page navigation UI validation COMPLETE ===');
    });

    test("Search functionality works in both pages", {
        tag: ['@alertsPageNav', '@functional', '@P1', '@all', '@search']
    }, async ({ page }) => {
        const searchQuery = 'test';

        testLogger.info('=== PHASE 1: Search on Alerts page ===');

        await pm.alertsPage.typeInAlertSearchInput(searchQuery);
        await pm.alertsPage.expectAlertSearchInputFocused();
        await pm.alertsPage.expectAlertListTableVisible();
        testLogger.info('Search on Alerts page works');

        testLogger.info('=== PHASE 2: Search on Incidents page ===');

        await pm.alertsPage.navigateToIncidentsPage();
        await pm.alertsPage.searchInIncidentsView(searchQuery);
        await pm.alertsPage.expectIncidentSearchInputValue(searchQuery);
        await pm.alertsPage.expectIncidentListTableVisible();
        testLogger.info('Search on Incidents page works');

        testLogger.info('=== Search functionality COMPLETE ===');
    });

    test("Edge cases - empty states and page refresh", {
        tag: ['@alertsPageNav', '@edgeCase', '@P2', '@all']
    }, async ({ page }) => {
        testLogger.info('=== PHASE 1: Empty Alerts state ===');

        await pm.alertsPage.expectAlertListTableVisible();
        await pm.alertsPage.expectSidebarMenuItemsVisible();
        await pm.alertsPage.expectAddAlertButtonVisible();
        testLogger.info('Empty alerts state handled correctly');

        testLogger.info('=== PHASE 2: Empty Incidents state ===');

        await pm.alertsPage.navigateToIncidentsPage();
        await pm.alertsPage.expectIncidentListTableVisible();
        testLogger.info('Empty incidents state handled correctly');

        testLogger.info('=== PHASE 3: Page refresh preserves page ===');

        await pm.alertsPage.expectIncidentsViewElementsVisible();
        const incidentsUrl = page.url();
        testLogger.info(`Incidents URL: ${incidentsUrl}`);

        await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
        testLogger.info('Page refreshed');

        await pm.alertsPage.waitForLoadingOverlayToDisappear();
        await pm.alertsPage.waitForIncidentsToLoad();

        await pm.alertsPage.expectIncidentsViewElementsVisible();
        await pm.alertsPage.expectAlertsOnlyElementsHidden();
        testLogger.info('Incidents page preserved after refresh');

        await pm.alertsPage.navigateToAlertsPage();
        await pm.alertsPage.expectAlertsViewElementsVisible();
        testLogger.info('Can navigate to Alerts after refresh');

        testLogger.info('=== Edge cases COMPLETE ===');
    });
});
