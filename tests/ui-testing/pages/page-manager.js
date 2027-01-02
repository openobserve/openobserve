// Centralized PageManager for dashboard-related page objects
import DashboardCreate from "./dashboardPages/dashboard-create";
import DashboardListPage from "./dashboardPages/dashboard-list";
import DashboardFolder from "./dashboardPages/dashboard-folder";
import DashboardFavorites from "./dashboardPages/dashboard-favorites";
import DashboardactionPage from "./dashboardPages/dashboard-panel-actions";
import DashboardPanelConfigs from "./dashboardPages/dashboard-panel-configs";
import DashboardPanel from "./dashboardPages/dashboard-panel-edit";
import DashboardSetting from "./dashboardPages/dashboard-settings";
import DashboardVariables from "./dashboardPages/dashboard-variables";
import DashboardVariablesScoped from "./dashboardPages/dashboard-variables-scoped.js";
import DashboardQueryVariable from "./dashboardPages/dashboard-query-variable.js";
import DashboardAutoRun from "./dashboardPages/dashboard-auto-run.js";
import DashboardLivePreview from "./dashboardPages/dashboard-live-preview.js";
import DashboardCustomChart from "./dashboardPages/dashboard-custom-chart.js";
import DashboardPanelDataView from "./dashboardPages/dashboard-panel-data-view.js";
import ChartTypeSelector from "./dashboardPages/dashboard-chart";
import DashboardSqlAutocomplete from "./dashboardPages/dashboard-sql-autocomplete";
import DashboardPromQLEditor from "./dashboardPages/dashboard-promql-editor";
import DashboardMultiSQL from "./dashboardPages/dashboard-multi-sql";
import DashboardMaxQueryRange from "./dashboardPages/dashboard-max-query-range";
import DashboardNotices from "./dashboardPages/dashboard-notices.js";
import DashboardDrilldownPage from "./dashboardPages/dashboard-drilldown";
import DashboardCellExplorerPage from "./dashboardPages/dashboard-cell-explorer";
import DashboardPointExplorerPage from "./dashboardPages/dashboard-point-explorer";
import DashboardQueryCancelPage from "./dashboardPages/dashboard-query-cancel";
import DashboardPanelValidationPage from "./dashboardPages/dashboard-panel-validation";
import DashboardListSearchPage from "./dashboardPages/dashboard-list-search";
import DashboardTreemap from "./dashboardPages/dashboard-treemap.js";
import DashboardGauge from "./dashboardPages/dashboard-gauge.js";
import DashboardHeatmap from "./dashboardPages/dashboard-heatmap.js";
import DashboardLogsPanel from "./dashboardPages/dashboard-logs-panel.js";
import DashboardLegendsCopy from "./dashboardPages/dashboard-legends-copy";
import DashboardFilter from "./dashboardPages/dashboard-filter";
import DashboardImport from "./dashboardPages/dashboard-import.js";
import DashboardShareExportPage from "./dashboardPages/dashboard-share-export";
import { OrgPublicLinksPage, PublicDashboardViewerPage, PublicLinksPanelPage } from "./dashboardPages/dashboard-public-links.js";
import DashboardPrintPage from "./dashboardPages/dashboard-print";
import DashboardTvPlaylistPage from "./dashboardPages/dashboard-tv-playlist.js";
import DashboardTimeRefresh from "./dashboardPages/dashboard-refresh";
import DateTimeHelper from "./dashboardPages/dashboard-time";
import DashboardPanelTime from "./dashboardPages/dashboard-panel-time";
import DashboardTimeRange from "./dashboardPages/dashboard-time-range.js";
import DashboardZoomDrag from "./dashboardPages/dashboard-zoom-drag";
import DashboardPanelLink from "./dashboardPages/dashboard-panel-link.js";
import LogsVisualise from "./dashboardPages/visualise";
import { DashboardPage } from "./dashboardPages/dashboardPage.js";
import { DashboardSaveConflictPage } from "./dashboardPages/dashboard-save-conflict.js";
import { DashboardAnnotationSourcesPage } from "./dashboardPages/dashboard-annotation-sources.js";
import { ScheduledReportsDrawerPage } from "./dashboardPages/scheduledReportsDrawer.js";
import { AlertsPage } from "./alertsPages/alertsPage.js";
import CreateAlertFromSourceDialogPage from "./alertsPages/createAlertFromSourceDialogPage.js";
import { AlertLibraryPage } from "./alertsPages/alertLibraryPage.js";
import { AlertHistoryPage } from "./alertsPages/alertHistoryPage.js";
import { AlertDetailPage } from "./alertsPages/alertDetailPage.js";
import { AlertAckPage } from "./alertsPages/alertAckPage.js";
import { AlertLeasePage } from "./alertsPages/alertLeasePage.js";
import { AlertSaveQueryModePage } from "./alertsPages/alertSaveQueryModePage.js";
import { AlertFormRegressionPage } from "./alertsPages/alertFormRegressionPage.js";
import { AlertListFiltersPage } from "./alertsPages/alertListFiltersPage.js";
import { AlertNoDestinationPage } from "./alertsPages/alertNoDestinationPage.js";
import { CompositeAlertsPage } from "./alertsPages/compositeAlertsPage.js";
import { AlertFormSectionsPage } from "./alertsPages/alertFormSectionsPage.js";
import { IncidentsPage } from "./alertsPages/incidentsPage.js";
import { AlertSourcesPage } from "./alertsPages/alertSourcesPage.js";
import { IncidentMapPage } from "./alertsPages/incidentMapPage.js";
import { AlertCalibrationPage } from "./alertsPages/alertCalibrationPage.js";
import { SloListPage } from "./sloPages/sloListPage.js";
import { SloFormPage } from "./sloPages/sloFormPage.js";
import { SloDetailPage } from "./sloPages/sloDetailPage.js";
import { SloAlertsPage } from "./sloPages/sloAlertsPage.js";
import { SloImportPage } from "./sloPages/sloImportPage.js";
import { OnCallTeamsPage } from "./oncallPages/oncallTeamsPage.js";
import { OnCallTeamDetailPage } from "./oncallPages/oncallTeamDetailPage.js";
import { OnCallPagesListPage } from "./oncallPages/oncallPagesListPage.js";
import { OnCallRoutingPage } from "./oncallPages/oncallRoutingPage.js";
import { OnCallResponseDetailPage } from "./oncallPages/oncallResponseDetailPage.js";
import { OnCallOverviewPage } from "./oncallPages/oncallOverviewPage.js";
import { OnCallCoveragePage } from "./oncallPages/oncallCoveragePage.js";
import { OnCallPolicyEditorPage } from "./oncallPages/oncallPolicyEditorPage.js";
import { OnCallMinePage } from "./oncallPages/oncallMinePage.js";
import { TelephonySettingsPage } from "./oncallPages/telephonySettingsPage.js";
import { SyntheticsListPage } from "./syntheticsPages/syntheticsListPage.js";
import { SyntheticsCreatePage } from "./syntheticsPages/syntheticsCreatePage.js";
import { SyntheticsResultsPage } from "./syntheticsPages/syntheticsResultsPage.js";
import { SyntheticsSettingsPage } from "./syntheticsPages/syntheticsSettingsPage.js";
import { SyntheticsRegressionPage } from "./syntheticsPages/syntheticsRegressionPage.js";
import { StarterPacksPage } from "./starterPacksPages/starterPacksPage.js";

