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

import { routeGuard, getPath } from "@/utils/zincutils";
// eslint-disable-next-line no-restricted-imports -- the pure barrel's side-effect imports would land in the entry chunk
import { fullThreadLocation } from "@/composables/assistant/fullThreadRoute";
import type {
  LocationQuery,
  LocationQueryRaw,
  RouteLocationNamedRaw,
  RouteLocationNormalizedLoaded,
  RouteLocationRaw,
} from "vue-router";
import config from "@/aws-exports";
import { resolveTraceSearchMode, type TraceSearchMode } from "@/ts/interfaces/traces/trace.types";
import store from "@/stores";
import { featureState, withLicenseFeature } from "@/utils/featureGate";
import {
  featureLockedLocation,
  isOssBuild,
  notFoundLocation,
  withFeatureGate,
  type FeatureKey,
} from "@/utils/enterpriseFeatures";
import { loadSecurityAccess, securityFeatureState } from "@/composables/security/useSecurityAccess";
import { loadSecurityMessages } from "@/locales";
import {
  hasMetricsEditorParams,
  hasMetricsOverrideParams,
} from "@/utils/metrics/metricsEditorParams";
import { PA_ROUTES, redirectHeatmaps } from "@/utils/rum/productAnalyticsRoutes";
import { ALERT_LIST_ALL_FOLDERS } from "@/utils/alerts/alertListLink";
import { PUBLIC_LINKS_FOLDER_ID } from "@/utils/dashboard/pseudoFolders";
import { endSignedInSession } from "@/utils/drafts/signOutFlow";
import { silenceUnloadPrompts } from "@/utils/sessionServices";
import { toast } from "@/lib/feedback/Toast/useToast";
import { gt } from "@/types/i18n";
import {
  PLAYLIST_TV_PATH,
  buildPlaylistQuery,
  isPlaylistPage,
  parsePlaylistQuery,
} from "@/utils/dashboard/playlist";

const Search = () => import("@/plugins/logs/Index.vue");
const SearchJobInspector = () => import("@/plugins/logs/SearchJobInspector.vue");
const SearchHistory = () => import("@/plugins/logs/SearchHistory.vue");
const SearchSchedulersList = () => import("@/plugins/logs/SearchSchedulersList.vue");
const AppMetricsExplorer = () => import("@/plugins/metrics/explorer/MetricsExplorer.vue");
const AppTraces = () => import("@/plugins/traces/Index.vue");
const AppProfiles = () => import("@/plugins/profiles/Index.vue");

const TraceDetails = () => import("@/plugins/traces/TraceDetails.vue");
const SessionDetails = () => import("@/plugins/traces/SessionDetails.vue");

const supportedTraceTab = (tab: unknown): TraceSearchMode =>
  resolveTraceSearchMode(tab, config.isEnterprise === "true");

const canonicalTraceQuery = (
  query: LocationQuery | undefined,
  tab: TraceSearchMode,
): LocationQueryRaw => {
  const canonicalQuery: LocationQueryRaw = { ...(query ?? {}), tab };
  delete canonicalQuery.search_mode;
  return canonicalQuery;
};

const redirectToTraceTab =
  (tab: "service-graph" | "services-catalog") =>
  (to: { query: LocationQuery }): RouteLocationRaw => ({
    name: "traces",
    query: canonicalTraceQuery(to.query, supportedTraceTab(tab)),
  });

const DbmShell = () => import("@/views/DatabaseMonitoring/DbmShell.vue");
const DbmDatabasesPage = () => import("@/views/DatabaseMonitoring/DatabasesPage.vue");
const DbmQueriesPage = () => import("@/views/DatabaseMonitoring/QueriesPage.vue");
const DbmMetricsPage = () => import("@/views/DatabaseMonitoring/MetricsPage.vue");
const DbmSamplesPage = () => import("@/views/DatabaseMonitoring/SamplesPage.vue");
const DbmQueryDetailPage = () => import("@/views/DatabaseMonitoring/QueryDetailPage.vue");
const DbmActivityPage = () => import("@/views/DatabaseMonitoring/ActivityPage.vue");
const DbmDeadlocksPage = () => import("@/views/DatabaseMonitoring/DeadlocksPage.vue");
const DbmBlockedQueriesPage = () => import("@/views/DatabaseMonitoring/BlockedQueriesPage.vue");
const DbmTableHealthPage = () => import("@/views/DatabaseMonitoring/TableHealthPage.vue");

/**
 * The SECTION gate. Runtime flag only — no build-type conjunct, because the
 * Database Monitoring section itself is not enterprise-only. The build-type
 * gate for its three enterprise tabs is `withFeatureGate("dbmInsights", ...)`, applied
 * per route; adding an isEnterprise conjunct here would close the whole section on
 * OSS instead.
 *
 * The store is IMPORTED, not read off `window`: nothing in the app ever assigns
 * `window.store`, so the old `(window as any).store` read was permanently
 * `undefined`. On the negative gates elsewhere in this file that fails OPEN and
 * goes unnoticed, but this gate is positive — it made every Database Monitoring
 * route redirect to /traces no matter what `/config` returned, i.e. the feature
 * was unreachable in a browser. `import store from "@/stores"` is the singleton
 * `useEnterpriseRoutes.ts` already uses for exactly this kind of runtime
 * `/config` flag, and it works outside a component where `useStore()` cannot.
 */
/**
 * `main.ts` calls `getConfig()` WITHOUT awaiting it and mounts the app from a
 * `.finally()` on locale loading, so on a cold load (deep link, refresh, or a
 * Playwright `page.goto`) this guard can run before `/config` has come back and
 * `zoConfig` is still `{}`. Treating "not loaded yet" as "disabled" bounced a
 * direct URL to /traces even with the flag on. Only an explicit `false` — a
 * config that HAS loaded and says off — is a redirect; an unloaded config lets
 * the route through, and the page's own `dbmEnabled` check renders the disabled
 * state if it really is off.
 */
const dbMonitoringEnabled = (): boolean => {
  const zoConfig = store?.state?.zoConfig;
  const configLoaded = !!zoConfig && Object.keys(zoConfig).length > 0;
  if (!configLoaded) return true;
  return Boolean(zoConfig.database_monitoring_enabled);
};

// Like dbMonitoringEnabled: a /config that hasn't loaded yet lets a deep link through.
const publicDashboardsEnabled = (): boolean => {
  const zoConfig = store?.state?.zoConfig;
  const configLoaded = !!zoConfig && Object.keys(zoConfig).length > 0;
  return !configLoaded || zoConfig.public_dashboards_enabled === true;
};