// ===== SANITY SPEC ADDITIONAL PAGE OBJECTS =====
import { LogsPage } from "./logsPages/logsPage.js";
import { QueryLimitToastPage } from "./generalPages/queryLimitToastPage.js";
import { StreamsPage } from "./streamsPages/streamsPage.js";
import { AlertTemplatesPage } from "./alertsPages/alertTemplatesPage.js";
import { AlertDestinationsPage } from "./alertsPages/alertDestinationsPage.js";
import { PipelinesPage } from "./pipelinesPages/pipelinesPage.js";
import { PipelinesFormValidationPage } from "./pipelinesPages/pipelinesFormValidationPage.js";
import { LoginPage } from "./generalPages/loginPage.js";
import { IngestionPage } from "./generalPages/ingestionPage.js";
import { CloudLoginPage } from "./cloudPages/cloudLoginPage.js";
import { isCloudEnvironment } from "./cloudPages/cloud-env.js";
import { BillingInvoicesPage } from "./cloudPages/billingInvoicesPage.js";
import { IngestionConfigPage } from "./generalPages/ingestionConfigPage.js";
import { RouteGuardPage } from "./generalPages/routeGuardPage.js";
import { SplunkHecPage } from "./generalPages/splunkHecPage.js";

// ===== GENERAL TESTS ADDITIONAL PAGE OBJECTS =====
import { HomePage } from "./generalPages/homePage.js";
import { MetricsPage } from "./metricsPages/metricsPage.js";
import { MetricsQueryEditorPage } from "./metricsPages/metricsQueryEditorPage.js";
import { MetricsBuilderPage } from "./metricsPages/metricsBuilderPage.js";
import { MetricsExplorerPage } from "./metricsPages/metricsExplorerPage.js";
import { TracesPage } from "./tracesPages/tracesPage.js";
import { ServiceGraphPage } from "./tracesPages/serviceGraphPage.js";
import { ServicesCatalogPage } from "./tracesPages/servicesCatalogPage.js";
import { ServiceVersionsPage } from "./tracesPages/serviceVersionsPage.js";
import { ProfilesPage } from "./profilesPages/profilesPage.js";
import { DatabaseMonitoringPage } from "./dbmPages/databaseMonitoringPage.js";
import { DbmSetupCardPage } from "./dbmPages/dbmSetupCardPage.js";
import { KubernetesPage } from "./infraPages/kubernetesPage.js";
import { RumPage } from "./rumPages/rumPage.js";
import { RumSessionsPage } from "./rumPages/rumSessionsPage.js";
import { RumPerformancePage } from "./rumPages/rumPerformancePage.js";
import { RumIngestionPage } from "./rumPages/rumIngestionPage.js";
import { RumSourcemapsPage } from "./rumPages/rumSourcemapsPage.js";
import { RumProductAnalyticsPage } from "./rumPages/rumProductAnalyticsPage.js";
import { RumReplayPlayerPage } from "./rumPages/rumReplayPlayerPage.js";
import { RumSessionTracesTabPage } from "./rumPages/rumSessionTracesTabPage.js";
import { ReportsPage } from "./reportsPages/reportsPage.js";
import { ReportFoldersPage } from "./reportsPages/reportFoldersPage.js";
import { ReportsFormValidationPage } from "./reportsPages/reportsFormValidationPage.js";
import { ReportHistoryPage } from "./reportsPages/reportHistoryPage.js";
import { DataPage } from "./generalPages/dataPage.js";
import { IamPage } from "./iamPages/iamPage.js";
import { IngestionTokensPage } from "./iamPages/ingestionTokensPage.js";
import { IamFormValidationPage } from "./iamPages/iamFormValidationPage.js";
import { GroupsPage } from "./iamPages/groupsPage.js";
import { RolesPage } from "./iamPages/rolesPage.js";
import { DashboardsFormValidationPage } from "./dashboardPages/dashboardsFormValidationPage.js";
import { AlertsFormValidationPage } from "./alertsPages/alertsFormValidationPage.js";
import { OnboardingFormValidationPage } from "./generalPages/onboardingFormValidationPage.js";
import { ManagementPage } from "./generalPages/managementPage.js";
import { AboutPage } from "./generalPages/aboutPage.js";
import { CreateOrgPage } from "./generalPages/createOrgPage.js";
import { CommonActions } from "./commonActions.js";
import { UserPage } from "./generalPages/userPage.js";
import { SanityPage } from "./generalPages/sanityPage.js";
import { ChangeOrgPage } from "./generalPages/changeOrgPage.js";
import { EnrichmentPage } from "./generalPages/enrichmentPage.js";
import { ThemePage } from "./generalPages/themePage.js";
import { DateTimePickerPage } from "./generalPages/dateTimePickerPage.js";
import { LanguagePage } from "./generalPages/languagePage.js";
import { CorrelationSettingsPage } from "./generalPages/correlationSettingsPage.js";
import { CorrelationDrawerPage } from "./generalPages/correlationDrawerPage.js";
import { CrossLinkPage } from "./generalPages/crossLinkPage.js";
import { ModelPricingPage } from "./generalPages/modelPricingPage.js";
import { BillingPlansPage } from "./generalPages/billingPlansPage.js";
import { QueueWorkbenchPage } from "./generalPages/queueWorkbenchPage.js";
import { AiDatasetsPage } from "./onlineEvalsPages/aiDatasetsPage.js";
import { AiUsersPage } from "./onlineEvalsPages/aiUsersPage.js";
import { EditionFeaturesPage } from "./generalPages/editionFeaturesPage.js";
import { OrganizationManagementPage } from "./generalPages/organizationManagementPage.js";
import { LogoManagementPage } from "./generalPages/logoManagementPage.js";
import { AnnouncementBannersPage } from "./generalPages/announcementBannersPage.js";
import { StatusPagesPage } from "./generalPages/statusPagesPage.js";
import { QueryManagementPage } from "./generalPages/queryManagementPage.js";
import { BillingGroupPage } from "./generalPages/billingGroupPage.js";
import { BillingUsagePage } from "./generalPages/billingUsagePage.js";
import { RegexPatternsFormValidationPage } from "./generalPages/regexPatternsFormValidationPage.js";
import { CipherKeysFormValidationPage } from "./generalPages/cipherKeysFormValidationPage.js";
import { SharedComponentsFormValidationPage } from "./generalPages/sharedComponentsFormValidationPage.js";
import { SettingsFormValidationPage } from "./generalPages/settingsFormValidationPage.js";
import { PasswordPolicyPage } from "./generalPages/passwordPolicyPage.js";
import { AiToolsetsFormValidationPage } from "./generalPages/aiToolsetsFormValidationPage.js";
import { AiToolsetsOAuthPage } from "./generalPages/aiToolsetsOAuthPage.js";
import { RumFormValidationPage } from "./generalPages/rumFormValidationPage.js";
import { QuickFilterCardsPage } from "./generalPages/quickFilterCardsPage.js";
const SchemaPage = require("./generalPages/schemaPage.js");
const SchemaLoadPage = require("./generalPages/schemaLoadPage.js");
const APICleanup = require("./apiCleanup.js");
const FleetManagerPage = require("./fleetPages/fleetManagerPage.js");
const FleetFleetsPage = require("./fleetPages/fleetFleetsPage.js");
const FleetInstallPage = require("./fleetPages/fleetInstallPage.js");
const FleetConfigPage = require("./fleetPages/fleetConfigPage.js");
const FleetRolloutPage = require("./fleetPages/fleetRolloutPage.js");
const FleetSeed = require("./fleetPages/fleetSeed.js");
const SecurityPage = require("./securityPages/securityPage.js");
const SecuritySeed = require("./securityPages/securitySeed.js");

// ===== LOGS, REPORTS, STREAMS, PIPELINES ADDITIONAL PAGE OBJECTS =====
import { LogsQueryPage } from "./logsPages/logsQueryPage.js";
import { LogsToolbarPinsPage } from "./logsPages/logsToolbarPinsPage.js";
import { SearchHistoryPage } from "./logsPages/searchHistoryPage.js";
import { LogsSavedViewsMenuPage } from "./logsPages/logsSavedViewsMenuPage.js";
import { LogsRecentSearchesPage } from "./logsPages/logsRecentSearchesPage.js";
import { LogsAutoRefreshPage } from "./logsPages/logsAutoRefreshPage.js";
import { LogsDrillDownPage } from "./logsPages/logsDrillDownPage.js";
const { LogsActionsPage } = require("./logsPages/logsActionsPage.js");
import { AlertPromqlEditorDialogPage } from "./alertsPages/alertPromqlEditorDialogPage.js";
import { TraceFlameGraphPage } from "./tracesPages/traceFlameGraphPage.js";
import UnflattenedPage from "./logsPages/unflattened.js";

// ===== SDR (SENSITIVE DATA REDACTION) PAGE OBJECTS =====
import { SDRPatternsPage } from "./sdrPages/sdrPatternsPage.js";
import { SDRVerificationPage } from "./sdrPages/sdrVerificationPage.js";
import { SDRTracesIngestionPage } from "./sdrPages/sdrTracesIngestionPage.js";
import { GenAiTracesIngestionPage } from "./tracesPages/genAiTracesIngestionPage.js";
import { StreamAssociationPage } from "./streamsPages/streamAssociationPage.js";
import { StreamsFormValidationPage } from "./streamsPages/streamsFormValidationPage.js";