// A locked license also turns the feature's runtime flag off, yet its page still renders, locked.
const isLicenseLocked = (key: string): boolean =>
  featureState(store.state.zoConfig?.features, key) === "locked";

// A backend that reports itself as open source locks the page even in an enterprise-built UI.
const isRuntimeOpenSource = (): boolean => store.state.zoConfig?.build_type === "opensource";

// Inner guard for a route with no runtime flag of its own; pair it with `withFeatureGate`.
const runtimeOssGuard = (key: FeatureKey) => (to: any, from: any, next: any) => {
  if (isRuntimeOpenSource()) {
    next(featureLockedLocation(key, to));
    return;
  }
  routeGuard(to, from, next);
};

// `=== false`, not falsy: a cold load with `/config` still in flight must not bounce.
const downtimesRouteGuard = withFeatureGate("downtimes", (to: any, from: any, next: any) => {
  const zoConfig = store.state.zoConfig;
  if (isRuntimeOpenSource()) {
    next(featureLockedLocation("downtimes", to));
    return;
  }
  if (zoConfig?.downtimes_enabled === false && !isLicenseLocked("alerts")) {
    next({ name: "alertList", query: { org_identifier: to.query.org_identifier } });
    return;
  }
  routeGuard(to, from, next);
});

// `=== false`, not falsy: a cold load with `/config` still in flight must not bounce.
const alertCalibrationRouteGuard = withFeatureGate(
  "alertCalibration",
  (to: any, from: any, next: any) => {
    const zoConfig = store.state.zoConfig;
    if (isRuntimeOpenSource()) {
      next(featureLockedLocation("alertCalibration", to));
      return;
    }
    if (zoConfig?.alert_calibration_enabled === false && !isLicenseLocked("alerts")) {
      next({ name: "alertList", query: { org_identifier: to.query.org_identifier } });
      return;
    }
    routeGuard(to, from, next);
  },
);

// `=== false`, as for Downtimes: a cold load with `/config` still in flight must not bounce.
const profilesRouteGuard = (to: any, from: any, next: any) => {
  if (
    store.state.zoConfig?.profiling_enabled === false &&
    !isLicenseLocked("continuous_profiling")
  ) {
    next({ name: "home", query: { org_identifier: to.query.org_identifier } });
    return;
  }
  routeGuard(to, from, next);
};

// Only a hidden feature leaves; a user without Security read gets MainLayout's page-level lock, which names the grant.
const securityGuard = (to: any, from: any, next: any) => {
  // routeGuard reads the store through inject(), which only works before the guard's first await.
  routeGuard(to, from, (redirect?: any) => {
    if (redirect !== undefined) return next(redirect);
    const org = to.query.org_identifier || store.state.selectedOrganization?.identifier;
    const state = securityFeatureState(store.state.zoConfig?.features);
    if (state === "hidden") return next({ name: "home", query: { org_identifier: org } });
    // Waits for the messages and the access answer so the page mounts translated and knowing whether to lock.
    const loads: Promise<unknown>[] = [loadSecurityMessages()];
    if (state !== "locked" && org) loads.push(loadSecurityAccess(String(org)));
    Promise.allSettled(loads).finally(() => next());
  });
};

const ViewDashboard = () => import("@/views/Dashboards/ViewDashboard.vue");
const TvPlaylist = () => import("@/views/Dashboards/TvPlaylist.vue");
const AddPanel = () => import("@/views/Dashboards/addPanel/AddPanel.vue");
const StreamExplorer = () => import("@/views/StreamExplorer.vue");
const LogStream = () => import("@/views/LogStream.vue");
const Dashboards = () => import("@/views/Dashboards/Dashboards.vue");
const AlertList = () => import("@/components/alerts/AlertList.vue");
const AlertsDestinationList = () => import("@/components/alerts/AlertsDestinationList.vue");
const TemplateList = () => import("@/components/alerts/TemplateList.vue");
const AlertLibrary = () => import("@/views/AlertLibrary/AlertLibrary.vue");

const Functions = () => import("@/views/Functions.vue");
const FunctionList = () => import("@/components/functions/FunctionList.vue");
const ImportFunction = () => import("@/components/functions/ImportFunction.vue");
const EnrichmentTableList = () => import("@/components/functions/EnrichmentTableList.vue");
const RealUserMonitoring = () => import("@/views/RUM/RealUserMonitoring.vue");
const SessionViewer = () => import("@/views/RUM/SessionViewer.vue");
const ErrorViewer = () => import("@/views/RUM/ErrorViewer.vue");
const AppPerformance = () => import("@/views/RUM/AppPerformance.vue");
const AppErrors = () => import("@/views/RUM/AppErrors.vue");
const AppSessions = () => import("@/views/RUM/AppSessions.vue");
const AppAnalytics = () => import("@/views/RUM/AppAnalytics.vue");
const AnalyticsOverview = () => import("@/components/rum/productAnalytics/AnalyticsOverview.vue");
const AnalyticsFunnels = () => import("@/components/rum/productAnalytics/AnalyticsFunnels.vue");
const SavedFunnelsPage = () => import("@/components/rum/productAnalytics/SavedFunnelsPage.vue");
const AnalyticsPaths = () => import("@/components/rum/productAnalytics/AnalyticsPaths.vue");
const AnalyticsRetention = () => import("@/components/rum/productAnalytics/AnalyticsRetention.vue");
const NamedEventsListPage = () =>
  import("@/components/rum/productAnalytics/NamedEventsListPage.vue");
const NamedEventEditor = () => import("@/views/RUM/NamedEventEditor.vue");
const SourceMaps = () => import("@/views/RUM/SourceMaps.vue");
const ClickHeatmap = () => import("@/views/RUM/ClickHeatmap.vue");
const UploadSourceMaps = () => import("@/views/RUM/UploadSourceMaps.vue");

const ReportList = () => import("@/components/reports/ReportList.vue");
const CreateReport = () => import("@/components/reports/CreateReport.vue");

const PerformanceSummary = () => import("@/components/rum/performance/PerformanceSummary.vue");
const WebVitalsDashboard = () => import("@/components/rum/performance/WebVitalsDashboard.vue");
const ErrorsDashboard = () => import("@/components/rum/performance/ErrorsDashboard.vue");
const ApiDashboard = () => import("@/components/rum/performance/ApiDashboard.vue");
const PipelineEditor = () => import("@/components/pipeline/PipelineEditor.vue");
const PipelinesList = () => import("@/components/pipeline/PipelinesList.vue");