// ===== FUNCTIONS PAGE OBJECTS =====
const FunctionsPage = require("./functionsPages/functionsPage.js");
const FunctionsFormValidationPage = require("./functionsPages/functionsFormValidationPage.js");
const FunctionsImportExportPage = require("./functionsPages/functionsImportExportPage.js");
const PipelineImportExportPage = require("./pipelinesPages/pipelineImportExportPage.js");

// ===== ANOMALY DETECTION PAGE OBJECTS =====
const { AnomalyDetectionPage } = require("./anomalyPages/anomalyDetectionPage.js");
const { AnomalyFormRegressionPage } = require("./anomalyPages/anomalyFormRegressionPage.js");

// ===== DOWNTIMES PAGE OBJECTS =====
import { DowntimesPage } from "./alertsPages/downtimesPage.js";

// ===== ONLINE EVALS PAGE OBJECTS =====
import { LlmProvidersPage } from "./onlineEvalsPages/llmProvidersPage.js";

class PageManager {
  /**
   * @param {import('@playwright/test').Page} page - Playwright page instance
   */
  constructor(page) {
    this.page = page;

    // ===== EXISTING DASHBOARD PAGE OBJECTS =====
    this.dashboardCreate = new DashboardCreate(page);
    this.dashboardList = new DashboardListPage(page);
    this.dashboardFolder = new DashboardFolder(page);
    this.dashboardFavorites = new DashboardFavorites(page);
    this.dashboardPanelActions = new DashboardactionPage(page);
    this.dashboardTreemap = new DashboardTreemap(page);
    this.dashboardGauge = new DashboardGauge(page);
    this.dashboardHeatmap = new DashboardHeatmap(page);
    this.dashboardLogsPanel = new DashboardLogsPanel(page);
    this.dashboardPanelConfigs = new DashboardPanelConfigs(page);
    this.dashboardPanelEdit = new DashboardPanel(page);
    this.dashboardSetting = new DashboardSetting(page);
    this.dashboardVariables = new DashboardVariables(page);
    this.dashboardVariablesScoped = new DashboardVariablesScoped(page);
    this.dashboardQueryVariable = new DashboardQueryVariable(page);
    this.dashboardAutoRun = new DashboardAutoRun(page);
    this.dashboardLivePreview = new DashboardLivePreview(page);
    this.dashboardCustomChart = new DashboardCustomChart(page, this.dashboardAutoRun);
    this.dashboardPanelDataView = new DashboardPanelDataView(page);
    this.chartTypeSelector = new ChartTypeSelector(page);
    this.dashboardSqlAutocomplete = new DashboardSqlAutocomplete(page);
    this.dashboardPromQLEditor = new DashboardPromQLEditor(page);
    this.dashboardMultiSQL = new DashboardMultiSQL(page);
    this.dashboardMaxQueryRange = new DashboardMaxQueryRange(page);
    this.dashboardNotices = new DashboardNotices(page);
    this.dashboardDrilldown = new DashboardDrilldownPage(page);
    this.dashboardCellExplorer = new DashboardCellExplorerPage(page);
    this.dashboardPointExplorer = new DashboardPointExplorerPage(page);
    this.dashboardQueryCancel = new DashboardQueryCancelPage(page);
    this.dashboardPanelValidation = new DashboardPanelValidationPage(page);
    this.dashboardListSearch = new DashboardListSearchPage(page);
    this.dashboardLegendsCopy = new DashboardLegendsCopy(page);
    this.dashboardFilter = new DashboardFilter(page);
    this.dashboardImport = new DashboardImport(page);
    this.dashboardShareExport = new DashboardShareExportPage(page);
    this.dashboardPublicLinks = new PublicLinksPanelPage(page);
    this.dashboardPublicLinksList = new OrgPublicLinksPage(page);
    this.publicDashboardViewer = new PublicDashboardViewerPage(page);
    this.dashboardPrint = new DashboardPrintPage(page);
    this.dashboardTvPlaylist = new DashboardTvPlaylistPage(page);
    this.dashboardTimeRefresh = new DashboardTimeRefresh(page);
    this.dateTimeHelper = new DateTimeHelper(page);
    this.dashboardPanelTime = new DashboardPanelTime(page);
    this.dashboardTimeRange = new DashboardTimeRange(page);
    this.dashboardZoomDrag = new DashboardZoomDrag(page);
    this.dashboardPanelLink = new DashboardPanelLink(page);
    this.logsVisualise = new LogsVisualise(page);
    this.dashboardPage = new DashboardPage(page);
    this.dashboardSaveConflict = new DashboardSaveConflictPage(page);
    this.dashboardAnnotationSources = new DashboardAnnotationSourcesPage(page);
    this.scheduledReportsDrawer = new ScheduledReportsDrawerPage(page);

    // ===== EXISTING ALERTS PAGE OBJECT =====
    this.alertsPage = new AlertsPage(page);
    this.quickFilterCardsPage = new QuickFilterCardsPage(page);
    this.createAlertFromSourceDialog = new CreateAlertFromSourceDialogPage(page);
    this.alertLibraryPage = new AlertLibraryPage(page);
    this.alertHistoryPage = new AlertHistoryPage(page);
    this.alertDetailPage = new AlertDetailPage(page);
    this.alertAckPage = new AlertAckPage(page);
    this.alertLeasePage = new AlertLeasePage(page);
    this.alertSaveQueryModePage = new AlertSaveQueryModePage(page);
    this.alertFormRegressionPage = new AlertFormRegressionPage(page);
    this.alertListFiltersPage = new AlertListFiltersPage(page);
    this.alertNoDestinationPage = new AlertNoDestinationPage(page);
    this.compositeAlertsPage = new CompositeAlertsPage(page);
    this.alertFormSections = new AlertFormSectionsPage(page);
    this.incidentsPage = new IncidentsPage(page);
    this.alertSourcesPage = new AlertSourcesPage(page);
    this.incidentMapPage = new IncidentMapPage(page);
    this.alertCalibrationPage = new AlertCalibrationPage(page);

    // ===== SLO PAGE OBJECTS =====
    this.sloListPage = new SloListPage(page);
    this.sloFormPage = new SloFormPage(page);
    this.sloDetailPage = new SloDetailPage(page);
    this.sloAlertsPage = new SloAlertsPage(page);
    this.sloImportPage = new SloImportPage(page);

    // ===== ON-CALL PAGE OBJECTS (enterprise) =====
    this.oncallTeamsPage = new OnCallTeamsPage(page);
    this.oncallTeamDetailPage = new OnCallTeamDetailPage(page);
    this.oncallPagesListPage = new OnCallPagesListPage(page);
    this.oncallRoutingPage = new OnCallRoutingPage(page);
    this.oncallResponseDetailPage = new OnCallResponseDetailPage(page);
    this.oncallOverviewPage = new OnCallOverviewPage(page);
    this.oncallCoveragePage = new OnCallCoveragePage(page);
    this.oncallPolicyEditorPage = new OnCallPolicyEditorPage(page);
    this.oncallMinePage = new OnCallMinePage(page);
    this.telephonySettingsPage = new TelephonySettingsPage(page);

    // ===== SYNTHETICS PAGE OBJECTS =====
    this.syntheticsListPage = new SyntheticsListPage(page);
    this.syntheticsCreatePage = new SyntheticsCreatePage(page);
    this.syntheticsResultsPage = new SyntheticsResultsPage(page);
    this.syntheticsSettingsPage = new SyntheticsSettingsPage(page);
    this.syntheticsRegressionPage = new SyntheticsRegressionPage(page);
    this.starterPacksPage = new StarterPacksPage(page);

    // ===== API CLEANUP =====
    this.apiCleanup = new APICleanup(page);

    // ===== FLEET MANAGEMENT PAGE OBJECTS =====
    this.fleetManagerPage = new FleetManagerPage(page);
    this.fleetFleetsPage = new FleetFleetsPage(page);
    this.fleetInstallPage = new FleetInstallPage(page);
    this.fleetConfigPage = new FleetConfigPage(page);
    this.fleetRolloutPage = new FleetRolloutPage(page);
    this.fleetSeed = new FleetSeed(page);

    // ===== SECURITY PAGE OBJECTS =====
    this.securityPage = new SecurityPage(page);
    this.securitySeed = new SecuritySeed(page);

    // ===== SANITY SPEC ADDITIONAL PAGE OBJECTS =====
    this.logsPage = new LogsPage(page);
    this.queryLimitToastPage = new QueryLimitToastPage(page);
    this.logsToolbarPinsPage = new LogsToolbarPinsPage(page);
    this.searchHistoryPage = new SearchHistoryPage(page);
    this.logsSavedViewsMenuPage = new LogsSavedViewsMenuPage(page);
    this.logsRecentSearchesPage = new LogsRecentSearchesPage(page);
    this.logsAutoRefreshPage = new LogsAutoRefreshPage(page);
    this.logsDrillDownPage = new LogsDrillDownPage(page);
    this.logsActionsPage = new LogsActionsPage(page);
    this.alertPromqlEditorDialogPage = new AlertPromqlEditorDialogPage(page);
    this.traceFlameGraphPage = new TraceFlameGraphPage(page);
    this.streamsPage = new StreamsPage(page);
    this.alertTemplatesPage = new AlertTemplatesPage(page);
    this.alertDestinationsPage = new AlertDestinationsPage(page);
    this.pipelinesPage = new PipelinesPage(page);
    this.pipelinesFormValidation = new PipelinesFormValidationPage(page);
    this.loginPage = isCloudEnvironment() ? new CloudLoginPage(page) : new LoginPage(page);
    this.billingInvoicesPage = new BillingInvoicesPage(page);
    this.ingestionPage = new IngestionPage(page);
    this.routeGuardPage = new RouteGuardPage(page);
    this.ingestionConfigPage = new IngestionConfigPage(page);
    this.splunkHecPage = new SplunkHecPage(page);

    // ===== GENERAL TESTS ADDITIONAL PAGE OBJECTS =====
    this.homePage = new HomePage(page);
    this.metricsPage = new MetricsPage(page);
    this.metricsQueryEditorPage = new MetricsQueryEditorPage(page);
    this.metricsBuilderPage = new MetricsBuilderPage(page);
    this.metricsExplorerPage = new MetricsExplorerPage(page);
    this.tracesPage = new TracesPage(page);
    this.serviceGraphPage = new ServiceGraphPage(page);
    this.servicesCatalogPage = new ServicesCatalogPage(page);
    this.serviceVersionsPage = new ServiceVersionsPage(page);
    this.profilesPage = new ProfilesPage(page);
    this.databaseMonitoringPage = new DatabaseMonitoringPage(page);
    this.dbmSetupCardPage = new DbmSetupCardPage(page);
    this.kubernetesPage = new KubernetesPage(page);
    this.rumPage = new RumPage(page);
    this.reportsPage = new ReportsPage(page);
    this.reportFoldersPage = new ReportFoldersPage(page);
    this.reportsFormValidation = new ReportsFormValidationPage(page);
    this.reportHistoryPage = new ReportHistoryPage(page);
    this.dataPage = new DataPage(page);
    this.iamPage = new IamPage(page);
    this.ingestionTokensPage = new IngestionTokensPage(page);
    this.iamFormValidation = new IamFormValidationPage(page);
    this.groupsPage = new GroupsPage(page);
    this.rolesPage = new RolesPage(page);
    this.dashboardsFormValidation = new DashboardsFormValidationPage(page);
    this.alertsFormValidation = new AlertsFormValidationPage(page);
    this.onboardingFormValidation = new OnboardingFormValidationPage(page);
    this.managementPage = new ManagementPage(page);
    this.aboutPage = new AboutPage(page);
    this.createOrgPage = new CreateOrgPage(page);
    this.commonActions = new CommonActions(page);
    this.userPage = new UserPage(page);
    this.sanityPage = new SanityPage(page);
    this.changeOrgPage = new ChangeOrgPage(page);
    this.enrichmentPage = new EnrichmentPage(page);
    this.themePage = new ThemePage(page);
    this.dateTimePickerPage = new DateTimePickerPage(page);
    this.languagePage = new LanguagePage(page);
    this.correlationSettingsPage = new CorrelationSettingsPage(page);
    this.correlationDrawerPage = new CorrelationDrawerPage(page);
    this.crossLinkPage = new CrossLinkPage(page);
    this.modelPricingPage = new ModelPricingPage(page);
    this.billingPlansPage = new BillingPlansPage(page);
    this.queueWorkbenchPage = new QueueWorkbenchPage(page);
    this.aiDatasetsPage = new AiDatasetsPage(page);
    this.aiUsersPage = new AiUsersPage(page);
    this.editionFeaturesPage = new EditionFeaturesPage(page);
    this.organizationManagementPage = new OrganizationManagementPage(page);
    this.logoManagementPage = new LogoManagementPage(page);
    this.announcementBannersPage = new AnnouncementBannersPage(page);
    this.statusPagesPage = new StatusPagesPage(page);
    this.queryManagementPage = new QueryManagementPage(page);
    this.billingGroupPage = new BillingGroupPage(page);
    this.billingUsagePage = new BillingUsagePage(page);
    this.regexPatternsFormValidation = new RegexPatternsFormValidationPage(page);
    this.sharedComponentsFormValidation = new SharedComponentsFormValidationPage(page);
    this.schemaPage = new SchemaPage(page);
    this.schemaLoadPage = new SchemaLoadPage(page);

    // ===== LOGS, REPORTS, STREAMS, PIPELINES ADDITIONAL PAGE OBJECTS =====
    this.logsQueryPage = new LogsQueryPage(page);
    this.unflattenedPage = new UnflattenedPage(page);

    // ===== SDR (SENSITIVE DATA REDACTION) PAGE OBJECTS =====
    this.sdrPatternsPage = new SDRPatternsPage(page);
    this.sdrVerificationPage = new SDRVerificationPage(page);
    this.sdrTracesPage = new SDRTracesIngestionPage(page);
    this.genAiTracesIngestionPage = new GenAiTracesIngestionPage(page);
    this.streamAssociationPage = new StreamAssociationPage(page);
    this.streamsFormValidation = new StreamsFormValidationPage(page);

    // ===== FUNCTIONS PAGE OBJECTS =====
    this.functionsPage = new FunctionsPage(page);
    this.functionsFormValidation = new FunctionsFormValidationPage(page);
    this.functionsImportExport = new FunctionsImportExportPage(page);
    this.pipelineImportExport = new PipelineImportExportPage(page);

    // ===== CIPHER KEYS PAGE OBJECTS =====
    this.cipherKeysFormValidation = new CipherKeysFormValidationPage(page);
    this.settingsFormValidation = new SettingsFormValidationPage(page);
    this.passwordPolicyPage = new PasswordPolicyPage(page);

    // ===== ANOMALY DETECTION PAGE OBJECTS =====
    this.anomalyDetectionPage = new AnomalyDetectionPage(page, this.commonActions);
    this.anomalyFormRegressionPage = new AnomalyFormRegressionPage(page);

    // ===== DOWNTIMES PAGE OBJECTS =====
    this.downtimesPage = new DowntimesPage(page);
    this.aiToolsetsFormValidation = new AiToolsetsFormValidationPage(page);
    this.aiToolsetsOAuth = new AiToolsetsOAuthPage(page);

    // ===== ONLINE EVALS PAGE OBJECTS =====
    this.llmProvidersPage = new LlmProvidersPage(page);

    // ===== RUM PAGE OBJECTS =====
    this.rumFormValidation = new RumFormValidationPage(page);
    this.rumSessionsPage = new RumSessionsPage(page);
    this.rumPerformancePage = new RumPerformancePage(page);
    this.rumIngestionPage = new RumIngestionPage(page);
    this.rumSourcemapsPage = new RumSourcemapsPage(page);
    this.rumProductAnalyticsPage = new RumProductAnalyticsPage(page);
    this.rumReplayPlayerPage = new RumReplayPlayerPage(page);
    this.rumSessionTracesTabPage = new RumSessionTracesTabPage(page);
  }
}

module.exports = PageManager;