const ImportPipeline = () => import("@/components/pipeline/ImportPipeline.vue");

/** The old full view; it now opens the thread on Home at Full density. */
function assistantRoute() {
  return {
    path: "assistant/:chatId?",
    name: "assistant",
    redirect: (to: any) => {
      const chatId = typeof to.params.chatId === "string" ? to.params.chatId : null;
      // A named redirect inherits `to.params` unless told otherwise, and Home has no `chatId`.
      const home = fullThreadLocation(chatId, to.query) as RouteLocationNamedRaw;
      return { ...home, params: {} };
    },
  };
}

import useIngestionRoutes from "./useIngestionRoutes";
import useEnterpriseRoutes from "./useEnterpriseRoutes";
import useManagementRoutes from "./useManagementRoutes";
// Lazy, so a signed-in session does not download the sign-in form and its validation libraries.
const Login = () => import("@/views/Login.vue");

const Home = () => import("@/views/HomeView.vue");
const ImportDashboard = () => import("@/views/Dashboards/ImportDashboard.vue");
const About = () => import("@/views/About.vue");
const MemberSubscription = () => import("@/views/MemberSubscription.vue");
const Error404 = () => import("@/views/Error404.vue");
const ShortUrl = () => import("@/views/ShortUrl.vue");

const useRoutes = () => {
  const parentRoutes: any = [
    {
      path: "/login",
      name: "login",
      component: Login,
      meta: {
        titleKey: "login.login",
      },
    },
    {
      // A redirect record resolves before the auth guard runs, so the guard only ever sees /login.
      path: "/signup",
      redirect: (to: any) => ({ path: "/login", query: { ...to.query, mode: "signup" } }),
    },
    {
      path: "/logout",
      // vue-router drops a record with no component/children/redirect, which
      // made this deep link a 404 — the component never renders (the guard
      // hard-navigates first), it only keeps the record registrable.
      component: Login,
      beforeEnter(_to: any, _from: any, _next: any) {
        // Clear backend auth cookies before redirecting to login. The redirect
        // must run even if a clear throws, and must respect the app base —
        // a bare "/login" 404s when the app is served under /web/.
        try {
          // Only the menu's sign-out confirms discarding drafts, so a direct link or a retried navigation keeps them, as an expired session does.
          endSignedInSession(store, { keepDrafts: true });
        } finally {
          silenceUnloadPrompts();
          window.location.href = `${getPath()}login`;
        }
      },
    },
    {
      path: "/cb",
      name: "callback",
      component: Login,
      meta: {
        titleKey: "routeTitles.loginCallback",
      },
    },
    {
      // Outside MainLayout and the login redirect: anyone holding a public link can read it.
      path: "/ai/public/:token",
      name: "publicSharedChat",
      component: () => import("@/views/SharedChatView.vue"),
      props: (to: any) => ({ token: to.params.token, isPublic: true }),
      meta: {
        public: true,
        titleKey: "routeTitles.sharedChat",
      },
    },
    // The new-tab sign-in of `80` §2.3 lands here; it is authenticated, so a signed-out visit goes through login first.
    {
      path: "/close-tab",
      name: "closeTab",
      component: () => import("@/views/CloseTabView.vue"),
      meta: { titleKey: "assistant.closeTab.title" },
    },
    {
      path: "/slack/oauth/callback",
      name: "slackOAuthCallback",
      component: () => import("@/views/SlackOAuthCallback.vue"),
      meta: {
        titleKey: "routeTitles.slackOAuthCallback",
      },
    },
    {
      path: "/ai/toolsets/oauth/callback",
      name: "aiToolsetOAuthCallback",
      component: () => import("@/views/AiToolsetOAuthCallback.vue"),
      meta: {
        titleKey: "routeTitles.aiToolsetOAuthCallback",
      },
    },
    // The three Slack pages below need a session: signed out, the guard saves the URL and returns after login.
    {
      path: "/slack/link",
      name: "slackLink",
      component: () => import("@/views/SlackLink.vue"),
      meta: {
        titleKey: "routeTitles.slackLink",
      },
    },
    {
      path: "/slack/link/callback",
      name: "slackLinkCallback",
      component: () => import("@/views/SlackLinkCallback.vue"),
      meta: {
        titleKey: "routeTitles.slackLinkCallback",
      },
    },
    {
      path: "/slack/connect/callback",
      name: "slackConnectCallback",
      component: () => import("@/views/SlackConnectCallback.vue"),
      meta: {
        titleKey: "routeTitles.slackConnectCallback",
      },
    },
    // Signed out, the guard saves the consent URL and returns to it after login.
    {
      path: "/oauth/consent",
      name: "mcpOAuthConsent",
      component: () => import("@/views/McpOAuthConsent.vue"),
      meta: {
        titleKey: "routeTitles.mcpOAuthConsent",
      },
    },
    {
      path: "/oauth/error",
      name: "mcpOAuthError",
      component: () => import("@/views/McpOAuthError.vue"),
      meta: {
        public: true,
        titleKey: "routeTitles.mcpOAuthError",
      },
    },
    {
      path: "/public/dashboards/:slug",
      name: "publicDashboard",
      component: () => import("@/views/Dashboards/PublicDashboard.vue"),
      meta: {
        public: true,
        titleKey: "dashboard.header",
      },
    },
  ];

  const homeChildRoutes = [
    {
      path: "",
      name: "home",
      component: Home,
      meta: {
        keepAlive: true,
        titleKey: "menu.home",
        allowOnEmptyData: true,
      },
    },
    {
      path: "logs",
      name: "logs",
      component: Search,
      meta: {
        keepAlive: true,
        titleKey: "menu.search",
        prefetch: [() => import("@/plugins/logs/SearchResult.vue")],
        allowOnEmptyData: true,
        licenseFeatureFromStreamType: true,
      },
      beforeEnter(to: any, from: any, next: any) {
        // Back-compat: Search History / Scheduler used to be `?action=…` overlays
        // on /logs. Redirect old bookmarks / shared links to the standalone routes.
        const action = to.query?.action;
        if (action === "history") {
          next({ name: "searchHistory", query: { org_identifier: to.query?.org_identifier } });
          return;
        }
        if (action === "search_scheduler") {
          next({ name: "searchScheduler", query: { org_identifier: to.query?.org_identifier } });
          return;
        }
        routeGuard(to, from, next);
      },
    },
    {
      path: "logs/inspector",
      name: "searchJobInspector",
      component: SearchJobInspector,
      meta: {
        keepAlive: false,
        titleKey: "logs.searchJobInspector.title",
        licenseFeatureFromStreamType: true,
      },
      beforeEnter: withFeatureGate("searchInspector", routeGuard),
    },
    {
      // Standalone page (was a `?action=history` overlay on /logs). Not
      // enterprise-gated — available in OSS; the component itself shows an
      // "enable usage reporting" message when zoConfig.usage_enabled is off.
      path: "logs/search-history",
      name: "searchHistory",
      component: SearchHistory,
      meta: {
        keepAlive: false,
        titleKey: "search_history.title",
        licenseFeatureFromStreamType: true,
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      // Standalone page (was a `?action=search_scheduler` overlay on /logs).
      // Enterprise-only: the scheduled-search endpoints 403 in OSS, so a
      // hand-typed URL lands on the upgrade screen.
      path: "logs/search-scheduler",
      name: "searchScheduler",
      component: SearchSchedulersList,
      meta: {
        keepAlive: false,
        titleKey: "routeTitles.searchScheduler",
        licenseFeatureFromStreamType: true,
      },
      beforeEnter: withFeatureGate("scheduledSearch", routeGuard),
    },
    {
      // A link carrying the editor's params (a shared chart, a link from logs or an alert) opens in Visualize.
      path: "metrics",
      name: "metrics",
      component: AppMetricsExplorer,
      meta: {
        keepAlive: false,
        titleKey: "menu.metrics",
        allowOnEmptyData: true,
        licenseFeature: "metrics",
      },
      beforeEnter(to: any, from: any, next: any) {
        const overrides = hasMetricsOverrideParams(to.query);
        if (!overrides && !(hasMetricsEditorParams(to.query) && to.query.mode !== "visualize")) {
          return routeGuard(to, from, next);
        }
        let translated: Promise<void> | undefined;
        // routeGuard reads the store through inject(), which only works before the guard's first await.
        routeGuard(to, from, (redirect?: any) => {
          if (redirect !== undefined) return next(redirect);
          // Loaded on demand: the translation needs the panel defaults, which pull in the store.
          translated = (
            overrides
              ? import("@/composables/metrics/metricsUrlState").then((m) =>
                  m.legacyLinkToVisualizeQuery(to.query),
                )
              : Promise.resolve({ ...to.query, mode: "visualize" })
          ).then((query) => next({ name: "metrics", query, hash: to.hash, replace: true }));
        });
        return translated;
      },
    },
    ...["metrics/editor", "promql-builder"].map((path) => ({
      // Old editor and builder bookmarks; the `/metrics` guard turns any editor params into a Visualize chart.
      path,
      redirect: (to: any) => ({
        name: "metrics",
        query: { ...to.query, mode: "visualize" },
        hash: to.hash,
      }),
    })),
    {
      path: "traces",
      name: "traces",
      component: AppTraces,
      meta: {
        assistantPrefersFloating: (route: RouteLocationNormalizedLoaded) =>
          route.query.tab === "service-graph",
        keepAlive: true,
        titleKey: "menu.traces",
        allowOnEmptyData: true,
        licenseFeature: "traces",
      },
      beforeEnter(to: any, from: any, next: any) {
        const tab = supportedTraceTab(to.query?.tab);
        if (to.query?.tab !== tab || to.query?.search_mode !== undefined) {
          next({
            name: "traces",
            query: canonicalTraceQuery(to.query, tab),
            hash: to.hash,
            // Back and Forward already sit on the Traces entry, so it is rewritten in place. A link still
            // sits on the page it was followed from, and replacing there would erase that page.
            ...(String(window.history.state?.current ?? "").split(/[?#]/)[0] === to.path
              ? { replace: true }
              : {}),
          });
          return;
        }
        routeGuard(to, from, next);
      },
    },
    {
      path: "profiles",
      name: "profiles",
      component: AppProfiles,
      meta: {
        keepAlive: true,
        titleKey: "menu.profiles",
        licenseFeature: "continuous_profiling",
      },
      beforeEnter: profilesRouteGuard,
    },
    {
      path: "traces/service-graph",
      redirect: redirectToTraceTab("service-graph"),
    },
    {
      path: "traces/services",
      redirect: redirectToTraceTab("services-catalog"),
    },
    withLicenseFeature("db_monitoring", {
      path: "infra/databases",
      component: DbmShell,
      beforeEnter(to: any, from: any, next: any) {
        if (!dbMonitoringEnabled() && !isLicenseLocked("db_monitoring")) {
          next({ name: "traces", query: to.query });
          return;
        }
        routeGuard(to, from, next);
      },
      children: [
        {
          path: "",
          name: "dbmDatabases",
          component: DbmDatabasesPage,
          meta: {
            keepAlive: true,
            title: "Databases",
          },
        },
        {
          path: "metrics",
          name: "dbmMetrics",
          component: DbmMetricsPage,
          meta: {
            keepAlive: true,
            title: "Databases",
          },
        },
        {
          path: "queries",
          name: "dbmQueries",
          component: DbmQueriesPage,
          meta: {
            keepAlive: true,
            title: "Databases",
          },
        },
        {
          path: "samples",
          name: "dbmSamples",
          component: DbmSamplesPage,
          meta: {
            keepAlive: true,
            title: "Databases",
          },
        },
        {
          path: "activity",
          name: "dbmActivity",
          component: DbmActivityPage,
          meta: {
            keepAlive: true,
            title: "Databases",
          },
        },
        {
          path: "deadlocks",
          name: "dbmDeadlocks",
          component: DbmDeadlocksPage,
          beforeEnter: withFeatureGate("dbmInsights", routeGuard),
          meta: {
            keepAlive: true,
            title: "Databases",
          },
        },
        {
          // `blocking` rather than `blocked`: the URL names the phenomenon the
          // page is about, and both perspectives of it live on this one route.
          path: "blocking",
          name: "dbmBlocking",
          component: DbmBlockedQueriesPage,
          beforeEnter: withFeatureGate("dbmInsights", routeGuard),
          meta: {
            keepAlive: true,
            title: "Databases",
          },
        },
        {
          path: "table-health",
          name: "dbmTableHealth",
          component: DbmTableHealthPage,
          beforeEnter: withFeatureGate("dbmInsights", routeGuard),
          meta: {
            keepAlive: true,
            title: "Databases",
          },
        },
        {
          // The query id travels as a query param rather than a path segment:
          // it is opaque, can be long, and the page needs the rest of the scope
          // (stream, database, window) alongside it for the URL to be shareable
          // — which is the whole point of the incident-summary permalink.
          // `keepAlive` is deliberately off: a cached instance would show the
          // previous query's charts when arriving from a different span.
          path: "query",
          name: "dbmQueryDetail",
          component: DbmQueryDetailPage,
          meta: {
            title: "Query detail",
          },
        },
      ],
    }),
    {
      // Database Monitoring moved from `traces/databases` to `infra/databases`.
      // Every old link keeps working: the wildcard carries the tab segment
      // (`queries`, `deadlocks`, `table-health`, …) and the `query` object is
      // forwarded, so a permalink's scope filters and time range survive the
      // hop rather than dumping the reader on an unfiltered Databases tab.
      path: "traces/databases/:dbmPath(.*)*",
      redirect: (to: any) => ({
        path: `/infra/databases${to.params.dbmPath?.length ? `/${[to.params.dbmPath].flat().join("/")}` : ""}`,
        query: to.query,
      }),
    },
    // Ungated by design (detection changes page state, not route existence) and placed past the splice(13) hazard.
    {
      path: "infra/hosts",
      name: "infraHosts",
      component: () => import("@/views/Infrastructure/HostsPage.vue"),
      meta: { titleKey: "menu.hosts", licenseFeature: "host_monitoring" },
      beforeEnter: routeGuard,
    },
    {
      path: "infra/kubernetes",
      name: "infraKubernetes",
      component: () => import("@/views/Infrastructure/kubernetes2/KubernetesPage.vue"),
      meta: { titleKey: "menu.kubernetes", licenseFeature: "kubernetes_monitoring" },
      beforeEnter: routeGuard,
    },
    {
      // Not in the nav; the previous curated Kubernetes page stays reachable by URL only.
      path: "infra/kubernetes-2",
      name: "infraKubernetes2",
      component: () => import("@/views/Infrastructure/curated/CuratedPageView.vue"),
      props: { workload: "kubernetes" },
      meta: { titleKey: "menu.kubernetes2", licenseFeature: "kubernetes_monitoring" },
      beforeEnter: routeGuard,
    },
    {
      path: "traces/trace-details",
      name: "traceDetails",
      component: TraceDetails,
      props: { showAskAi: true },
      meta: {
        assistantPrefersFloating: true,
        titleKey: "routeTitles.traceDetails",
        licenseFeature: "traces",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "traces/session-details",
      name: "sessionDetails",
      component: SessionDetails,
      meta: {
        titleKey: "routeTitles.sessionDetails",
        licenseFeature: "traces",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      // Redirect the oldest Service Graph URL to the canonical in-page tab.
      path: "service-graph",
      redirect: redirectToTraceTab("service-graph"),
    },
    {
      name: "streamExplorer",
      path: "streams/stream-explore",
      component: StreamExplorer,
      props: true,
      meta: {
        titleKey: "routeTitles.streamExplorer",
        licenseFeatureFromStreamType: true,
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "streams",
      name: "logstreams",
      component: LogStream,
      meta: {
        titleKey: "menu.index",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "about",
      name: "about",
      component: About,
      meta: {
        keepAlive: true,
        titleKey: "menu.about",
      },
    },
    // The account menu's Connected apps entry shows in the same builds.
    ...(config.isEnterprise === "true" || config.isCloud === "true"
      ? [
          {
            path: "connected-apps",
            name: "connectedApps",
            component: () => import("@/views/ConnectedApps.vue"),
            meta: {
              titleKey: "routeTitles.connectedApps",
              allowOnEmptyData: true,
            },
            beforeEnter(to: any, from: any, next: any) {
              routeGuard(to, from, next);
            },
          },
        ]
      : []),
    {
      // Locked license entries land here; an OSS build hides them, so a stale link 404s.
      path: "feature-locked/:feature",
      name: "featureLocked",
      component: () => import("@/components/common/FeatureLocked.vue"),
      meta: {
        titleKey: "featureLock.routeTitle",
        allowOnEmptyData: true,
      },
      beforeEnter(to: any, from: any, next: any) {
        if (isOssBuild()) next(notFoundLocation(to));
        else routeGuard(to, from, next);
      },
    },
    {
      path: "dashboards",
      name: "dashboards",
      component: Dashboards,
      meta: {
        keepAlive: false,
        titleKey: "menu.dashboard",
        titleKeyByFolder: { [PUBLIC_LINKS_FOLDER_ID]: "dashboard.publicLinks.pageTitle" },
        allowOnEmptyData: true,
        licenseFeature: "dashboards",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "/dashboards/view",
      name: "viewDashboard",
      component: ViewDashboard,
      props: true,
      meta: {
        assistantPrefersFloating: true,
        titleKey: "routeTitles.viewDashboard",
        accessScopeQuery: ["dashboard"],
        licenseFeature: "dashboards",
      },
      beforeEnter(to: any, from: any, next: any) {
        // A playlist link to the dashboard view is played by the TV player, except its own page fallback.
        const query = to.query ?? {};
        const playlist = isPlaylistPage(query) ? null : parsePlaylistQuery(query);
        if (playlist) {
          next({ path: PLAYLIST_TV_PATH, query: buildPlaylistQuery(playlist), replace: true });
          return;
        }
        // On entry the view's own URL sync cancels its folder redirect, so entry is checked here.
        const needsFolder = !query.folder && !isPlaylistPage(query);
        routeGuard(to, from, (target?: unknown) => {
          if (target !== undefined || !needsFolder) return next(target);
          toast({ variant: "error", message: gt("dashboard.viewDashboard.failedToLoadDashboard") });
          next({
            path: "/dashboards",
            query: {
              org_identifier: query.org_identifier ?? store.state.selectedOrganization?.identifier,
              folder: "default",
            },
            replace: true,
          });
        });
      },
    },
    {
      path: "/dashboards/tv",
      name: "dashboardTvPlaylist",
      component: TvPlaylist,
      meta: {
        titleKey: "routeTitles.dashboardTvPlaylist",
        licenseFeature: "dashboards",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "/dashboards/import",
      name: "importDashboard",
      component: ImportDashboard,
      props: true,
      meta: {
        titleKey: "dashboard.importDashboard",
        licenseFeature: "dashboards",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      // The public links list lives in the dashboards folder rail; old links land on that entry.
      path: "/dashboards/public-links",
      name: "publicDashboardLinks",
      redirect: (to: any) => ({
        name: "dashboards",
        query: {
          org_identifier: to.query.org_identifier,
          ...(publicDashboardsEnabled() || isLicenseLocked("dashboards")
            ? { folder: PUBLIC_LINKS_FOLDER_ID }
            : {}),
        },
      }),
    },
    {
      path: "/dashboards/add_panel",
      name: "addPanel",
      component: AddPanel,
      props: true,
      meta: {
        assistantPrefersFloating: true,
        titleKey: "panel.addPanel",
        accessScopeQuery: ["dashboard"],
        licenseFeature: "dashboards",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "member_subscription",
      name: "member_subscription",
      component: MemberSubscription,
      meta: {
        keepAlive: true,
        titleKey: "billing.memberSubscription.title",
      },
      beforeEnter(to: any, from: any, next: any) {
        if (config.isCloud !== "true") {
          next("/");
          return;
        }
        routeGuard(to, from, next);
      },
    },
    ...useManagementRoutes(),
    {
      path: "pipeline",
      name: "pipeline",
      component: Functions,
      meta: {
        titleKey: "pipeline.pipelineLabel",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
      children: [
        {
          path: "functions",
          name: "functionList",
          component: FunctionList,
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "functions/import",
          name: "importFunction",
          component: ImportFunction,
          meta: {
            titleKey: "function.import.title",
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "enrichment-tables",
          name: "enrichmentTables",
          component: EnrichmentTableList,
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        withLicenseFeature("pipelines", {
          path: "pipelines",
          name: "pipelines",
          component: PipelinesList,
          meta: {
            accessResource: "pipelines",
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
          children: [
            {
              path: "edit",
              name: "pipelineEditor",
              component: PipelineEditor,
              meta: { accessScopeQuery: ["id"] },
              beforeEnter(to: any, from: any, next: any) {
                routeGuard(to, from, next);
              },
            },
            {
              path: "add",
              name: "createPipeline",
              component: PipelineEditor,
              beforeEnter(to: any, from: any, next: any) {
                routeGuard(to, from, next);
              },
            },
            {
              path: "import",
              name: "importPipeline",
              component: ImportPipeline,
              beforeEnter(to: any, from: any, next: any) {
                routeGuard(to, from, next);
              },
            },
            {
              path: "history",
              name: "pipelineHistory",
              component: () => import("@/components/pipelines/PipelineHistory.vue"),
              meta: {
                titleKey: "pipeline.history",
              },
              beforeEnter(to: any, from: any, next: any) {
                routeGuard(to, from, next);
              },
            },
            {
              path: "backfill",
              name: "pipelineBackfill",
              component: () => import("@/components/pipelines/BackfillJobsList.vue"),
              meta: {
                titleKey: "routeTitles.pipelineBackfillJobs",
              },
              beforeEnter: withFeatureGate("pipelineBackfill", routeGuard),
            },
          ],
        }),
      ],
    },
    {
      path: "slos",
      name: "sloList",
      component: () => import("@/views/slos/SloList.vue"),
      meta: {
        titleKey: "menu.slos",
        licenseFeature: "anomaly_detection",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      // Literal segments before the {slo_id} catch-all, matching the router's
      // ordering rule.
      path: "slos/add",
      name: "addSlo",
      component: () => import("@/views/slos/AddSlo.vue"),
      meta: {
        titleKey: "slos.newTitle",
        licenseFeature: "anomaly_detection",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "slos/import",
      name: "importSlo",
      component: () => import("@/views/slos/ImportSlo.vue"),
      meta: {
        titleKey: "slos.import.title",
        licenseFeature: "anomaly_detection",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "slos/edit/:slo_id",
      name: "editSlo",
      component: () => import("@/views/slos/AddSlo.vue"),
      meta: {
        titleKey: "slos.editTitle",
        licenseFeature: "anomaly_detection",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "slos/:slo_id",
      name: "sloDetail",
      component: () => import("@/views/slos/SloDetail.vue"),
      meta: {
        titleKey: "routeTitles.sloDetail",
        licenseFeature: "anomaly_detection",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "alerts",
      name: "alertList",
      component: AlertList,
      meta: {
        titleKey: "menu.alerts",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      // Old Firing bookmarks land on the same rows: the list's Firing tile across every folder.
      path: "alerts/firing",
      redirect: (to: any) =>
        // A bookmark naming one alert opens that alert's page, where its firing detail lives.
        typeof to.query.alert === "string" && to.query.alert
          ? {
              name: "alertDetail",
              params: { alert_id: to.query.alert },
              query: { org_identifier: to.query.org_identifier },
            }
          : {
              name: "alertList",
              query: { ...to.query, state: "firing", all_folders: ALERT_LIST_ALL_FOLDERS },
            },
    },
    {
      // Notification destinations and templates: alerting configuration, so
      // they moved out of /settings (which wrapped them in the Settings shell)
      // and into the Reliability rail group.
      //
      // Top-level and FLAT, not under /alerts: they are siblings of Alerts, not
      // sub-pages of it. Nesting them made the URL claim otherwise, and the rail
      // believed it — /alerts/destinations lit up Alerts as well, because that
      // is exactly how a real drill-down like /alerts/detail/:id behaves. Every
      // other Reliability section is top-level too (/alerts, /slos, /incidents).
      //
      // The route NAMES are unchanged — every call site navigates by name — and
      // the old /settings/* paths still redirect here for existing bookmarks.
      path: "alert-destinations",
      name: "alertDestinations",
      component: AlertsDestinationList,
      meta: {
        titleKey: "alert_destinations.header",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "alert-templates",
      name: "alertTemplates",
      component: TemplateList,
      meta: {
        titleKey: "alert_templates.header",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      // The curated alert catalog — a sibling of Alerts for the same reason
      // Destinations and Templates are: flat, so the rail lights exactly one
      // entry. The four pages present as peer tabs (AlertSectionTabs), which is
      // presentation only and does not imply nesting.
      path: "alert-library",
      name: "alertLibrary",
      component: AlertLibrary,
      meta: {
        titleKey: "alert_library.header",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      // Alert Sources feeds Incidents (correlation, resolve lifecycle) — same
      // Reliability workflow as Alerts/SLOs/Incidents/Destinations/Templates
      // above, so it's flat and top-level for the same reason those are.
      // Moved out of /settings/alert_sources, which redirects here.
      //
      // Enterprise/cloud-only (unlike destinations/templates): the route stays
      // registered, but OSS builds land on not-found.
      path: "alert-sources",
      name: "alertSources",
      component: () => import("@/components/alerts/ExternalAlertSourcesList.vue"),
      meta: {
        titleKey: "alert_sources.header",
        licenseFeature: "incidents",
      },
      beforeEnter: withFeatureGate("incidents", runtimeOssGuard("incidents")),
    },
    {
      path: "alert-calibration",
      name: "alertCalibration",
      component: () => import("@/components/alert_calibration/AlertCalibrationDashboard.vue"),
      meta: { titleKey: "menu.alertCalibration", licenseFeature: "alerts" },
      beforeEnter: alertCalibrationRouteGuard,
    },
    {
      path: "alert-calibration/runs",
      name: "alertCalibrationRuns",
      component: () => import("@/components/alert_calibration/AlertCalibrationDigests.vue"),
      meta: { titleKey: "menu.alertCalibration", licenseFeature: "alerts" },
      beforeEnter: alertCalibrationRouteGuard,
    },
    {
      path: "alert-calibration/settings",
      name: "alertCalibrationSettings",
      component: () => import("@/components/alert_calibration/AlertCalibrationSettings.vue"),
      meta: { titleKey: "menu.alertCalibration", licenseFeature: "alerts" },
      beforeEnter: alertCalibrationRouteGuard,
    },
    {
      path: "alert-calibration/digests/:windowStart/:windowEnd",
      name: "alertCalibrationDigest",
      component: () => import("@/components/alert_calibration/AlertCalibrationDigestDetail.vue"),
      props: true,
      meta: { titleKey: "menu.alertCalibration", licenseFeature: "alerts" },
      beforeEnter: alertCalibrationRouteGuard,
    },
    {
      path: "downtimes",
      name: "downtimes",
      component: () => import("@/components/alerts/downtimes/DowntimeList.vue"),
      meta: {
        titleKey: "menu.downtimes",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        downtimesRouteGuard(to, from, next);
      },
    },
    {
      // Literal segments before the :id catch-all.
      path: "downtimes/add",
      name: "addDowntime",
      component: () => import("@/components/alerts/downtimes/AddDowntime.vue"),
      meta: {
        titleKey: "alerts.downtimes.newTitle",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        downtimesRouteGuard(to, from, next);
      },
    },
    {
      path: "downtimes/:id/edit",
      name: "editDowntime",
      component: () => import("@/components/alerts/downtimes/AddDowntime.vue"),
      meta: {
        titleKey: "alerts.downtimes.editTitle",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        downtimesRouteGuard(to, from, next);
      },
    },
    {
      path: "downtimes/:id",
      name: "downtimeDetail",
      component: () => import("@/components/alerts/downtimes/DowntimeDetail.vue"),
      meta: {
        titleKey: "alerts.downtimes.detailTitle",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        downtimesRouteGuard(to, from, next);
      },
    },
    {
      // Alert status page. Replaces the row-click side panel, and is where a
      // multi-alert's per-group state lives (alerts_2.md §5.4).
      path: "alerts/detail/:alert_id",
      name: "alertDetail",
      component: () => import("@/views/alerts/AlertDetail.vue"),
      meta: {
        titleKey: "routeTitles.alertDetail",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "alerts/add",
      name: "addAlert",
      component: () => import("@/views/AddAlertView.vue"),
      meta: {
        titleKey: "alerts.addAlertMode",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      // Editing used to be a query on the LIST route (`?action=update`), which
      // meant mounting the whole list, fetching every alert, then fetching the
      // one being edited — the user watched the list render before the editor
      // replaced it. A route of its own goes straight to the form, mirroring
      // editAnomalyDetection below.
      path: "alerts/edit/:alert_id",
      name: "editAlert",
      component: () => import("@/views/AddAlertView.vue"),
      meta: {
        titleKey: "routeTitles.editAlert",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "alerts/anomaly/add",
      name: "addAnomalyDetection",
      component: () => import("@/views/AddAlertView.vue"),
      meta: {
        titleKey: "alerts.addAnomalyMode",
        licenseFeature: "anomaly_detection",
      },
      beforeEnter: withFeatureGate("anomalyDetection", runtimeOssGuard("anomalyDetection")),
    },
    {
      path: "alerts/anomaly/edit/:anomaly_id",
      name: "editAnomalyDetection",
      component: () => import("@/views/AddAlertView.vue"),
      meta: {
        titleKey: "alerts.editAnomalyMode",
        licenseFeature: "anomaly_detection",
      },
      beforeEnter: withFeatureGate("anomalyDetection", runtimeOssGuard("anomalyDetection")),
    },
    {
      path: "alerts/history",
      name: "alertHistory",
      component: () => import("@/components/alerts/AlertHistory.vue"),
      meta: {
        titleKey: "alerts.history",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "alerts/insights",
      name: "alertInsights",
      component: () => import("@/components/alerts/AlertInsights.vue"),
      meta: {
        titleKey: "alerts.insights.title",
        licenseFeature: "alerts",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "alerts/import-semantic-groups",
      name: "importSemanticGroups",
      component: () => import("@/components/alerts/ImportSemanticGroups.vue"),
      meta: {
        titleKey: "correlation.importSemanticGroups.title",
        licenseFeature: "alerts",
      },
      beforeEnter: withFeatureGate("semanticGroups", runtimeOssGuard("semanticGroups")),
    },
    {
      path: "ai/shared/:token",
      name: "sharedChat",
      component: () => import("@/views/SharedChatView.vue"),
      props: (to: any) => ({ token: to.params.token }),
      meta: {
        titleKey: "routeTitles.sharedChat",
        navLink: "/",
      },
      beforeEnter: withFeatureGate("aiAssistant", (to: any, from: any, next: any) => next()),
    },
    {
      path: "short/:id",
      name: "shortUrl",
      component: ShortUrl,
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
      props: true,
    },
    withLicenseFeature("rum", {
      path: "rum",
      name: "RUM",
      component: RealUserMonitoring,
      meta: {
        titleKey: "rum.title",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
      children: [
        {
          path: "sessions",
          name: "Sessions",
          component: AppSessions,
          meta: {
            keepAlive: true,
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "sessions/view/:id",
          name: "SessionViewer",
          component: SessionViewer,
          props: true,
          meta: {
            keepAlive: false,
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "errors",
          name: "ErrorTracking",
          component: AppErrors,
          meta: {
            keepAlive: true,
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "errors/view/:id",
          name: "ErrorViewer",
          component: ErrorViewer,
          props: true,
          meta: {
            keepAlive: true,
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "heatmaps",
          redirect: (to: any) => redirectHeatmaps(to),
        },
        {
          path: "source-maps",
          name: "SourceMaps",
          component: SourceMaps,
          meta: {
            keepAlive: true,
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "upload-source-maps",
          name: "UploadSourceMaps",
          component: UploadSourceMaps,
          meta: {
            keepAlive: false,
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "performance",
          name: "RumPerformance",
          component: AppPerformance,
          props: true,
          meta: {
            keepAlive: true,
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
          children: [
            {
              path: "overview",
              name: "rumPerformanceSummary",
              component: PerformanceSummary,
              beforeEnter(to: any, from: any, next: any) {
                routeGuard(to, from, next);
              },
            },
            {
              path: "web-vitals",
              name: "rumPerformanceWebVitals",
              component: WebVitalsDashboard,
              beforeEnter(to: any, from: any, next: any) {
                routeGuard(to, from, next);
              },
            },
            {
              path: "errors",
              name: "rumPerformanceErrors",
              component: ErrorsDashboard,
              beforeEnter(to: any, from: any, next: any) {
                routeGuard(to, from, next);
              },
            },
            {
              path: "apis",
              name: "rumPerformanceApis",
              component: ApiDashboard,
              beforeEnter(to: any, from: any, next: any) {
                routeGuard(to, from, next);
              },
            },
          ],
        },
      ],
    }),
    withLicenseFeature("product_analytics", {
      path: "product-analytics",
      name: PA_ROUTES.shell,
      component: AppAnalytics,
      meta: {
        titleKey: "menu.productAnalytics",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
      children: [
        {
          path: "overview",
          name: PA_ROUTES.overview,
          component: AnalyticsOverview,
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "funnels",
          name: PA_ROUTES.funnels,
          component: SavedFunnelsPage,
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "funnels/build",
          name: PA_ROUTES.funnelBuilder,
          component: AnalyticsFunnels,
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "paths",
          name: PA_ROUTES.paths,
          component: AnalyticsPaths,
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "heatmaps",
          name: PA_ROUTES.heatmaps,
          component: ClickHeatmap,
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "retention",
          name: PA_ROUTES.retention,
          component: AnalyticsRetention,
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "events",
          name: PA_ROUTES.events,
          component: NamedEventsListPage,
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
      ],
    }),
    // Siblings of the shell, not children, so the editor renders without its sub-tab strip.
    {
      path: "product-analytics/events/new",
      name: PA_ROUTES.eventNew,
      component: NamedEventEditor,
      meta: {
        titleKey: "rum.analytics.events.createTitle",
        licenseFeature: "product_analytics",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    {
      path: "product-analytics/events/:id/edit",
      name: PA_ROUTES.eventEdit,
      component: NamedEventEditor,
      props: true,
      meta: {
        titleKey: "rum.analytics.events.editTitle",
        licenseFeature: "product_analytics",
      },
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
    },
    ...useIngestionRoutes(),
    ...useEnterpriseRoutes(),

    ...(config.isEnterprise == "true"
      ? [
          // MenuLink.isActive prefix-matches, so bare /security must not render Overview itself.
          {
            path: "security",
            redirect: "security/overview",
          },
          ...[
            {
              path: "security/overview",
              name: "securityOverview",
              component: () => import("@/views/Security/SecurityOverview.vue"),
              meta: { title: "Security Overview" },
            },
            {
              path: "security/events",
              name: "securityEvents",
              component: () => import("@/views/Security/SecurityEvents.vue"),
              meta: { title: "Security Events" },
            },
            {
              path: "security/detections",
              name: "securityDetections",
              component: () => import("@/views/Security/SecurityDetections.vue"),
              meta: { title: "Security Detections" },
            },
            {
              path: "security/alerts",
              name: "securityAlerts",
              component: () => import("@/views/Security/SecurityAlerts.vue"),
              meta: { title: "Security Alerts" },
            },
            {
              path: "security/cases",
              name: "securityCases",
              component: () => import("@/views/Security/SecurityCases.vue"),
              meta: { title: "Security Cases" },
            },
            {
              path: "security/entities",
              name: "securityEntities",
              component: () => import("@/views/Security/SecurityEntities.vue"),
              meta: { title: "Security Entities" },
            },
            {
              path: "security/intel",
              name: "securityIntel",
              component: () => import("@/views/Security/SecurityIntel.vue"),
              meta: { title: "Threat Intel" },
            },
            {
              path: "security/ueba",
              name: "securityUEBA",
              component: () => import("@/views/Security/SecurityUEBA.vue"),
              meta: { title: "UEBA" },
            },
            {
              path: "security/mitre",
              name: "securityMitre",
              component: () => import("@/views/Security/SecurityMitre.vue"),
              meta: { title: "MITRE ATT&CK" },
            },
            {
              path: "security/sources",
              name: "securitySources",
              component: () => import("@/views/Security/SecuritySources.vue"),
              meta: { title: "Data Sources" },
            },
            {
              path: "security/content",
              name: "securityContent",
              component: () => import("@/views/Security/SecurityContent.vue"),
              meta: { title: "Content" },
            },
          ].map((route) =>
            withLicenseFeature("security", { ...route, beforeEnter: securityGuard }),
          ),
        ]
      : []),

    assistantRoute(),
    {
      path: "/:catchAll(.*)*",
      name: "notFound",
      component: Error404,
      props: { fullPage: true },
      meta: {
        keepAlive: true,
        titleKey: "routeTitles.notFound",
      },
    },
  ];

  if (config.isCloud === "false") {
    homeChildRoutes.splice(
      13,
      0,
      {
        path: "/reports",
        name: "reports",
        component: ReportList,
        props: true,
        meta: {
          titleKey: "menu.report",
          licenseFeature: "reports",
        },
        beforeEnter(to: any, from: any, next: any) {
          routeGuard(to, from, next);
        },
      },
      {
        path: "/reports/detail/:report_id",
        name: "reportDetail",
        component: () => import("@/views/reports/ReportDetail.vue"),
        props: true,
        meta: {
          titleKey: "routeTitles.reportDetail",
          licenseFeature: "reports",
        },
        beforeEnter(to: any, from: any, next: any) {
          routeGuard(to, from, next);
        },
      },
      {
        path: "/reports/create",
        name: "createReport",
        component: CreateReport,
        props: true,
        meta: {
          titleKey: "routeTitles.createReport",
          licenseFeature: "reports",
        },
        beforeEnter(to: any, from: any, next: any) {
          routeGuard(to, from, next);
        },
      },
    );
  }

  return { parentRoutes, homeChildRoutes };
};

export default useRoutes;
