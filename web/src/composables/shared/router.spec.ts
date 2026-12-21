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

import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";
import { createMemoryHistory, createRouter, type RouteRecordRaw } from "vue-router";
import useRoutes from "./router";
import { threadHost } from "@/composables/assistant/fullThreadRoute";
import Login from "@/views/Login.vue";
import store from "@/stores";
import { routeGuard } from "@/utils/zincutils";
import { loadSecurityAccess } from "@/composables/security/useSecurityAccess";
import { isPaywalledDestination, shouldPaywallRoute } from "@/utils/auth";
import { PA_ROUTES } from "@/utils/rum/productAnalyticsRoutes";
import config from "@/aws-exports";
import enLocale from "@/locales/languages/en-US.json";
import i18n from "@/locales";
import { ref } from "vue";
import { PUBLIC_LINKS_FOLDER_ID } from "@/utils/dashboard/pseudoFolders";

const assistantGate = ref("available");

vi.mock("@/composables/assistant", () => ({
  useAssistantCapability: () => ({ gate: assistantGate }),
}));
vi.mock("@/views/AssistantView.vue", () => ({ default: { name: "AssistantView" } }));

// Routes store an i18n KEY in `meta.titleKey` (src/router/index.ts translates it
// per navigation), so assert the English copy the key still resolves to — a typo'd
// or removed key resolves to undefined and fails.
const enTitle = (titleKey: string) =>
  titleKey.split(".").reduce<any>((node, part) => node?.[part], enLocale);

// ---------------------------------------------------------------------------
// Config mock — mutable so individual tests can change isCloud / isEnterprise
// ---------------------------------------------------------------------------
vi.mock("@/aws-exports", () => ({
  default: {
    isCloud: "false",
    isEnterprise: "false",
  },
}));

// ---------------------------------------------------------------------------
// Utility mocks
// ---------------------------------------------------------------------------
// `router.ts` imports the store singleton (the Database Monitoring gate reads
// `zoConfig` outside a component, where `useStore()` cannot reach), and
// `stores/index.ts` calls these at module scope to seed its initial state. A
// mock missing them throws on import and takes the whole suite down with it,
// so every export the store touches is stubbed here.
vi.mock("@/utils/zincutils", () => ({
  routeGuard: vi.fn((to: any, from: any, next: any) => next()),
  useLocalUserInfo: vi.fn(),
  useLocalCurrentUser: vi.fn(),
  // The three `stores/index.ts` calls at module scope to seed its state.
  useLocalOrganization: vi.fn(),
  useLocalTimezone: vi.fn(),
  invalidateLoginData: vi.fn(),
  getPath: vi.fn(() => "/"),
}));

vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast: vi.fn(),
}));

vi.mock("@/composables/security/useSecurityAccess", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/security/useSecurityAccess")>()),
  loadSecurityAccess: vi.fn(async () => ({ read: true, triage: true, admin: true })),
}));

// ---------------------------------------------------------------------------
// Static view / component mocks
// ---------------------------------------------------------------------------
vi.mock("@/views/HomeView.vue", () => ({ default: { name: "HomeView" } }));
vi.mock("@/views/Login.vue", () => ({ default: { name: "Login" } }));
vi.mock("@/views/About.vue", () => ({ default: { name: "About" } }));
vi.mock("@/views/MemberSubscription.vue", () => ({ default: { name: "MemberSubscription" } }));
vi.mock("@/views/Error404.vue", () => ({ default: { name: "Error404" } }));
vi.mock("@/views/ShortUrl.vue", () => ({ default: { name: "ShortUrl" } }));
vi.mock("@/views/Dashboards/ImportDashboard.vue", () => ({ default: { name: "ImportDashboard" } }));
vi.mock("@/views/Functions.vue", () => ({ default: { name: "Functions" } }));
vi.mock("@/views/LogStream.vue", () => ({ default: { name: "LogStream" } }));
vi.mock("@/views/StreamExplorer.vue", () => ({ default: { name: "StreamExplorer" } }));

// ---------------------------------------------------------------------------
// Dynamic component mocks
// ---------------------------------------------------------------------------
vi.mock("@/plugins/logs/Index.vue", () => ({ default: { name: "Search" } }));
vi.mock("@/plugins/logs/SearchJobInspector.vue", () => ({
  default: { name: "SearchJobInspector" },
}));
vi.mock("@/plugins/traces/Index.vue", () => ({ default: { name: "AppTraces" } }));
vi.mock("@/plugins/traces/TraceDetails.vue", () => ({ default: { name: "TraceDetails" } }));
// The translation itself is covered in metricsUrlState.spec; here only its hand-off.
vi.mock("@/composables/metrics/metricsUrlState", () => ({
  legacyLinkToVisualizeQuery: vi.fn((query: any) => ({ translated: Object.keys(query).join(",") })),
}));
vi.mock("@/views/Dashboards/ViewDashboard.vue", () => ({ default: { name: "ViewDashboard" } }));
vi.mock("@/views/Dashboards/addPanel/AddPanel.vue", () => ({ default: { name: "AddPanel" } }));
vi.mock("@/views/Dashboards/Dashboards.vue", () => ({ default: { name: "Dashboards" } }));
vi.mock("@/components/alerts/AlertList.vue", () => ({ default: { name: "AlertList" } }));
vi.mock("@/components/settings/index.vue", () => ({ default: { name: "Settings" } }));
vi.mock("@/components/functions/FunctionList.vue", () => ({ default: { name: "FunctionList" } }));
vi.mock("@/components/functions/AssociatedStreamFunction.vue", () => ({
  default: { name: "AssociatedStreamFunction" },
}));
vi.mock("@/components/functions/EnrichmentTableList.vue", () => ({
  default: { name: "EnrichmentTableList" },
}));
vi.mock("@/views/RUM/RealUserMonitoring.vue", () => ({ default: { name: "RealUserMonitoring" } }));
vi.mock("@/views/RUM/SessionViewer.vue", () => ({ default: { name: "SessionViewer" } }));
vi.mock("@/views/RUM/ErrorViewer.vue", () => ({ default: { name: "ErrorViewer" } }));
vi.mock("@/views/RUM/AppPerformance.vue", () => ({ default: { name: "AppPerformance" } }));
vi.mock("@/views/RUM/AppErrors.vue", () => ({ default: { name: "AppErrors" } }));
vi.mock("@/views/RUM/AppSessions.vue", () => ({ default: { name: "AppSessions" } }));
vi.mock("@/views/RUM/AppAnalytics.vue", () => ({ default: { name: "AppAnalytics" } }));
vi.mock("@/views/RUM/NamedEventEditor.vue", () => ({ default: { name: "NamedEventEditor" } }));
vi.mock("@/components/rum/productAnalytics/AnalyticsOverview.vue", () => ({
  default: { name: "AnalyticsOverview" },
}));
vi.mock("@/components/rum/productAnalytics/AnalyticsFunnels.vue", () => ({
  default: { name: "AnalyticsFunnels" },
}));
vi.mock("@/components/rum/productAnalytics/SavedFunnelsPage.vue", async () => ({
  default: {
    name: "SavedFunnelsPage",
    beforeRouteEnter: (await import("@/utils/rum/funnelLinks")).forwardFunnelLink,
  },
}));
vi.mock("@/components/rum/productAnalytics/AnalyticsPaths.vue", () => ({
  default: { name: "AnalyticsPaths" },
}));
vi.mock("@/components/rum/productAnalytics/AnalyticsRetention.vue", () => ({
  default: { name: "AnalyticsRetention" },
}));
vi.mock("@/components/rum/productAnalytics/NamedEventsListPage.vue", () => ({
  default: { name: "NamedEventsListPage" },
}));
vi.mock("@/components/reports/ReportList.vue", () => ({ default: { name: "ReportList" } }));
vi.mock("@/components/reports/CreateReport.vue", () => ({ default: { name: "CreateReport" } }));
vi.mock("@/components/rum/performance/PerformanceSummary.vue", () => ({
  default: { name: "PerformanceSummary" },
}));
vi.mock("@/components/rum/performance/WebVitalsDashboard.vue", () => ({
  default: { name: "WebVitalsDashboard" },
}));
vi.mock("@/components/rum/performance/ErrorsDashboard.vue", () => ({
  default: { name: "ErrorsDashboard" },
}));
vi.mock("@/components/rum/performance/ApiDashboard.vue", () => ({
  default: { name: "ApiDashboard" },
}));
vi.mock("@/components/pipeline/PipelineEditor.vue", () => ({
  default: { name: "PipelineEditor" },
}));
vi.mock("@/components/pipeline/PipelinesList.vue", () => ({ default: { name: "PipelinesList" } }));
vi.mock("@/components/pipeline/ImportPipeline.vue", () => ({
  default: { name: "ImportPipeline" },
}));
vi.mock("@/views/AddAlertView.vue", () => ({ default: { name: "AddAlertView" } }));
vi.mock("@/components/alerts/AlertHistory.vue", () => ({ default: { name: "AlertHistory" } }));
vi.mock("@/components/alerts/AlertInsights.vue", () => ({ default: { name: "AlertInsights" } }));
vi.mock("@/components/alerts/ImportSemanticGroups.vue", () => ({
  default: { name: "ImportSemanticGroups" },
}));
vi.mock("@/components/pipelines/PipelineHistory.vue", () => ({
  default: { name: "PipelineHistory" },
}));
vi.mock("@/components/pipelines/BackfillJobsList.vue", () => ({
  default: { name: "BackfillJobsList" },
}));

// ---------------------------------------------------------------------------
// Sub-composable mocks — return empty arrays so counts are deterministic
// ---------------------------------------------------------------------------
vi.mock("./useIngestionRoutes", () => ({
  default: vi.fn(() => [
    { path: "ingestion", name: "ingestion", component: () => Promise.resolve({}) },
  ]),
}));

vi.mock("./useEnterpriseRoutes", () => ({
  default: vi.fn(() => [
    { path: "iam", name: "iam", component: () => Promise.resolve({}), children: [] },
  ]),
}));

vi.mock("./useManagementRoutes", () => ({
  default: vi.fn(() => [
    { path: "settings", name: "settings", component: () => Promise.resolve({}), children: [] },
  ]),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Find a route by name in a flat or nested list. */
function findRoute(routes: any[], name: string): any | undefined {
  for (const route of routes) {
    if (route.name === name) return route;
    if (route.children) {
      const found = findRoute(route.children, name);
      if (found) return found;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("useRoutes (router.ts)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    config.isCloud = "false";
    config.isEnterprise = "false";
    store.state.zoConfig = {};
  });

  // =========================================================================
  // 1. Basic Functionality
  // =========================================================================
  describe("explorer lock pages", () => {
    it.each(["logs", "metrics", "traces"])(
      "%s has no page layout of its own, so a locked feature swaps the page for the lock message",
      (name) => {
        const route = useRoutes().homeChildRoutes.find((r: { name?: string }) => r.name === name);
        expect(route?.meta?.lockReplacesPage).toBe(true);
      },
    );
  });

  describe("Basic Functionality", () => {
    it("should be a function", () => {
      expect(typeof useRoutes).toBe("function");
    });

    it("should not require parameters", () => {
      expect(useRoutes.length).toBe(0);
    });

    it("should return an object", () => {
      const result = useRoutes();
      expect(typeof result).toBe("object");
      expect(result).not.toBeNull();
    });

    it("should return parentRoutes as an array", () => {
      const { parentRoutes } = useRoutes();
      expect(Array.isArray(parentRoutes)).toBe(true);
    });

    it("should return homeChildRoutes as an array", () => {
      const { homeChildRoutes } = useRoutes();
      expect(Array.isArray(homeChildRoutes)).toBe(true);
    });

    it("should return non-empty parentRoutes", () => {
      const { parentRoutes } = useRoutes();
      expect(parentRoutes.length).toBeGreaterThan(0);
    });

    it("should return non-empty homeChildRoutes", () => {
      const { homeChildRoutes } = useRoutes();
      expect(homeChildRoutes.length).toBeGreaterThan(0);
    });

    it("should return consistent structure on multiple calls", () => {
      const result1 = useRoutes();
      const result2 = useRoutes();
      expect(result1.parentRoutes.length).toBe(result2.parentRoutes.length);
      expect(result1.homeChildRoutes.map((r: any) => r.name || r.path)).toEqual(
        result2.homeChildRoutes.map((r: any) => r.name || r.path),
      );
    });
  });

  // =========================================================================
  // 2. parentRoutes — /login
  // =========================================================================
  describe("parentRoutes — /login", () => {
    it("should include /login route", () => {
      const { parentRoutes } = useRoutes();
      const loginRoute = parentRoutes.find((r: any) => r.path === "/login");
      expect(loginRoute).toBeDefined();
    });

    it("should name the /login route so RUM gets a stable view name", () => {
      const { parentRoutes } = useRoutes();
      const loginRoute = parentRoutes.find((r: any) => r.path === "/login");
      expect(loginRoute.name).toBe("login");
    });

    it("should have Login component for /login", () => {
      const { parentRoutes } = useRoutes();
      const loginRoute = parentRoutes.find((r: any) => r.path === "/login");
      expect(loginRoute.component).toBeDefined();
    });

    it("should have correct meta title for /login", () => {
      const { parentRoutes } = useRoutes();
      const loginRoute = parentRoutes.find((r: any) => r.path === "/login");
      expect(enTitle(loginRoute.meta.titleKey)).toBe("Login");
    });
  });

  // =========================================================================
  // 3. parentRoutes — /logout
  // =========================================================================
  describe("parentRoutes — /logout", () => {
    it("should include /logout route", () => {
      const { parentRoutes } = useRoutes();
      const logoutRoute = parentRoutes.find((r: any) => r.path === "/logout");
      expect(logoutRoute).toBeDefined();
    });

    it("should have beforeEnter guard for /logout", () => {
      const { parentRoutes } = useRoutes();
      const logoutRoute = parentRoutes.find((r: any) => r.path === "/logout");
      expect(typeof logoutRoute.beforeEnter).toBe("function");
    });

    it("should call invalidateLoginData in /logout beforeEnter", async () => {
      const { invalidateLoginData } = await import("@/utils/zincutils");
      const { parentRoutes } = useRoutes();
      const logoutRoute = parentRoutes.find((r: any) => r.path === "/logout");

      const originalLocation = window.location;
      Object.defineProperty(window, "location", {
        configurable: true,
        writable: true,
        value: { href: "" },
      });

      logoutRoute.beforeEnter({}, {}, vi.fn());
      expect(invalidateLoginData).toHaveBeenCalledTimes(1);

      Object.defineProperty(window, "location", {
        configurable: true,
        writable: true,
        value: originalLocation,
      });
    });

    it("W-S12 forgets a kept Slack link request in /logout beforeEnter", async () => {
      const { rememberLinkRequest, recallLinkRequest } = await import("@/utils/slackLink");
      rememberLinkRequest("req-1.sig", null);
      const { parentRoutes } = useRoutes();
      const logoutRoute = parentRoutes.find((r: any) => r.path === "/logout");

      const originalLocation = window.location;
      Object.defineProperty(window, "location", {
        configurable: true,
        writable: true,
        value: { href: "" },
      });

      logoutRoute.beforeEnter({}, {}, vi.fn());
      expect(recallLinkRequest()).toBeNull();

      Object.defineProperty(window, "location", {
        configurable: true,
        writable: true,
        value: originalLocation,
      });
    });

    it("should call useLocalCurrentUser in /logout beforeEnter", async () => {
      const { useLocalCurrentUser } = await import("@/utils/zincutils");
      const { parentRoutes } = useRoutes();
      const logoutRoute = parentRoutes.find((r: any) => r.path === "/logout");

      const originalLocation = window.location;
      Object.defineProperty(window, "location", {
        configurable: true,
        writable: true,
        value: { href: "" },
      });

      logoutRoute.beforeEnter({}, {}, vi.fn());
      expect(useLocalCurrentUser).toHaveBeenCalledWith("", true);

      Object.defineProperty(window, "location", {
        configurable: true,
        writable: true,
        value: originalLocation,
      });
    });

    it("should call useLocalUserInfo in /logout beforeEnter", async () => {
      const { useLocalUserInfo } = await import("@/utils/zincutils");
      const { parentRoutes } = useRoutes();
      const logoutRoute = parentRoutes.find((r: any) => r.path === "/logout");

      const originalLocation = window.location;
      Object.defineProperty(window, "location", {
        configurable: true,
        writable: true,
        value: { href: "" },
      });

      logoutRoute.beforeEnter({}, {}, vi.fn());
      expect(useLocalUserInfo).toHaveBeenCalledWith("", true);

      Object.defineProperty(window, "location", {
        configurable: true,
        writable: true,
        value: originalLocation,
      });
    });

    it("ends the session but keeps the drafts, since only the menu's sign-out confirms discarding them", async () => {
      const { readEditorDraft, writeEditorDraft } = await import("@/utils/drafts/editorDraftStore");
      const { resumeDraftSession } = await import("@/utils/drafts/draftSession");
      const draftScope = {
        kind: "function" as const,
        org: "o",
        entityId: "f",
        userEmail: "me@x.io",
      };
      store.commit("setUserInfo", { email: "me@x.io" });
      writeEditorDraft(draftScope, { data: {} });
      const dispatch = vi.spyOn(store, "dispatch");
      const prompt = vi.fn();
      window.addEventListener("beforeunload", prompt);
      const originalLocation = window.location;
      Object.defineProperty(window, "location", {
        configurable: true,
        writable: true,
        value: { href: "" },
      });

      const { parentRoutes } = useRoutes();
      const logout = (parentRoutes as RouteRecordRaw[]).find((r) => r.path === "/logout");
      const enter = logout?.beforeEnter;
      if (typeof enter !== "function") throw new Error("/logout has no beforeEnter guard");
      enter.call(undefined, {} as never, {} as never, vi.fn());
      window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

      expect(dispatch).toHaveBeenCalledWith("logout");
      expect(dispatch).not.toHaveBeenCalledWith("logout", expect.anything());
      expect(readEditorDraft(draftScope)).not.toBeNull();
      expect(prompt).not.toHaveBeenCalled();
      expect(window.location.href).toBe("/login");

      window.removeEventListener("beforeunload", prompt);
      Object.defineProperty(window, "location", {
        configurable: true,
        writable: true,
        value: originalLocation,
      });
      dispatch.mockRestore();
      resumeDraftSession();
      localStorage.clear();
    });

    it("should redirect window.location.href to /login in /logout beforeEnter", () => {
      const { parentRoutes } = useRoutes();
      const logoutRoute = parentRoutes.find((r: any) => r.path === "/logout");

      const mockLocation = { href: "" };
      Object.defineProperty(window, "location", {
        configurable: true,
        writable: true,
        value: mockLocation,
      });

      logoutRoute.beforeEnter({}, {}, vi.fn());
      expect(mockLocation.href).toBe("/login");
    });
  });

  describe("parentRoutes — /signup", () => {
    it("redirects to /login with mode=signup", () => {
      const { parentRoutes } = useRoutes();
      const signupRoute = parentRoutes.find((r: any) => r.path === "/signup");
      expect(signupRoute.redirect({ query: {} })).toEqual({
        path: "/login",
        query: { mode: "signup" },
      });
    });

    it("keeps the other query params it was opened with", () => {
      const { parentRoutes } = useRoutes();
      const signupRoute = parentRoutes.find((r: any) => r.path === "/signup");
      expect(signupRoute.redirect({ query: { utm_source: "blog", mode: "x" } })).toEqual({
        path: "/login",
        query: { utm_source: "blog", mode: "signup" },
      });
    });
  });

  // =========================================================================
  // 4. parentRoutes — /cb callback
  // =========================================================================
  describe("parentRoutes — /cb callback", () => {
    it("should include /cb route", () => {
      const { parentRoutes } = useRoutes();
      const cbRoute = parentRoutes.find((r: any) => r.path === "/cb");
      expect(cbRoute).toBeDefined();
    });

    it("should have name 'callback' for /cb route", () => {
      const { parentRoutes } = useRoutes();
      const cbRoute = parentRoutes.find((r: any) => r.path === "/cb");
      expect(cbRoute.name).toBe("callback");
    });

    it("should have Login component for /cb route", () => {
      const { parentRoutes } = useRoutes();
      const cbRoute = parentRoutes.find((r: any) => r.path === "/cb");
      expect(cbRoute.component).toBeDefined();
    });

    it("should have meta title 'Login Callback' for /cb route", () => {
      const { parentRoutes } = useRoutes();
      const cbRoute = parentRoutes.find((r: any) => r.path === "/cb");
      expect(enTitle(cbRoute.meta.titleKey)).toBe("Login Callback");
    });
  });

  describe("parentRoutes — Slack OAuth callback", () => {
    it("exposes the public Slack callback view with localized metadata", () => {
      const { parentRoutes } = useRoutes();
      const callbackRoute = parentRoutes.find(
        (route: any) => route.path === "/slack/oauth/callback",
      );

      expect(callbackRoute).toBeDefined();
      expect(callbackRoute.name).toBe("slackOAuthCallback");
      expect(callbackRoute.component).toBeDefined();
      expect(enTitle(callbackRoute.meta.titleKey)).toBe("Connecting Slack");
    });
  });

  describe("parentRoutes — AI toolset OAuth callback", () => {
    it("exposes the toolset callback view with localized metadata", () => {
      const { parentRoutes } = useRoutes();
      const callbackRoute = parentRoutes.find(
        (route: any) => route.path === "/ai/toolsets/oauth/callback",
      );

      expect(callbackRoute.name).toBe("aiToolsetOAuthCallback");
      expect(callbackRoute.component).toBeDefined();
      expect(enTitle(callbackRoute.meta.titleKey)).toBe("Connecting toolset");
    });
  });

  describe("parentRoutes — Slack link pages", () => {
    it.each([
      ["/slack/link", "slackLink", "Link Slack account"],
      ["/slack/link/callback", "slackLinkCallback", "Linking Slack account"],
      ["/slack/connect/callback", "slackConnectCallback", "Signing in with Slack"],
    ])(
      "AC-9.6 %s is a titled route that needs a session",
      async (path, name, title) => {
        const { parentRoutes } = useRoutes();
        const route = parentRoutes.find((r: any) => r.path === path);

        expect(route).toBeDefined();
        expect(route.name).toBe(name);
        expect(enTitle(route.meta.titleKey)).toBe(title);
        expect(route.meta.public).toBeUndefined();
        expect(route.beforeEnter).toBeUndefined();
        const view = await route.component();
        expect(view.default).toBeDefined();
      },
      20000,
    );
  });

  // =========================================================================
  // 5. homeChildRoutes — home route
  // =========================================================================
  describe("homeChildRoutes — home route", () => {
    it("should include home route", () => {
      const { homeChildRoutes } = useRoutes();
      const homeRoute = findRoute(homeChildRoutes, "home");
      expect(homeRoute).toBeDefined();
    });

    it("should have empty string path for home route", () => {
      const { homeChildRoutes } = useRoutes();
      const homeRoute = findRoute(homeChildRoutes, "home");
      expect(homeRoute.path).toBe("");
    });

    it("should have keepAlive true for home route", () => {
      const { homeChildRoutes } = useRoutes();
      const homeRoute = findRoute(homeChildRoutes, "home");
      expect(homeRoute.meta.keepAlive).toBe(true);
    });

    it("should have meta title 'Home' for home route", () => {
      const { homeChildRoutes } = useRoutes();
      const homeRoute = findRoute(homeChildRoutes, "home");
      expect(enTitle(homeRoute.meta.titleKey)).toBe("Home");
    });

    it("should have component defined for home route", () => {
      const { homeChildRoutes } = useRoutes();
      const homeRoute = findRoute(homeChildRoutes, "home");
      expect(homeRoute.component).toBeDefined();
    });
  });

  // =========================================================================
  // 6. homeChildRoutes — logs route
  // =========================================================================
  describe("homeChildRoutes — logs route", () => {
    it("should include logs route", () => {
      const { homeChildRoutes } = useRoutes();
      const logsRoute = findRoute(homeChildRoutes, "logs");
      expect(logsRoute).toBeDefined();
    });

    it("should have path 'logs' for logs route", () => {
      const { homeChildRoutes } = useRoutes();
      const logsRoute = findRoute(homeChildRoutes, "logs");
      expect(logsRoute.path).toBe("logs");
    });

    it("should have meta title 'Logs' for logs route", () => {
      const { homeChildRoutes } = useRoutes();
      const logsRoute = findRoute(homeChildRoutes, "logs");
      expect(enTitle(logsRoute.meta.titleKey)).toBe("Logs");
    });

    it("should have keepAlive true for logs route", () => {
      const { homeChildRoutes } = useRoutes();
      const logsRoute = findRoute(homeChildRoutes, "logs");
      expect(logsRoute.meta.keepAlive).toBe(true);
    });

    it("should have beforeEnter guard for logs route", () => {
      const { homeChildRoutes } = useRoutes();
      const logsRoute = findRoute(homeChildRoutes, "logs");
      expect(typeof logsRoute.beforeEnter).toBe("function");
    });

    it("should call routeGuard in logs route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const logsRoute = findRoute(homeChildRoutes, "logs");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();

      logsRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should include searchJobInspector route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "searchJobInspector");
      expect(route).toBeDefined();
    });

    it("should have correct path for searchJobInspector route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "searchJobInspector");
      expect(route.path).toBe("logs/inspector");
    });
  });

  // =========================================================================
  // 7. homeChildRoutes — metrics route
  // =========================================================================
  describe("homeChildRoutes — metrics route", () => {
    it("should include metrics route", () => {
      const { homeChildRoutes } = useRoutes();
      const metricsRoute = findRoute(homeChildRoutes, "metrics");
      expect(metricsRoute).toBeDefined();
    });

    it("should have path 'metrics' for metrics route", () => {
      const { homeChildRoutes } = useRoutes();
      const metricsRoute = findRoute(homeChildRoutes, "metrics");
      expect(metricsRoute.path).toBe("metrics");
    });

    it("should have meta title 'Metrics' for metrics route", () => {
      const { homeChildRoutes } = useRoutes();
      const metricsRoute = findRoute(homeChildRoutes, "metrics");
      expect(enTitle(metricsRoute.meta.titleKey)).toBe("Metrics");
    });

    it("should have beforeEnter guard that calls routeGuard for metrics route", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const metricsRoute = findRoute(homeChildRoutes, "metrics");

      const mockNext = vi.fn();
      metricsRoute.beforeEnter({}, {}, mockNext);
      expect(routeGuard).toHaveBeenCalledTimes(1);
    });

    // routeGuard is mocked to pass its next() straight through, so a redirect
    // surfaces as next() called with a target, and a plain admit as next().
    it("opens a legacy metrics_data deep link (no mode) in Visualize, blob untouched", async () => {
      const { homeChildRoutes } = useRoutes();
      const metricsRoute = findRoute(homeChildRoutes, "metrics");

      const next = vi.fn();
      await metricsRoute.beforeEnter(
        { query: { org_identifier: "o", metrics_data: "abc" }, hash: "#x" },
        {},
        next,
      );

      expect(next).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledWith({
        name: "metrics",
        query: { org_identifier: "o", metrics_data: "abc", mode: "visualize" },
        hash: "#x",
        replace: true,
      });
    });

    it.each([
      [{ stream_name: "cpu" }, "stream_name"],
      [{ stream: "cpu" }, "stream"],
      [{ query: "dXA=", query_type: "promql" }, "query,query_type"],
      [{ "query.1": "dXA=" }, "query.1"],
      [{ chart_type: "bar" }, "chart_type"],
      [{ metrics_data: "abc", query: "dXA=" }, "metrics_data,query"],
      [{ mode: "visualize", query: "dXA=" }, "mode,query"],
    ])(
      "hands the editor params of %o to the translator and redirects to its query",
      async (query, translated) => {
        const { homeChildRoutes } = useRoutes();
        const metricsRoute = findRoute(homeChildRoutes, "metrics");

        const next = vi.fn();
        await metricsRoute.beforeEnter({ query, hash: "" }, {}, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(next).toHaveBeenCalledWith({
          name: "metrics",
          query: { translated },
          hash: "",
          replace: true,
        });
      },
    );

    // routeGuard's useStore() is inject(), which returns undefined once the guard has awaited.
    it.each([
      [{ org_identifier: "o", query: "dXA=", query_type: "promql" }],
      [{ metrics_data: "abc" }],
    ])("runs routeGuard before any await for a legacy link %o", async (query) => {
      const { routeGuard } = await import("@/utils/zincutils");
      let injectable = true;
      vi.mocked(routeGuard).mockImplementationOnce((_to: any, _from: any, next: any) => {
        if (!injectable)
          throw new TypeError("Cannot read properties of undefined (reading 'state')");
        next();
      });
      const metricsRoute = findRoute(useRoutes().homeChildRoutes, "metrics");
      const next = vi.fn();

      const done = metricsRoute.beforeEnter({ query, hash: "" }, {}, next);
      injectable = false;
      await done;

      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ name: "metrics", replace: true }),
      );
    });

    it("passes routeGuard's own redirect through instead of the Visualize link", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      vi.mocked(routeGuard).mockImplementationOnce((_to: any, _from: any, next: any) =>
        next({ name: "plans" }),
      );
      const metricsRoute = findRoute(useRoutes().homeChildRoutes, "metrics");
      const next = vi.fn();

      await metricsRoute.beforeEnter({ query: { query: "dXA=" }, hash: "" }, {}, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledWith({ name: "plans" });
    });

    it("keeps a mode=visualize link in the explorer — no redirect", () => {
      // The explorer's in-page Visualize owns metrics_data and rehydrates it
      // itself; redirecting would kick the user out on every refresh.
      const { homeChildRoutes } = useRoutes();
      const metricsRoute = findRoute(homeChildRoutes, "metrics");

      const next = vi.fn();
      metricsRoute.beforeEnter(
        { query: { metrics_data: "abc", mode: "visualize" }, hash: "" },
        {},
        next,
      );

      expect(next).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledWith(); // admitted, not redirected
    });

    it("does not redirect a plain /metrics visit", () => {
      const { homeChildRoutes } = useRoutes();
      const metricsRoute = findRoute(homeChildRoutes, "metrics");

      const next = vi.fn();
      metricsRoute.beforeEnter({ query: {}, hash: "" }, {}, next);

      expect(next).toHaveBeenCalledWith();
    });

    it("does not redirect an explore/workspace link (no editor params)", () => {
      const { homeChildRoutes } = useRoutes();
      const metricsRoute = findRoute(homeChildRoutes, "metrics");

      const next = vi.fn();
      metricsRoute.beforeEnter(
        { query: { mode: "workspace", sort_by: "z-a" }, hash: "" },
        {},
        next,
      );

      expect(next).toHaveBeenCalledWith();
    });

    it("has no promql-builder or metricsEditor page left, only redirects", () => {
      const { homeChildRoutes } = useRoutes();
      expect(findRoute(homeChildRoutes, "promqlBuilder")).toBeUndefined();
      expect(findRoute(homeChildRoutes, "metricsEditor")).toBeUndefined();
      const builder = homeChildRoutes.find((route: any) => route.path === "promql-builder");
      expect(builder.component).toBeUndefined();
    });

    it("sends a /promql-builder bookmark to Visualize with its query", () => {
      const builder = useRoutes().homeChildRoutes.find(
        (route: any) => route.path === "promql-builder",
      );
      expect(builder.redirect({ query: { org_identifier: "o", period: "1h" }, hash: "" })).toEqual({
        name: "metrics",
        query: { org_identifier: "o", period: "1h", mode: "visualize" },
        hash: "",
      });
    });

    describe("the retired /metrics/editor path", () => {
      const redirectOf = (to: any) =>
        useRoutes()
          .homeChildRoutes.find((route: any) => route.path === "metrics/editor")
          .redirect(to);

      it("sends a bare editor bookmark to Visualize", () => {
        expect(redirectOf({ query: {}, hash: "" })).toEqual({
          name: "metrics",
          query: { mode: "visualize" },
          hash: "",
        });
      });

      it("keeps the org, time and blob of an editor link", () => {
        const query = { org_identifier: "o", period: "1h", metrics_data: "abc" };
        expect(redirectOf({ query, hash: "#h" })).toEqual({
          name: "metrics",
          query: { ...query, mode: "visualize" },
          hash: "#h",
        });
      });

      it("passes override params on for the /metrics guard to fold into a blob", () => {
        expect(redirectOf({ query: { query: "dXA=", stream: "cpu" }, hash: "" }).query).toEqual({
          query: "dXA=",
          stream: "cpu",
          mode: "visualize",
        });
      });
    });
  });

  // =========================================================================
  // 8. homeChildRoutes — traces route
  // =========================================================================
  describe("homeChildRoutes — traces route", () => {
    it("should include traces route", () => {
      const { homeChildRoutes } = useRoutes();
      const tracesRoute = findRoute(homeChildRoutes, "traces");
      expect(tracesRoute).toBeDefined();
    });

    it("should have path 'traces' for traces route", () => {
      const { homeChildRoutes } = useRoutes();
      const tracesRoute = findRoute(homeChildRoutes, "traces");
      expect(tracesRoute.path).toBe("traces");
    });

    it("should have meta title 'Traces' for traces route", () => {
      const { homeChildRoutes } = useRoutes();
      const tracesRoute = findRoute(homeChildRoutes, "traces");
      expect(enTitle(tracesRoute.meta.titleKey)).toBe("Traces");
    });

    it("should have beforeEnter guard for traces route", () => {
      const { homeChildRoutes } = useRoutes();
      const tracesRoute = findRoute(homeChildRoutes, "traces");
      expect(typeof tracesRoute.beforeEnter).toBe("function");
    });

    it("should include traceDetails route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "traceDetails");
      expect(route).toBeDefined();
    });

    it("should have correct path for traceDetails route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "traceDetails");
      expect(route.path).toBe("traces/trace-details");
    });

    it("turns on Ask AI for the routed trace detail page only", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "traceDetails");
      expect(route.props).toEqual({ showAskAi: true });
    });

    it("redirects the standalone Service Graph path to the canonical query tab", () => {
      config.isEnterprise = "true";
      const { homeChildRoutes } = useRoutes();
      const route = homeChildRoutes.find((candidate) => candidate.path === "traces/service-graph");
      if (!route || typeof route.redirect !== "function") {
        throw new Error("Missing Service Graph legacy redirect");
      }

      expect(
        route.redirect({
          query: { org_identifier: "default", period: "7d", search_mode: "spans" },
        }),
      ).toEqual({
        name: "traces",
        query: { org_identifier: "default", period: "7d", tab: "service-graph" },
      });
    });

    it("redirects the standalone Service Graph path to Traces in OSS", () => {
      const { homeChildRoutes } = useRoutes();
      const route = homeChildRoutes.find((candidate) => candidate.path === "traces/service-graph");
      if (!route || typeof route.redirect !== "function") {
        throw new Error("Missing Service Graph legacy redirect");
      }

      expect(route.redirect({ query: { org_identifier: "default", stream: "traces" } })).toEqual({
        name: "traces",
        query: { org_identifier: "default", stream: "traces", tab: "spans" },
      });
    });

    it("redirects the standalone Service Catalog path to the canonical query tab", () => {
      const { homeChildRoutes } = useRoutes();
      const route = homeChildRoutes.find((candidate) => candidate.path === "traces/services");
      if (!route || typeof route.redirect !== "function") {
        throw new Error("Missing Service Catalog legacy redirect");
      }

      expect(route.redirect({ query: { org_identifier: "default", from: "1", to: "2" } })).toEqual({
        name: "traces",
        query: {
          org_identifier: "default",
          from: "1",
          to: "2",
          tab: "services-catalog",
        },
      });
    });

    it("keeps the oldest Service Graph path as a query-preserving redirect", () => {
      config.isEnterprise = "true";
      const { homeChildRoutes } = useRoutes();
      const route = homeChildRoutes.find((candidate) => candidate.path === "service-graph");
      if (!route || typeof route.redirect !== "function") {
        throw new Error("Missing oldest Service Graph redirect");
      }

      expect(route.redirect({ query: { org_identifier: "default" } })).toEqual({
        name: "traces",
        query: { org_identifier: "default", tab: "service-graph" },
      });
    });

    it("normalizes an unsupported Service Graph tab before entering Traces in OSS", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "traces");
      const next = vi.fn();

      route.beforeEnter(
        {
          query: { org_identifier: "default", stream: "traces", tab: "service-graph" },
          hash: "",
        },
        {},
        next,
      );

      expect(next).toHaveBeenCalledWith({
        name: "traces",
        query: { org_identifier: "default", stream: "traces", tab: "spans" },
        hash: "",
        replace: true,
      });
      expect(routeGuard).not.toHaveBeenCalled();
    });

    it("removes legacy search_mode from an otherwise valid Traces URL", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "traces");
      const next = vi.fn();

      route.beforeEnter(
        {
          query: {
            org_identifier: "default",
            stream: "traces",
            tab: "spans",
            search_mode: "traces",
          },
          hash: "#results",
        },
        {},
        next,
      );

      expect(next).toHaveBeenCalledWith({
        name: "traces",
        query: { org_identifier: "default", stream: "traces", tab: "spans" },
        hash: "#results",
        replace: true,
      });
      expect(routeGuard).not.toHaveBeenCalled();
    });

    it("does not expose standalone Service Graph or Service Catalog route names", () => {
      const { homeChildRoutes } = useRoutes();
      expect(findRoute(homeChildRoutes, "serviceGraph")).toBeUndefined();
      expect(findRoute(homeChildRoutes, "servicesCatalog")).toBeUndefined();
    });
  });

  // =========================================================================
  // 8b. Database Monitoring — the enterprise-only tabs
  // =========================================================================
  /**
   * Deadlocks, Blocked queries and Table health read endpoints the OSS backend
   * answers 403 on. Disabling the tabs cannot stop a PASTED URL, so each of the
   * three routes carries its own guard. It lands on the DBM overview — the
   * section the reader is already inside — rather than a page that renders
   * empty because every fetch was refused.
   */
  describe("homeChildRoutes — Database Monitoring enterprise gate", () => {
    const GATED = ["dbmDeadlocks", "dbmBlocking", "dbmTableHealth"] as const;
    const OPEN = ["dbmDatabases", "dbmQueries", "dbmSamples", "dbmActivity"] as const;

    it.each(GATED)("sends %s to the not-found page on an OSS build", (name) => {
      config.isEnterprise = "false";
      const { homeChildRoutes } = useRoutes();
      const next = vi.fn();
      findRoute(homeChildRoutes, name).beforeEnter(
        { path: "/x", query: { range: "360" }, fullPath: "/x" },
        {},
        next,
      );
      expect(next).toHaveBeenCalledWith({
        name: "notFound",
        params: { catchAll: ["x"] },
        query: { range: "360" },
        hash: undefined,
        replace: true,
      });
    });

    it.each(GATED)("sends %s to the locked page on a pure cloud build", (name) => {
      config.isEnterprise = "false";
      config.isCloud = "true";
      const { homeChildRoutes } = useRoutes();
      const next = vi.fn();
      findRoute(homeChildRoutes, name).beforeEnter(
        { path: "/x", query: {}, fullPath: "/x" },
        {},
        next,
      );
      expect(next).toHaveBeenCalledWith({
        name: "enterpriseFeatureLocked",
        query: { feature: "dbmInsights", org_identifier: undefined, redirect: "/x" },
      });
    });

    it.each(GATED)("lets %s through on an enterprise build", async (name) => {
      config.isEnterprise = "true";
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const to = { query: {} };
      const next = vi.fn();
      findRoute(homeChildRoutes, name).beforeEnter(to, {}, next);
      expect(routeGuard).toHaveBeenCalledWith(to, {}, next);
    });

    /** Only the literal string unlocks — a truthy-string check would fail open. */
    it.each(["", "TRUE", "1", "yes"])("treats isEnterprise=%p as OSS", (value) => {
      config.isEnterprise = value;
      const { homeChildRoutes } = useRoutes();
      const next = vi.fn();
      findRoute(homeChildRoutes, "dbmDeadlocks").beforeEnter(
        { path: "/x", query: {}, fullPath: "/x" },
        {},
        next,
      );
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ name: "notFound" }));
    });

    /** The four OSS tabs must stay reachable — the gate is three routes, not the section. */
    it.each(OPEN)("leaves %s reachable on an OSS build", (name) => {
      config.isEnterprise = "false";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, name);
      // No child guard of its own: the parent's Database Monitoring guard is
      // the only thing standing between an OSS reader and these four pages.
      expect(route.beforeEnter).toBeUndefined();
    });

    /** Routes stay REGISTERED on OSS — an unregistered route is a 404, not a redirect. */
    it.each(GATED)("keeps %s registered on an OSS build", (name) => {
      config.isEnterprise = "false";
      const { homeChildRoutes } = useRoutes();
      expect(findRoute(homeChildRoutes, name)).toBeDefined();
    });
  });

  describe("homeChildRoutes — Security enterprise gate", () => {
    it("does not register any Security route on an OSS build", () => {
      config.isEnterprise = "false";
      const { homeChildRoutes } = useRoutes();
      expect(homeChildRoutes.some((r: any) => r.path?.startsWith("security"))).toBe(false);
    });

    it("registers the Security routes on an enterprise build", () => {
      config.isEnterprise = "true";
      const { homeChildRoutes } = useRoutes();
      expect(findRoute(homeChildRoutes, "securityOverview")).toBeDefined();
      expect(findRoute(homeChildRoutes, "securityContent")).toBeDefined();
    });
  });

  describe("homeChildRoutes — Connected apps build gate", () => {
    it.each([
      ["false", "false", false],
      ["true", "false", true],
      ["false", "true", true],
      ["true", "true", true],
    ])(
      "isEnterprise=%s isCloud=%s registers connectedApps: %s",
      (enterprise, cloud, registered) => {
        config.isEnterprise = enterprise;
        config.isCloud = cloud;
        const { homeChildRoutes } = useRoutes();
        expect(findRoute(homeChildRoutes, "connectedApps") !== undefined).toBe(registered);
      },
    );
  });

  // =========================================================================
  // 9. homeChildRoutes — dashboards routes
  // =========================================================================
  describe("homeChildRoutes — dashboards routes", () => {
    it("should include dashboards route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "dashboards");
      expect(route).toBeDefined();
    });

    it("should have path 'dashboards' for dashboards route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "dashboards");
      expect(route.path).toBe("dashboards");
    });

    it("should have meta title 'Dashboards' for dashboards route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "dashboards");
      expect(enTitle(route.meta.titleKey)).toBe("Dashboards");
    });

    it("should include viewDashboard route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "viewDashboard");
      expect(route).toBeDefined();
    });

    it("should have correct path for viewDashboard route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "viewDashboard");
      expect(route.path).toBe("/dashboards/view");
    });

    it("should have props true for viewDashboard route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "viewDashboard");
      expect(route.props).toBe(true);
    });

    it("should include importDashboard route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "importDashboard");
      expect(route).toBeDefined();
    });

    it("should have correct path for importDashboard route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "importDashboard");
      expect(route.path).toBe("/dashboards/import");
    });

    it("should include addPanel route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "addPanel");
      expect(route).toBeDefined();
    });

    it("should have correct path for addPanel route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "addPanel");
      expect(route.path).toBe("/dashboards/add_panel");
    });
  });

  // =========================================================================
  // 10. homeChildRoutes — streams routes
  // =========================================================================
  describe("homeChildRoutes — streams routes", () => {
    it("should include logstreams route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "logstreams");
      expect(route).toBeDefined();
    });

    it("should have path 'streams' for logstreams route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "logstreams");
      expect(route.path).toBe("streams");
    });

    it("should have meta title 'Streams' for logstreams route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "logstreams");
      expect(enTitle(route.meta.titleKey)).toBe("Streams");
    });

    it("should include streamExplorer route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "streamExplorer");
      expect(route).toBeDefined();
    });

    it("should have correct path for streamExplorer route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "streamExplorer");
      expect(route.path).toBe("streams/stream-explore");
    });

    it("should have props true for streamExplorer route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "streamExplorer");
      expect(route.props).toBe(true);
    });
  });

  // =========================================================================
  // 11. homeChildRoutes — about route
  // =========================================================================
  describe("homeChildRoutes — about route", () => {
    it("should include about route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "about");
      expect(route).toBeDefined();
    });

    it("should have path 'about' for about route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "about");
      expect(route.path).toBe("about");
    });

    it("should have meta title 'About' for about route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "about");
      expect(enTitle(route.meta.titleKey)).toBe("About");
    });

    it("should have keepAlive true for about route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "about");
      expect(route.meta.keepAlive).toBe(true);
    });
  });

  // =========================================================================
  // 12. homeChildRoutes — pipeline route and children
  // =========================================================================
  describe("homeChildRoutes — pipeline route and children", () => {
    it("should include pipeline route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipeline");
      expect(route).toBeDefined();
    });

    it("should have path 'pipeline' for pipeline route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipeline");
      expect(route.path).toBe("pipeline");
    });

    it("should have meta title 'Pipeline' for pipeline route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipeline");
      expect(enTitle(route.meta.titleKey)).toBe("Pipeline");
    });

    it("should have beforeEnter guard for pipeline route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipeline");
      expect(typeof route.beforeEnter).toBe("function");
    });

    it("should have children array for pipeline route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipeline");
      expect(Array.isArray(route.children)).toBe(true);
    });

    it("should include functionList child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "functionList");
      expect(route).toBeDefined();
    });

    it("should have path 'functions' for functionList child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "functionList");
      expect(route.path).toBe("functions");
    });

    it("should include enrichmentTables child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "enrichmentTables");
      expect(route).toBeDefined();
    });

    it("should have path 'enrichment-tables' for enrichmentTables child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "enrichmentTables");
      expect(route.path).toBe("enrichment-tables");
    });

    it("should include pipelines child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelines");
      expect(route).toBeDefined();
    });

    it("should have path 'pipelines' for pipelines child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelines");
      expect(route.path).toBe("pipelines");
    });

    it("should have children for pipelines child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelines");
      expect(Array.isArray(route.children)).toBe(true);
    });

    it("should include pipelineEditor route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelineEditor");
      expect(route).toBeDefined();
    });

    it("should have path 'edit' for pipelineEditor route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelineEditor");
      expect(route.path).toBe("edit");
    });

    it("should include createPipeline route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "createPipeline");
      expect(route).toBeDefined();
    });

    it("should have path 'add' for createPipeline route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "createPipeline");
      expect(route.path).toBe("add");
    });

    it("should include importPipeline route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "importPipeline");
      expect(route).toBeDefined();
    });

    it("should have path 'import' for importPipeline route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "importPipeline");
      expect(route.path).toBe("import");
    });

    it("should include pipelineHistory route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelineHistory");
      expect(route).toBeDefined();
    });

    it("should have path 'history' for pipelineHistory route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelineHistory");
      expect(route.path).toBe("history");
    });

    it("should have meta title 'Pipeline History' for pipelineHistory route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelineHistory");
      expect(enTitle(route.meta.titleKey)).toBe("Pipeline History");
    });

    it("should include pipelineBackfill route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelineBackfill");
      expect(route).toBeDefined();
    });

    it("should have path 'backfill' for pipelineBackfill route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelineBackfill");
      expect(route.path).toBe("backfill");
    });

    it("should have meta title 'Pipeline Backfill Jobs' for pipelineBackfill route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelineBackfill");
      expect(enTitle(route.meta.titleKey)).toBe("Pipeline Backfill Jobs");
    });

    it("should call routeGuard in pipeline route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipeline");

      const mockNext = vi.fn();
      route.beforeEnter({}, {}, mockNext);
      expect(routeGuard).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // 13. homeChildRoutes — alerts routes
  // =========================================================================
  describe("homeChildRoutes — alerts routes", () => {
    it("should include alertList route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "alertList");
      expect(route).toBeDefined();
    });

    it("should have path 'alerts' for alertList route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "alertList");
      expect(route.path).toBe("alerts");
    });

    it("should have meta title 'Alerts' for alertList route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "alertList");
      expect(enTitle(route.meta.titleKey)).toBe("Alerts");
    });

    it("sends an old /alerts/firing bookmark to the Firing tile, or its selected alert to that alert's page", () => {
      const firing = useRoutes().homeChildRoutes.find(
        (route: any) => route.path === "alerts/firing",
      );
      expect(firing.component).toBeUndefined();
      expect(firing.redirect({ query: { org_identifier: "o" } })).toEqual({
        name: "alertList",
        query: { org_identifier: "o", state: "firing", all_folders: "true" },
      });
      expect(firing.redirect({ query: { org_identifier: "o", alert: "a1" } })).toEqual({
        name: "alertDetail",
        params: { alert_id: "a1" },
        query: { org_identifier: "o" },
      });
    });

    it("should include addAlert route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "addAlert");
      expect(route).toBeDefined();
    });

    it("should have path 'alerts/add' for addAlert route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "addAlert");
      expect(route.path).toBe("alerts/add");
    });

    it("should include alertHistory route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "alertHistory");
      expect(route).toBeDefined();
    });

    it("should have path 'alerts/history' for alertHistory route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "alertHistory");
      expect(route.path).toBe("alerts/history");
    });

    it("should include alertInsights route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "alertInsights");
      expect(route).toBeDefined();
    });

    it("should have path 'alerts/insights' for alertInsights route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "alertInsights");
      expect(route.path).toBe("alerts/insights");
    });

    it("should include importSemanticGroups route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "importSemanticGroups");
      expect(route).toBeDefined();
    });

    it("should call routeGuard in alertList route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "alertList");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });
  });

  // =========================================================================
  // 14. homeChildRoutes — anomaly detection guard logic
  // =========================================================================
  describe("homeChildRoutes — anomaly detection guard", () => {
    it("should include addAnomalyDetection route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "addAnomalyDetection");
      expect(route).toBeDefined();
    });

    it("should have path 'alerts/anomaly/add' for addAnomalyDetection route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "addAnomalyDetection");
      expect(route.path).toBe("alerts/anomaly/add");
    });

    it("should include editAnomalyDetection route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "editAnomalyDetection");
      expect(route).toBeDefined();
    });

    it("should have path 'alerts/anomaly/edit/:anomaly_id' for editAnomalyDetection route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "editAnomalyDetection");
      expect(route.path).toBe("alerts/anomaly/edit/:anomaly_id");
    });

    it("should send addAnomalyDetection to the upgrade screen when build_type is opensource", () => {
      store.state.zoConfig = { build_type: "opensource" };

      config.isCloud = "true";
      config.isEnterprise = "true";

      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "addAnomalyDetection");

      const mockNext = vi.fn();
      const mockTo = { query: { org_identifier: "test_org" }, fullPath: "/x" };
      route.beforeEnter(mockTo, {}, mockNext);

      expect(mockNext).toHaveBeenCalledWith({
        name: "enterpriseFeatureLocked",
        query: { feature: "anomalyDetection", org_identifier: "test_org", redirect: "/x" },
      });

      delete (window as any).store;
    });

    it("should send addAnomalyDetection to the not-found page when not enterprise and not cloud", () => {
      (window as any).store = {
        state: { zoConfig: { build_type: "enterprise" } },
      };

      config.isCloud = "false";
      config.isEnterprise = "false";

      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "addAnomalyDetection");

      const mockNext = vi.fn();
      const mockTo = {
        path: "/x",
        query: { org_identifier: "test_org" },
        fullPath: "/x",
      };
      route.beforeEnter(mockTo, {}, mockNext);

      expect(mockNext).toHaveBeenCalledWith(expect.objectContaining({ name: "notFound" }));

      delete (window as any).store;
    });

    it("should call routeGuard for addAnomalyDetection when enterprise and not OSS", async () => {
      const { routeGuard } = await import("@/utils/zincutils");

      (window as any).store = {
        state: { zoConfig: { build_type: "enterprise" } },
      };

      config.isCloud = "false";
      config.isEnterprise = "true";

      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "addAnomalyDetection");

      const mockNext = vi.fn();
      const mockTo = { query: { org_identifier: "test_org" } };
      route.beforeEnter(mockTo, {}, mockNext);

      expect(routeGuard).toHaveBeenCalled();

      delete (window as any).store;
    });

    it("should call routeGuard for addAnomalyDetection when cloud and not OSS", async () => {
      const { routeGuard } = await import("@/utils/zincutils");

      (window as any).store = {
        state: { zoConfig: { build_type: "cloud" } },
      };

      config.isCloud = "true";
      config.isEnterprise = "false";

      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "addAnomalyDetection");

      const mockNext = vi.fn();
      const mockTo = { query: { org_identifier: "test_org" } };
      route.beforeEnter(mockTo, {}, mockNext);

      expect(routeGuard).toHaveBeenCalled();

      delete (window as any).store;
    });

    it("should send editAnomalyDetection to the upgrade screen when build_type is opensource", () => {
      store.state.zoConfig = { build_type: "opensource" };

      config.isCloud = "true";
      config.isEnterprise = "true";

      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "editAnomalyDetection");

      const mockNext = vi.fn();
      const mockTo = { query: { org_identifier: "my_org" }, fullPath: "/x" };
      route.beforeEnter(mockTo, {}, mockNext);

      expect(mockNext).toHaveBeenCalledWith({
        name: "enterpriseFeatureLocked",
        query: { feature: "anomalyDetection", org_identifier: "my_org", redirect: "/x" },
      });

      delete (window as any).store;
    });

    it("should send editAnomalyDetection to the not-found page when not enterprise and not cloud", () => {
      (window as any).store = {
        state: { zoConfig: { build_type: "enterprise" } },
      };

      config.isCloud = "false";
      config.isEnterprise = "false";

      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "editAnomalyDetection");

      const mockNext = vi.fn();
      const mockTo = {
        path: "/x",
        query: { org_identifier: "my_org" },
        fullPath: "/x",
      };
      route.beforeEnter(mockTo, {}, mockNext);

      expect(mockNext).toHaveBeenCalledWith(expect.objectContaining({ name: "notFound" }));

      delete (window as any).store;
    });
  });

  // =========================================================================
  // 15. homeChildRoutes — RUM route and children
  // =========================================================================
  describe("homeChildRoutes — RUM route and children", () => {
    it("should include RUM route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "RUM");
      expect(route).toBeDefined();
    });

    it("should have path 'rum' for RUM route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "RUM");
      expect(route.path).toBe("rum");
    });

    it("should have meta title 'Real User Monitoring' for RUM route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "RUM");
      expect(enTitle(route.meta.titleKey)).toBe("Real User Monitoring");
    });

    it("should have beforeEnter guard for RUM route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "RUM");
      expect(typeof route.beforeEnter).toBe("function");
    });

    it("should have children array for RUM route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "RUM");
      expect(Array.isArray(route.children)).toBe(true);
    });

    it("should include Sessions child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "Sessions");
      expect(route).toBeDefined();
    });

    it("should have path 'sessions' for Sessions child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "Sessions");
      expect(route.path).toBe("sessions");
    });

    it("should include SessionViewer child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "SessionViewer");
      expect(route).toBeDefined();
    });

    it("should have path 'sessions/view/:id' for SessionViewer route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "SessionViewer");
      expect(route.path).toBe("sessions/view/:id");
    });

    it("should include ErrorTracking child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "ErrorTracking");
      expect(route).toBeDefined();
    });

    it("should have path 'errors' for ErrorTracking route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "ErrorTracking");
      expect(route.path).toBe("errors");
    });

    it("should include ErrorViewer child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "ErrorViewer");
      expect(route).toBeDefined();
    });

    it("should have path 'errors/view/:id' for ErrorViewer route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "ErrorViewer");
      expect(route.path).toBe("errors/view/:id");
    });

    it("should include RumPerformance child route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "RumPerformance");
      expect(route).toBeDefined();
    });

    it("should have path 'performance' for RumPerformance route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "RumPerformance");
      expect(route.path).toBe("performance");
    });

    it("should have children for RumPerformance route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "RumPerformance");
      expect(Array.isArray(route.children)).toBe(true);
    });

    it("should include rumPerformanceSummary route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "rumPerformanceSummary");
      expect(route).toBeDefined();
    });

    it("should have path 'overview' for rumPerformanceSummary route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "rumPerformanceSummary");
      expect(route.path).toBe("overview");
    });

    it("should include rumPerformanceWebVitals route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "rumPerformanceWebVitals");
      expect(route).toBeDefined();
    });

    it("should have path 'web-vitals' for rumPerformanceWebVitals route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "rumPerformanceWebVitals");
      expect(route.path).toBe("web-vitals");
    });

    it("should include rumPerformanceErrors route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "rumPerformanceErrors");
      expect(route).toBeDefined();
    });

    it("should have path 'errors' for rumPerformanceErrors route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "rumPerformanceErrors");
      expect(route.path).toBe("errors");
    });

    it("should include rumPerformanceApis route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "rumPerformanceApis");
      expect(route).toBeDefined();
    });

    it("should have path 'apis' for rumPerformanceApis route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "rumPerformanceApis");
      expect(route.path).toBe("apis");
    });

    it("should call routeGuard in RUM route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "RUM");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });
  });

  describe("homeChildRoutes — Product Analytics", () => {
    const shell = () => findRoute(useRoutes().homeChildRoutes, PA_ROUTES.shell);

    // Lazy views transform slowly under CI load; eager components carry route guards, so the saved-funnels page redirects in its own guard, so keep it real.
    const stubViews = (routes: any[]): any[] =>
      routes.map((r) => ({
        ...r,
        ...(typeof r.component === "function" && r.name !== PA_ROUTES.funnels
          ? { component: { render: () => null } }
          : {}),
        ...(r.children ? { children: stubViews(r.children) } : {}),
      }));

    const realRouter = () => {
      const homeChildRoutes = stubViews(useRoutes().homeChildRoutes);
      const catchAll = homeChildRoutes.find((r: any) => r.path === "/:catchAll(.*)*");
      return createRouter({
        history: createMemoryHistory(),
        routes: [
          {
            path: "/",
            component: { name: "Layout" },
            children: homeChildRoutes.filter((r: any) => r !== catchAll),
          },
          catchAll,
        ],
      });
    };

    it("is its own top-level route, not a RUM child", () => {
      const { homeChildRoutes } = useRoutes();
      expect(homeChildRoutes.find((r: any) => r.name === PA_ROUTES.shell)?.path).toBe(
        "product-analytics",
      );
      const rum = findRoute(homeChildRoutes, "RUM");
      expect(rum.children.map((c: any) => c.path)).not.toContain("analytics");
      expect(findRoute(homeChildRoutes, "RumAnalytics")).toBeUndefined();
    });

    it("renders the seven sub-tab routes inside the shell, each lazy and guarded", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const route = shell();
      expect(typeof route.component).toBe("function");
      expect(route.meta.titleKey).toBe("menu.productAnalytics");
      expect(route.children.map((c: any) => [c.path, c.name])).toEqual([
        ["overview", PA_ROUTES.overview],
        ["funnels", PA_ROUTES.funnels],
        ["funnels/build", PA_ROUTES.funnelBuilder],
        ["paths", PA_ROUTES.paths],
        ["heatmaps", PA_ROUTES.heatmaps],
        ["retention", PA_ROUTES.retention],
        ["events", PA_ROUTES.events],
      ]);
      for (const child of [route, ...route.children]) {
        expect(typeof child.component).toBe("function");
        const next = vi.fn();
        child.beforeEnter({}, {}, next);
        expect(routeGuard).toHaveBeenCalledWith({}, {}, next);
      }
    });

    it("redirects the old RUM heatmaps path to the Product Analytics route with its query", async () => {
      const router = realRouter();
      await router.push("/rum/heatmaps?page_url=%2Fhome&device=tablet&app=web&range=30d&junk=1");

      expect(router.currentRoute.value.name).toBe(PA_ROUTES.heatmaps);
      expect(router.currentRoute.value.path).toBe("/product-analytics/heatmaps");
      expect(router.currentRoute.value.query).toEqual({
        page_url: "/home",
        device: "tablet",
        app: "web",
        period: "30d",
      });
    });

    it("registers the named event editors as siblings of the shell, outside its tab strip", () => {
      const { homeChildRoutes } = useRoutes();
      const top = (name: string) => homeChildRoutes.find((r: any) => r.name === name);
      expect(top(PA_ROUTES.eventNew)?.path).toBe("product-analytics/events/new");
      expect(top(PA_ROUTES.eventEdit)?.path).toBe("product-analytics/events/:id/edit");
      expect(top(PA_ROUTES.eventEdit)?.props).toBe(true);
      const router = realRouter();
      for (const [path, name] of [
        ["/product-analytics/events/new", PA_ROUTES.eventNew],
        ["/product-analytics/events/abc/edit", PA_ROUTES.eventEdit],
      ]) {
        const resolved = router.resolve(path);
        expect(resolved.name).toBe(name);
        expect(resolved.matched.map((m) => m.name)).not.toContain(PA_ROUTES.shell);
      }
      expect(router.resolve("/product-analytics/events").matched.map((m) => m.name)).toEqual([
        undefined,
        PA_ROUTES.shell,
        PA_ROUTES.events,
      ]);
      expect(router.resolve("/product-analytics/funnels/build").name).toBe(PA_ROUTES.funnelBuilder);
    });

    it.each([
      ["/product-analytics/funnels?app=web&sf=Alpha000000000000000000001", "sf"],
      ["/product-analytics/funnels?app=web&funnel=abc", "funnel"],
    ])("forwards %s, a link naming a funnel, to the builder with its query", async (path, key) => {
      const router = realRouter();
      await router.push(path);
      expect(router.currentRoute.value.name).toBe(PA_ROUTES.funnelBuilder);
      expect(router.currentRoute.value.path).toBe("/product-analytics/funnels/build");
      expect(router.currentRoute.value.query).toMatchObject({ app: "web" });
      expect(router.currentRoute.value.query[key]).toBeDefined();
    });

    it("leaves the remaining RUM tabs where they were", async () => {
      const router = realRouter();
      await router.push("/rum/sessions?period=15m");
      expect(router.currentRoute.value.name).toBe("Sessions");
    });
  });

  describe("public dashboard route", () => {
    it("serves the anonymous viewer outside the layout and marks it public", () => {
      const { parentRoutes, homeChildRoutes } = useRoutes();
      const route = findRoute(parentRoutes, "publicDashboard");
      expect(route.path).toBe("/public/dashboards/:slug");
      expect(route.meta.public).toBe(true);
      expect(homeChildRoutes.some((r: any) => r.name === "publicDashboard")).toBe(false);
    });
  });

  describe("AI shared chat routes", () => {
    it("serves org shares inside the main layout with the token as a prop", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "sharedChat");
      expect(route.path).toBe("ai/shared/:token");
      expect(route.props({ params: { token: "t1" } })).toEqual({ token: "t1" });
      expect(route.meta?.public).toBeUndefined();
    });

    it("serves public links outside the layout and marks them public", () => {
      const { parentRoutes } = useRoutes();
      const route = findRoute(parentRoutes, "publicSharedChat");
      expect(route.path).toBe("/ai/public/:token");
      expect(route.meta.public).toBe(true);
      expect(route.props({ params: { token: "t2" } })).toEqual({ token: "t2", isPublic: true });
    });
  });

  describe("assistant full view route", () => {
    const resolveIn = (homeChildRoutes: any[], path: string) => {
      const catchAll = homeChildRoutes.find((r: any) => r.path === "/:catchAll(.*)*");
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          {
            path: "/",
            component: { name: "Layout" },
            children: homeChildRoutes.filter((r: any) => r !== catchAll),
          },
          catchAll,
        ],
      });
      return router.resolve(path);
    };

    afterEach(() => {
      assistantGate.value = "available";
    });

    it("redirects /assistant/:chatId? to the thread in Home's AI tab, keeping the query", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "assistant");
      expect(route.path).toBe("assistant/:chatId?");
      expect(route.component).toBeUndefined();
      expect(
        route.redirect({
          params: { chatId: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b" },
          query: { org_identifier: "acme" },
        }),
      ).toEqual({
        name: "home",
        params: {},
        query: {
          org_identifier: "acme",
          tab: "ai",
          thread: "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
        },
      });
      expect(route.redirect({ params: {}, query: {} })).toEqual({
        name: "home",
        params: {},
        query: { tab: "ai", thread: "" },
      });
    });

    it("lands a pushed /assistant/:id on Home with ?tab=ai&thread=", async () => {
      const { homeChildRoutes } = useRoutes();
      const catchAll = homeChildRoutes.find((r: any) => r.path === "/:catchAll(.*)*");
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          {
            path: "/",
            component: { name: "Layout", render: () => null },
            children: homeChildRoutes
              .filter((r: any) => r !== catchAll)
              .map((r: any) => ({ ...r, beforeEnter: undefined })),
          },
        ],
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      await router.push({ name: "assistant", params: { chatId: "abc" }, query: { a: "1" } });
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("Discarded invalid param"));
      warn.mockRestore();
      expect(router.currentRoute.value.name).toBe("home");
      expect(router.currentRoute.value.query).toEqual({ a: "1", tab: "ai", thread: "abc" });
    });

    it("leaves the /ai namespace and the share routes untouched", () => {
      const { homeChildRoutes } = useRoutes();
      expect(resolveIn(homeChildRoutes, "/ai/shared/t1").name).toBe("sharedChat");
      const others = homeChildRoutes.filter(
        (r: any) => r.name !== "assistant" && /^\/?assistant/.test(r.path ?? ""),
      );
      expect(others).toEqual([]);
    });

    it("opens an /assistant chat on the page that hosts its own thread, else on Home", () => {
      const route: any = useRoutes().homeChildRoutes.find((r: any) => r.name === "assistant");
      const to = { params: { chatId: "s1" }, query: { org_identifier: "default" } };
      expect(route.redirect(to)).toEqual({
        name: "home",
        params: {},
        query: { org_identifier: "default", tab: "ai", thread: "s1" },
      });
      threadHost.value = "autoInvestigate";
      try {
        expect(route.redirect(to)).toEqual({
          name: "autoInvestigate",
          params: {},
          query: { org_identifier: "default", thread: "s1" },
        });
      } finally {
        threadHost.value = "home";
      }
    });

    it("registers /close-tab outside the layout, authenticated", () => {
      const route = useRoutes().parentRoutes.find((r: any) => r.name === "closeTab");
      expect(route.path).toBe("/close-tab");
      expect(route.meta.public).toBeUndefined();
      expect(enTitle(route.meta.titleKey)).toBe("You're signed in");
    });
  });

  // =========================================================================
  // 16. homeChildRoutes — shortUrl route
  // =========================================================================
  describe("homeChildRoutes — shortUrl route", () => {
    it("should include shortUrl route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "shortUrl");
      expect(route).toBeDefined();
    });

    it("should have path 'short/:id' for shortUrl route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "shortUrl");
      expect(route.path).toBe("short/:id");
    });

    it("should have props true for shortUrl route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "shortUrl");
      expect(route.props).toBe(true);
    });

    it("should have beforeEnter guard for shortUrl route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "shortUrl");
      expect(typeof route.beforeEnter).toBe("function");
    });
  });

  // =========================================================================
  // 17. homeChildRoutes — member_subscription route
  // =========================================================================
  describe("homeChildRoutes — member_subscription route", () => {
    it("should include member_subscription route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "member_subscription");
      expect(route).toBeDefined();
    });

    it("should have path 'member_subscription' for member_subscription route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "member_subscription");
      expect(route.path).toBe("member_subscription");
    });

    it("should have meta title 'Member Subscription' for member_subscription route", () => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "member_subscription");
      expect(enTitle(route.meta.titleKey)).toBe("Member Subscription");
    });
  });

  // =========================================================================
  // 18. homeChildRoutes — reports routes (non-cloud)
  // =========================================================================
  describe("homeChildRoutes — reports routes (non-cloud)", () => {
    it("should include reports route when isCloud is 'false'", () => {
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "reports");
      expect(route).toBeDefined();
    });

    it("should have path '/reports' for reports route when isCloud is 'false'", () => {
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "reports");
      expect(route.path).toBe("/reports");
    });

    it("should have meta title 'Reports' for reports route", () => {
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "reports");
      expect(enTitle(route.meta.titleKey)).toBe("Reports");
    });

    it("should have props true for reports route", () => {
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "reports");
      expect(route.props).toBe(true);
    });

    it("should include createReport route when isCloud is 'false'", () => {
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "createReport");
      expect(route).toBeDefined();
    });

    it("should have path '/reports/create' for createReport route", () => {
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "createReport");
      expect(route.path).toBe("/reports/create");
    });

    it("should have meta title 'Create Report' for createReport route", () => {
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "createReport");
      expect(enTitle(route.meta.titleKey)).toBe("Create Report");
    });

    it("should splice reports routes at index 13", () => {
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const reportsRoute = homeChildRoutes[13];
      expect(reportsRoute.name).toBe("reports");
    });

    it("should splice createReport route at index 15", () => {
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const createReportRoute = homeChildRoutes[15];
      expect(createReportRoute.name).toBe("createReport");
    });

    it("registers the guarded report detail route between list and create", () => {
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const route = homeChildRoutes[14];
      expect(route.name).toBe("reportDetail");
      expect(route.path).toBe("/reports/detail/:report_id");
      expect(route.props).toBe(true);
      expect(route.meta.titleKey).toBe("routeTitles.reportDetail");
      expect(enTitle(route.meta.titleKey)).toBe("Report");
      expect(typeof route.component).toBe("function");
      const to = {};
      const from = {};
      const next = vi.fn();
      route.beforeEnter(to, from, next);
      expect(routeGuard).toHaveBeenCalledWith(to, from, next);
    });

    it("should have beforeEnter guard for reports route", () => {
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "reports");
      expect(typeof route.beforeEnter).toBe("function");
    });

    it("should have beforeEnter guard for createReport route", () => {
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "createReport");
      expect(typeof route.beforeEnter).toBe("function");
    });

    it("should call routeGuard in reports route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "reports");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });
  });

  // =========================================================================
  // 18b. homeChildRoutes — Infrastructure routes (Hosts / Kubernetes)
  // =========================================================================
  // Always registered, no feature gate — detection changes page state, never route existence (4.7/§6).
  describe("homeChildRoutes — infra workload routes", () => {
    it.each([
      ["infraHosts", "infra/hosts"],
      ["infraKubernetes", "infra/kubernetes"],
      ["infraKubernetes2", "infra/kubernetes-2"],
    ])("registers %s at path %s", (name, path) => {
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, name as string);
      expect(route).toBeDefined();
      expect(route.path).toBe(path);
    });

    it.each(["infraHosts", "infraKubernetes", "infraKubernetes2"])(
      "%s beforeEnter calls routeGuard",
      async (name) => {
        const { routeGuard } = await import("@/utils/zincutils");
        vi.mocked(routeGuard as any).mockClear();
        const { homeChildRoutes } = useRoutes();
        const route = findRoute(homeChildRoutes, name);
        const mockTo = {};
        const mockFrom = {};
        const mockNext = vi.fn();
        route.beforeEnter(mockTo, mockFrom, mockNext);
        expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
      },
    );

    // A menu entry whose workload has no registered pack can only render a dead
    // end, so the route must not come back while `curatedPacks` lacks an AWS pack.
    it("registers NO aws route, by name or by path", () => {
      const { homeChildRoutes } = useRoutes();
      expect(homeChildRoutes.find((r: any) => r.name === "infraAws")).toBeUndefined();
      expect(homeChildRoutes.find((r: any) => r.path === "infra/aws")).toBeUndefined();
    });

    it("serves Kubernetes from the redesigned page and keeps the curated page on the hidden kubernetes-2 route", () => {
      const { homeChildRoutes } = useRoutes();
      const current = findRoute(homeChildRoutes, "infraKubernetes") as any;
      expect(current.meta?.titleKey).toBe("menu.kubernetes");
      expect(current.props).toBeUndefined();
      expect(String(current.component)).toMatch(/kubernetes2\/KubernetesPage\.vue/);
      const hidden = findRoute(homeChildRoutes, "infraKubernetes2") as any;
      expect(hidden.props).toEqual({ workload: "kubernetes" });
      expect(String(hidden.component)).toMatch(/curated\/CuratedPageView\.vue/);
    });

    // The curated-page migration (design §8.1) swaps only the `component` on these
    // two rows. Which chunk they load is an implementation detail and deliberately
    // NOT asserted; what must survive is the deep-link contract below.
    it.each(["infraKubernetes", "infraKubernetes2"])(
      "%s keeps its titleKey and a lazily-imported component across the component swap",
      (name) => {
        const { homeChildRoutes } = useRoutes();
        const route = findRoute(homeChildRoutes, name);
        expect(typeof route.component).toBe("function");
        expect(route.meta?.titleKey).toBeTruthy();
      },
    );

    it.each(["infraKubernetes2"])(
      "%s resolves to the curated view, NOT WorkloadStubPage (§8.1 step 2)",
      (name) => {
        // The chunk NAME stays unasserted; which MODULE the loader targets is what
        // changes, and it is the only thing separating the two across the swap.
        // Asserted off the loader's source rather than by importing either module:
        // WorkloadStubPage.vue is DELETED by §8.1, so importing it fails the whole
        // file, and awaiting the real CuratedPageView pulls RenderDashboardCharts →
        // logs/constants → useLocalWrapContent, which this spec's closed zincutils
        // mock does not export. The loader source needs neither.
        const { homeChildRoutes } = useRoutes();
        const loader = String((findRoute(homeChildRoutes, name) as any).component);
        expect(loader).not.toMatch(/WorkloadStubPage\.vue/);
        expect(loader).toMatch(/Infrastructure\/curated\/CuratedPageView\.vue/);
      },
    );

    it("keeps the non-cloud reports route at splice index 13 after the insertion", () => {
      // The infra routes must land past the splice(13) hazard (design 4.7).
      config.isCloud = "false";
      const { homeChildRoutes } = useRoutes();
      expect(homeChildRoutes[13].name).toBe("reports");
      expect(homeChildRoutes[14].name).toBe("reportDetail");
      expect(homeChildRoutes[15].name).toBe("createReport");
      expect(findRoute(homeChildRoutes, "infraHosts")).toBeDefined();
    });
  });

  // =========================================================================
  // 19. homeChildRoutes — reports routes absent when cloud
  // =========================================================================
  describe("homeChildRoutes — reports routes absent when cloud", () => {
    it("should NOT include reports route when isCloud is 'true'", () => {
      config.isCloud = "true";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "reports");
      expect(route).toBeUndefined();
    });

    it("should NOT include createReport route when isCloud is 'true'", () => {
      config.isCloud = "true";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "createReport");
      expect(route).toBeUndefined();
    });

    it("should NOT include reportDetail route when isCloud is 'true'", () => {
      config.isCloud = "true";
      const { homeChildRoutes } = useRoutes();
      expect(findRoute(homeChildRoutes, "reportDetail")).toBeUndefined();
    });
  });

  // =========================================================================
  // 20. homeChildRoutes — spreads from sub-composables
  // =========================================================================
  describe("homeChildRoutes — spreads from sub-composables", () => {
    it("should include route from useIngestionRoutes", async () => {
      const useIngestionRoutes = (await import("./useIngestionRoutes")).default;
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "ingestion");
      expect(useIngestionRoutes).toHaveBeenCalled();
      expect(route).toBeDefined();
    });

    it("should include route from useEnterpriseRoutes", async () => {
      const useEnterpriseRoutes = (await import("./useEnterpriseRoutes")).default;
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "iam");
      expect(useEnterpriseRoutes).toHaveBeenCalled();
      expect(route).toBeDefined();
    });

    it("should include route from useManagementRoutes", async () => {
      const useManagementRoutes = (await import("./useManagementRoutes")).default;
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "settings");
      expect(useManagementRoutes).toHaveBeenCalled();
      expect(route).toBeDefined();
    });
  });

  // =========================================================================
  // 21. homeChildRoutes — 404 catch-all
  // =========================================================================
  describe("homeChildRoutes — 404 catch-all", () => {
    it("should include catch-all route as last item", () => {
      const { homeChildRoutes } = useRoutes();
      const lastRoute = homeChildRoutes[homeChildRoutes.length - 1];
      expect(lastRoute.path).toBe("/:catchAll(.*)*");
    });

    it("should have meta title '404 - Not Found' for catch-all route", () => {
      const { homeChildRoutes } = useRoutes();
      const lastRoute = homeChildRoutes[homeChildRoutes.length - 1];
      expect(enTitle(lastRoute.meta.titleKey)).toBe("404 - Not Found");
    });

    it("should have keepAlive true for catch-all route", () => {
      const { homeChildRoutes } = useRoutes();
      const lastRoute = homeChildRoutes[homeChildRoutes.length - 1];
      expect(lastRoute.meta.keepAlive).toBe(true);
    });

    it("should have component defined for catch-all route", () => {
      const { homeChildRoutes } = useRoutes();
      const lastRoute = homeChildRoutes[homeChildRoutes.length - 1];
      expect(lastRoute.component).toBeDefined();
    });
  });

  // =========================================================================
  // 22. Route Guard Invocations — sampling across major routes
  // =========================================================================
  describe("Route Guard Invocations", () => {
    it("should call routeGuard for searchJobInspector route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      config.isEnterprise = "true";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "searchJobInspector");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for traces route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "traces");

      const mockTo = { query: { tab: "traces" } };
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for streamExplorer route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "streamExplorer");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for logstreams route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "logstreams");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for dashboards route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "dashboards");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for viewDashboard route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "viewDashboard");

      const mockTo = { query: { dashboard: "d1", folder: "default" } };
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, expect.any(Function));
      expect(mockNext).toHaveBeenCalledWith(undefined);
    });

    it("sends a dashboard link without a folder to the dashboard list, with an error", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { toast } = await import("@/lib/feedback/Toast/useToast");
      vi.mocked(routeGuard).mockClear();
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "viewDashboard");
      const next = vi.fn();

      route.beforeEnter(
        { query: { org_identifier: "acme", dashboard: "d1", tab: "default" } },
        {},
        next,
      );

      expect(next).toHaveBeenCalledWith({
        path: "/dashboards",
        query: { org_identifier: "acme", folder: "default" },
        replace: true,
      });
      expect(routeGuard).toHaveBeenCalledTimes(1);
      expect(toast).toHaveBeenCalledWith({
        variant: "error",
        message: "Failed to load dashboard. Redirecting to dashboard list.",
      });
    });

    it("sends a playlist link on the dashboard view to the TV player", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      vi.mocked(routeGuard).mockClear();
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "viewDashboard");
      const next = vi.fn();

      route.beforeEnter(
        { query: { org_identifier: "acme", playlist: "d1:f1,d2", interval: "2m", slide: "2" } },
        {},
        next,
      );

      expect(next).toHaveBeenCalledWith({
        path: "/dashboards/tv",
        query: { org_identifier: "acme", playlist: "d1:f1,d2:default", interval: "2m", slide: "2" },
        replace: true,
      });
      expect(routeGuard).not.toHaveBeenCalled();
    });

    it("keeps the TV player's own page fallback on the dashboard view", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "viewDashboard");
      const to = { query: { dashboard: "d1", playlist: "d1,d2", tvpage: "1", kiosk: "true" } };
      const next = vi.fn();
      route.beforeEnter(to, {}, next);
      expect(routeGuard).toHaveBeenCalledWith(to, {}, expect.any(Function));
      expect(next).toHaveBeenCalledWith(undefined);
    });

    it("leaves a paywall or other route-guard redirect of a folderless link as it is", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      vi.mocked(routeGuard).mockImplementationOnce((_to, _from, next) => next({ name: "plans" }));
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "viewDashboard");
      const next = vi.fn();
      route.beforeEnter({ query: { dashboard: "d1" } }, {}, next);
      expect(next).toHaveBeenCalledExactlyOnceWith({ name: "plans" });
    });

    it("registers the TV playlist route behind the route guard", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "dashboardTvPlaylist");
      expect(route.path).toBe("/dashboards/tv");
      expect(route.meta.titleKey).toBe("routeTitles.dashboardTvPlaylist");
      const next = vi.fn();
      route.beforeEnter({}, {}, next);
      expect(routeGuard).toHaveBeenCalledWith({}, {}, next);
    });

    it("should call routeGuard for functionList route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "functionList");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for enrichmentTables route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "enrichmentTables");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for member_subscription route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      config.isCloud = "true";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "member_subscription");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for shortUrl route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "shortUrl");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for pipelineEditor route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelineEditor");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for pipelineHistory route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelineHistory");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for pipelineBackfill route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      config.isEnterprise = "true";
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "pipelineBackfill");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for Sessions route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "Sessions");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard for rumPerformanceSummary route beforeEnter", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const { homeChildRoutes } = useRoutes();
      const route = findRoute(homeChildRoutes, "rumPerformanceSummary");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();
      route.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });
  });

  // =========================================================================
  // 23. Edge cases
  // =========================================================================
  describe("Edge Cases", () => {
    it("should have exactly these 14 parentRoutes, the anonymous public pages included", () => {
      const { parentRoutes } = useRoutes();
      expect(parentRoutes.map((r: any) => r.path)).toEqual([
        "/login",
        "/signup",
        "/logout",
        "/cb",
        "/ai/public/:token",
        "/close-tab",
        "/slack/oauth/callback",
        "/ai/toolsets/oauth/callback",
        "/slack/link",
        "/slack/link/callback",
        "/slack/connect/callback",
        "/oauth/consent",
        "/oauth/error",
        "/public/dashboards/:slug",
      ]);
    });

    it("should have unique paths in parentRoutes", () => {
      const { parentRoutes } = useRoutes();
      const paths = parentRoutes.map((r: any) => r.path);
      const uniquePaths = [...new Set(paths)];
      expect(paths).toHaveLength(uniquePaths.length);
    });

    it("should have a component, beforeEnter or redirect defined for every parentRoute", () => {
      const { parentRoutes } = useRoutes();
      parentRoutes.forEach((route: any) => {
        const hasComponent = route.component !== undefined;
        const hasBeforeEnter = typeof route.beforeEnter === "function";
        const hasRedirect = route.redirect !== undefined;
        expect(hasComponent || hasBeforeEnter || hasRedirect).toBe(true);
      });
    });

    it("should add only the report routes when isCloud is 'false'", () => {
      // Enterprise on both sides, so routes gated on enterprise-or-cloud do not count.
      config.isEnterprise = "true";
      config.isCloud = "false";
      const nonCloud = useRoutes().homeChildRoutes.map((r: any) => r.name);

      config.isCloud = "true";
      const cloud = useRoutes().homeChildRoutes.map((r: any) => r.name);

      expect(nonCloud.filter((name: string) => !cloud.includes(name))).toEqual([
        "reports",
        "reportDetail",
        "createReport",
      ]);
      expect(cloud.filter((name: string) => !nonCloud.includes(name))).toEqual([]);
    });

    /**
     * A top-level route must RESOLVE to something: either it renders a component,
     * it redirects, or it is a grouping parent whose children render.
     *
     * The third case is deliberate and load-bearing. `traces/databases` is a
     * componentless parent: it exists to own the path prefix and to apply the
     * Database Monitoring guard ONCE for every sub-view, while each child page
     * renders its own OPageLayout. Giving the parent a shell component instead
     * would nest two page layouts and push the child's header down — the bug
     * documented at Functions.vue:18-22. So the invariant is "resolves to
     * something", not "has a component".
     */
    it("should resolve every top-level homeChildRoute to a component, a redirect, or children", () => {
      const { homeChildRoutes } = useRoutes();
      homeChildRoutes.forEach((route: any) => {
        const resolves =
          route.component !== undefined ||
          route.redirect !== undefined ||
          (Array.isArray(route.children) && route.children.length > 0);
        expect(resolves, `route ${route.path} renders nothing`).toBe(true);
      });
    });

    /** ...and a componentless parent's children must themselves render. */
    it("should have a component on every child of a componentless parent route", () => {
      const { homeChildRoutes } = useRoutes();
      homeChildRoutes
        .filter((route: any) => !route.component && !route.redirect)
        .forEach((parent: any) => {
          expect(parent.children?.length).toBeGreaterThan(0);
          parent.children.forEach((child: any) => {
            expect(child.component, `${parent.path}/${child.path} renders nothing`).toBeDefined();
          });
        });
    });

    it("should have string path for every top-level homeChildRoute", () => {
      const { homeChildRoutes } = useRoutes();
      homeChildRoutes.forEach((route: any) => {
        expect(typeof route.path).toBe("string");
      });
    });

    it("should not produce duplicate names among top-level homeChildRoutes that have a name", () => {
      const { homeChildRoutes } = useRoutes();
      const names = homeChildRoutes
        .filter((r: any) => r.name !== undefined)
        .map((r: any) => r.name);
      const uniqueNames = [...new Set(names)];
      expect(names).toHaveLength(uniqueNames.length);
    });
  });

  // Route meta is untyped (`parentRoutes: any`), so a typo in a titleKey cannot be
  // caught by the compiler — this is the gate instead. An unresolvable key would
  // put the raw key in the browser tab.
  describe("meta.titleKey", () => {
    it("should only use i18n keys that exist in en-US.json", () => {
      const collect = (routes: any[]): string[] =>
        routes.flatMap((route) => [
          ...(route?.meta?.titleKey ? [route.meta.titleKey] : []),
          ...collect(route?.children ?? []),
        ]);

      const { parentRoutes, homeChildRoutes } = useRoutes();
      const titleKeys = collect([...parentRoutes, ...homeChildRoutes]);
      expect(titleKeys.length).toBeGreaterThan(0);

      for (const titleKey of titleKeys) {
        expect(enTitle(titleKey), `no en-US message for "${titleKey}"`).toBeTypeOf("string");
      }
    });
  });

  // custom_hide_menus removes a tile, never a route.
  describe("hidden menus never block routes (AC-28)", () => {
    const buildRouter = () => {
      const { parentRoutes, homeChildRoutes } = useRoutes();
      const catchAll = homeChildRoutes.find((r: any) => r.path === "/:catchAll(.*)*");
      return createRouter({
        history: createMemoryHistory(),
        routes: [
          ...parentRoutes,
          {
            path: "/",
            component: { name: "Layout" },
            children: homeChildRoutes.filter((r: any) => r !== catchAll),
          },
          catchAll,
        ],
      });
    };

    it("resolves and enters /streams with custom_hide_menus=streams", async () => {
      const previous = store.state.zoConfig?.custom_hide_menus;
      store.state.zoConfig = { ...(store.state.zoConfig ?? {}), custom_hide_menus: "streams" };
      try {
        const router = buildRouter();
        expect(router.resolve("/streams").name).toBe("logstreams");
        await router.push("/streams");
        expect(router.currentRoute.value.name).toBe("logstreams");
      } finally {
        store.state.zoConfig = { ...store.state.zoConfig, custom_hide_menus: previous };
      }
    });
  });

  describe("SLO import route", () => {
    it("resolves slos/import to the import page, not an SLO detail with id 'import'", () => {
      const { homeChildRoutes } = useRoutes();
      const catchAll = homeChildRoutes.find((r: any) => r.path === "/:catchAll(.*)*");
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          {
            path: "/",
            component: { name: "Layout" },
            children: homeChildRoutes.filter((r: any) => r !== catchAll),
          },
        ],
      });
      expect(router.resolve("/slos/import").name).toBe("importSlo");
      expect(router.resolve("/slos/some-id").name).toBe("sloDetail");
      expect(enTitle(findRoute(homeChildRoutes, "importSlo").meta.titleKey)).toBe("Import SLOs");
    });

    it("guards the import page with routeGuard", () => {
      const route = findRoute(useRoutes().homeChildRoutes, "importSlo");
      const next = vi.fn();
      route.beforeEnter({}, {}, next);
      expect(routeGuard).toHaveBeenCalledWith({}, {}, next);
    });
  });

  describe("profiles route guard", () => {
    const enter = (zoConfig: Record<string, unknown>) => {
      const previous = store.state.zoConfig;
      store.state.zoConfig = zoConfig;
      try {
        const route: any = useRoutes().homeChildRoutes.find((r: any) => r.name === "profiles");
        const next = vi.fn();
        route.beforeEnter({ query: { org_identifier: "acme" } }, {}, next);
        return next;
      } finally {
        store.state.zoConfig = previous;
      }
    };

    it("sends a typed /profiles URL home when profiling is off", () => {
      expect(enter({ build_type: "enterprise", profiling_enabled: false })).toHaveBeenCalledWith({
        name: "home",
        query: { org_identifier: "acme" },
      });
    });

    it("opens the page when profiling is on, or while /config is still loading", () => {
      expect(enter({ profiling_enabled: true })).toHaveBeenCalledWith();
      expect(enter({})).toHaveBeenCalledWith();
    });
  });

  describe("license-locked downtimes and alert insights", () => {
    const enter = (name: string, zoConfig: Record<string, unknown>) => {
      const previous = store.state.zoConfig;
      store.state.zoConfig = zoConfig;
      try {
        const route = findRoute(useRoutes().homeChildRoutes, name);
        const next = vi.fn();
        route.beforeEnter({ query: { org_identifier: "acme" } }, {}, next);
        return { route, next };
      } finally {
        store.state.zoConfig = previous;
      }
    };

    beforeEach(() => {
      config.isEnterprise = "true";
    });

    it.each([
      ["downtimes", "alerts", { downtimes_enabled: false }],
      ["editDowntime", "alerts", { downtimes_enabled: false }],
      ["alertCalibration", "alerts", { alert_calibration_enabled: false }],
      ["alertCalibrationRuns", "alerts", { alert_calibration_enabled: false }],
    ])("opens a locked %s page, tagged %s, though its flag is off", (name, feature, flags) => {
      const { route, next } = enter(name, { ...flags, features: { [feature]: "locked" } });
      expect(route.meta.licenseFeature).toBe(feature);
      expect(next).toHaveBeenCalledWith();
    });

    it("still sends a hidden downtimes page with its flag off to Alerts", () => {
      const { next } = enter("downtimes", {
        downtimes_enabled: false,
        features: { alerts: "hidden" },
      });
      expect(next).toHaveBeenCalledWith({ name: "alertList", query: { org_identifier: "acme" } });
    });

    it("tags Alert Sources with the incidents feature", () => {
      expect(findRoute(useRoutes().homeChildRoutes, "alertSources").meta.licenseFeature).toBe(
        "incidents",
      );
    });
  });

  describe("enterprise-only pages land on the not-found page on OSS", () => {
    const GATED: Array<[string, string]> = [
      ["searchJobInspector", "searchInspector"],
      ["pipelineBackfill", "pipelineBackfill"],
      ["downtimes", "downtimes"],
      ["addDowntime", "downtimes"],
      ["editDowntime", "downtimes"],
      ["downtimeDetail", "downtimes"],
      ["alertSources", "incidents"],
      ["alertCalibration", "alertCalibration"],
      ["alertCalibrationRuns", "alertCalibration"],
      ["alertCalibrationSettings", "alertCalibration"],
      ["alertCalibrationDigest", "alertCalibration"],
      ["importSemanticGroups", "semanticGroups"],
      ["addAnomalyDetection", "anomalyDetection"],
      ["editAnomalyDetection", "anomalyDetection"],
      ["searchScheduler", "scheduledSearch"],
      ["dbmDeadlocks", "dbmInsights"],
      ["dbmBlocking", "dbmInsights"],
      ["dbmTableHealth", "dbmInsights"],
      ["sharedChat", "aiAssistant"],
    ];
    const to = {
      path: "/x",
      query: { org_identifier: "acme" },
      fullPath: "/x?org_identifier=acme",
    };

    const enter = (route: any) => {
      const next = vi.fn();
      route.beforeEnter(to, {}, next);
      return next;
    };

    it.each(GATED)("sends %s to the not-found page for %s on OSS", (name) => {
      config.isEnterprise = "false";
      config.isCloud = "false";
      const next = enter(findRoute(useRoutes().homeChildRoutes, name));
      expect(next).toHaveBeenCalledWith({
        name: "notFound",
        params: { catchAll: ["x"] },
        query: { org_identifier: "acme" },
        hash: undefined,
        replace: true,
      });
    });

    it.each([
      ["alertCalibration", "alertCalibration"],
      ["alertSources", "incidents"],
      ["importSemanticGroups", "semanticGroups"],
    ])("sends %s to the locked screen when the backend reports opensource", (name, feature) => {
      config.isEnterprise = "true";
      const previous = store.state.zoConfig;
      store.state.zoConfig = { build_type: "opensource" };
      try {
        const next = enter(findRoute(useRoutes().homeChildRoutes, name));
        expect(next).toHaveBeenCalledWith({
          name: "enterpriseFeatureLocked",
          query: { feature, org_identifier: "acme", redirect: to.fullPath },
        });
      } finally {
        store.state.zoConfig = previous;
      }
    });

    it("sends a runtime-opensource build to the locked screen even with enterprise flags", () => {
      config.isEnterprise = "true";
      const previous = store.state.zoConfig;
      store.state.zoConfig = { build_type: "opensource" };
      try {
        const next = enter(findRoute(useRoutes().homeChildRoutes, "downtimes"));
        expect(next).toHaveBeenCalledWith({
          name: "enterpriseFeatureLocked",
          query: { feature: "downtimes", org_identifier: "acme", redirect: to.fullPath },
        });
      } finally {
        store.state.zoConfig = previous;
      }
    });

    it.each(GATED)("lets %s through on an enterprise build", async (name) => {
      config.isEnterprise = "true";
      const { routeGuard: guard } = await import("@/utils/zincutils");
      const route = findRoute(useRoutes().homeChildRoutes, name);
      const next = vi.fn();
      route.beforeEnter(to, {}, next);
      const passed = (guard as any).mock.calls.length > 0 || next.mock.calls.length > 0;
      expect(passed).toBe(true);
      expect(next).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: "enterpriseFeatureLocked" }),
      );
    });

    it("lets a cloud build through to the downtimes page", async () => {
      config.isEnterprise = "false";
      config.isCloud = "true";
      const { routeGuard: guard } = await import("@/utils/zincutils");
      const next = vi.fn();
      findRoute(useRoutes().homeChildRoutes, "downtimes").beforeEnter(to, {}, next);
      expect(guard).toHaveBeenCalledWith(to, {}, next);
    });

    it("keeps a flag-off downtimes page on Alerts for an enterprise build", () => {
      config.isEnterprise = "true";
      const previous = store.state.zoConfig;
      store.state.zoConfig = { downtimes_enabled: false };
      try {
        const next = enter(findRoute(useRoutes().homeChildRoutes, "downtimes"));
        expect(next).toHaveBeenCalledWith({ name: "alertList", query: { org_identifier: "acme" } });
      } finally {
        store.state.zoConfig = previous;
      }
    });
  });

  describe("member_subscription is Cloud-only", () => {
    const to = { query: {}, fullPath: "/member_subscription" };

    it("sends a non-cloud build home", () => {
      config.isCloud = "false";
      const next = vi.fn();
      findRoute(useRoutes().homeChildRoutes, "member_subscription").beforeEnter(to, {}, next);
      expect(next).toHaveBeenCalledWith("/");
    });

    it("lets a cloud build through", async () => {
      config.isCloud = "true";
      const { routeGuard: guard } = await import("@/utils/zincutils");
      const next = vi.fn();
      findRoute(useRoutes().homeChildRoutes, "member_subscription").beforeEnter(to, {}, next);
      expect(guard).toHaveBeenCalledWith(to, {}, next);
    });
  });

  describe("security route guard", () => {
    const SECURITY_ROUTES = [
      "securityOverview",
      "securityEvents",
      "securityDetections",
      "securityAlerts",
      "securityCases",
      "securityEntities",
      "securityIntel",
      "securityUEBA",
      "securityMitre",
      "securitySources",
      "securityContent",
    ];

    const enter = async (
      name: string,
      zoConfig: Record<string, unknown>,
      query: Record<string, string> = { org_identifier: "acme" },
    ) => {
      const previous = store.state.zoConfig;
      store.state.zoConfig = zoConfig;
      try {
        const next = vi.fn();
        findRoute(useRoutes().homeChildRoutes, name).beforeEnter({ query }, {}, next);
        await vi.waitFor(() => expect(next).toHaveBeenCalled());
        return next;
      } finally {
        store.state.zoConfig = previous;
      }
    };

    const global = i18n.global as any;
    const setLocale = (locale: string) =>
      typeof global.locale === "string" ? (global.locale = locale) : (global.locale.value = locale);

    beforeEach(() => {
      config.isEnterprise = "true";
      vi.mocked(loadSecurityAccess).mockResolvedValue({ read: true, triage: false, admin: false });
    });

    it.each(SECURITY_ROUTES)("tags %s with the security license feature", (name) => {
      expect(findRoute(useRoutes().homeChildRoutes, name).meta.licenseFeature).toBe("security");
    });

    it("opens a page for a reader of the org", async () => {
      const next = await enter("securityCases", {});
      expect(loadSecurityAccess).toHaveBeenCalledWith("acme");
      expect(next).toHaveBeenCalledWith();
    });

    it.each(SECURITY_ROUTES)(
      "opens %s without read, for the layout's access lock",
      async (name) => {
        vi.mocked(loadSecurityAccess).mockResolvedValue({
          read: false,
          triage: false,
          admin: false,
        });
        const next = await enter(name, {});
        expect(next).toHaveBeenCalledWith();
      },
    );

    it("waits for the access answer instead of bouncing a cold load", async () => {
      let answer!: (value: { read: boolean; triage: boolean; admin: boolean }) => void;
      vi.mocked(loadSecurityAccess).mockReturnValue(new Promise((resolve) => (answer = resolve)));
      const next = vi.fn();
      findRoute(useRoutes().homeChildRoutes, "securityEvents").beforeEnter(
        { query: { org_identifier: "acme" } },
        {},
        next,
      );
      await Promise.resolve();
      expect(next).not.toHaveBeenCalled();
      answer({ read: true, triage: false, admin: false });
      await vi.waitFor(() => expect(next).toHaveBeenCalledWith());
    });

    it("renders a locked license locked rather than redirecting", async () => {
      vi.mocked(loadSecurityAccess).mockResolvedValue({ read: false, triage: false, admin: false });
      const next = await enter("securityAlerts", { features: { security: "locked" } });
      expect(next).toHaveBeenCalledWith();
      expect(loadSecurityAccess).not.toHaveBeenCalled();
    });

    it("sends a hidden license home without asking for access", async () => {
      const next = await enter("securityAlerts", { features: { security: "hidden" } });
      expect(next).toHaveBeenCalledWith({ name: "home", query: { org_identifier: "acme" } });
      expect(loadSecurityAccess).not.toHaveBeenCalled();
    });

    it("lets a load with no org yet through, for the layout to decide", async () => {
      const previousOrg = store.state.selectedOrganization;
      store.state.selectedOrganization = {} as any;
      try {
        const next = await enter("securityOverview", {}, {});
        expect(next).toHaveBeenCalledWith();
        expect(loadSecurityAccess).not.toHaveBeenCalled();
      } finally {
        store.state.selectedOrganization = previousOrg;
      }
    });

    it("merges the Security messages for the active locale before the page renders", async () => {
      setLocale("ja");
      try {
        expect(global.te("siem.nav.cases", "ja")).toBe(false);
        const next = vi.fn(() => global.te("siem.nav.cases", "ja"));
        findRoute(useRoutes().homeChildRoutes, "securityCases").beforeEnter(
          { query: { org_identifier: "acme" } },
          {},
          next,
        );
        await vi.waitFor(() => expect(next).toHaveBeenCalledWith());
        expect(next).toHaveReturnedWith(true);
      } finally {
        setLocale("en-us");
      }
    });

    it("loads the Security messages for a locked license too, whose page still renders", async () => {
      setLocale("ko");
      try {
        const next = await enter("securityAlerts", { features: { security: "locked" } });
        expect(next).toHaveBeenCalledWith();
        expect(global.te("siem.nav.alerts", "ko")).toBe(true);
      } finally {
        setLocale("en-us");
      }
    });

    it("forwards a routeGuard redirect untouched", async () => {
      vi.mocked(routeGuard).mockImplementationOnce((_to: any, _from: any, next: any) =>
        next({ name: "plans" }),
      );
      const next = await enter("securityOverview", {});
      expect(next).toHaveBeenCalledWith({ name: "plans" });
      expect(loadSecurityAccess).not.toHaveBeenCalled();
    });
  });

  describe("license feature tags", () => {
    const shell = (path: string): any =>
      useRoutes().homeChildRoutes.find((r: any) => r.path === path);

    const enterShell = (path: string, zoConfig: Record<string, unknown>) => {
      const previous = store.state.zoConfig;
      store.state.zoConfig = zoConfig;
      try {
        const next = vi.fn();
        shell(path).beforeEnter({ query: { org_identifier: "acme" } }, {}, next);
        return next;
      } finally {
        store.state.zoConfig = previous;
      }
    };

    it.each([
      ["dashboards", "dashboards"],
      ["viewDashboard", "dashboards"],
      ["dashboardTvPlaylist", "dashboards"],
      ["importDashboard", "dashboards"],
      ["addPanel", "dashboards"],
      ["reports", "reports"],
      ["reportDetail", "reports"],
      ["createReport", "reports"],
      ["alertList", "alerts"],
      ["alertDetail", "alerts"],
      ["addAlert", "alerts"],
      ["editAlert", "alerts"],
      ["alertHistory", "alerts"],
      ["alertInsights", "alerts"],
      ["alertLibrary", "alerts"],
      ["importSemanticGroups", "alerts"],
      ["addAnomalyDetection", "anomaly_detection"],
      ["editAnomalyDetection", "anomaly_detection"],
      ["sloList", "anomaly_detection"],
      ["addSlo", "anomaly_detection"],
      ["importSlo", "anomaly_detection"],
      ["editSlo", "anomaly_detection"],
      ["sloDetail", "anomaly_detection"],
      ["pipelines", "pipelines"],
      ["pipelineEditor", "pipelines"],
      ["createPipeline", "pipelines"],
      ["importPipeline", "pipelines"],
      ["pipelineHistory", "pipelines"],
      ["pipelineBackfill", "pipelines"],
      ["RUM", "rum"],
      ["Sessions", "rum"],
      ["SessionViewer", "rum"],
      ["ErrorTracking", "rum"],
      ["SourceMaps", "rum"],
      ["UploadSourceMaps", "rum"],
      ["RumPerformance", "rum"],
      ["rumPerformanceWebVitals", "rum"],
      [PA_ROUTES.shell, "product_analytics"],
      [PA_ROUTES.funnels, "product_analytics"],
      [PA_ROUTES.eventNew, "product_analytics"],
      [PA_ROUTES.eventEdit, "product_analytics"],
      ["dbmDatabases", "db_monitoring"],
      ["dbmDeadlocks", "db_monitoring"],
      ["dbmQueryDetail", "db_monitoring"],
      ["profiles", "continuous_profiling"],
      ["infraKubernetes", "kubernetes_monitoring"],
      ["infraKubernetes2", "kubernetes_monitoring"],
      ["infraHosts", "host_monitoring"],
      ["alertDestinations", "alerts"],
      ["alertTemplates", "alerts"],
      ["traces", "traces"],
      ["traceDetails", "traces"],
      ["sessionDetails", "traces"],
      ["metrics", "metrics"],
    ])("tags %s with meta.licenseFeature %s", (name, feature) => {
      expect(findRoute(useRoutes().homeChildRoutes, name).meta.licenseFeature).toBe(feature);
    });

    it("tags the Database Monitoring shell itself", () => {
      expect(shell("infra/databases").meta.licenseFeature).toBe("db_monitoring");
    });

    it.each([
      "pipeline",
      "functionList",
      "importFunction",
      "enrichmentTables",
      "logs",
      "logstreams",
    ])("leaves %s untagged", (name) => {
      expect(findRoute(useRoutes().homeChildRoutes, name).meta?.licenseFeature).toBeUndefined();
    });

    it.each(["logs", "searchJobInspector", "searchHistory", "searchScheduler", "streamExplorer"])(
      "locks %s by its stream_type query instead of a static key",
      (name) => {
        const { meta } = findRoute(useRoutes().homeChildRoutes, name);
        expect(meta.licenseFeatureFromStreamType).toBe(true);
        expect(meta.licenseFeature).toBeUndefined();
      },
    );

    it("leaves the logged-out public dashboard untagged", () => {
      const route = useRoutes().parentRoutes.find((r: any) => r.name === "publicDashboard");
      expect(route.meta.licenseFeature).toBeUndefined();
    });

    it("opens a locked Database Monitoring section though its flag is off", () => {
      const next = enterShell("infra/databases", {
        database_monitoring_enabled: false,
        features: { db_monitoring: "locked" },
      });
      expect(next).toHaveBeenCalledWith();
    });

    it("still sends a hidden Database Monitoring section to traces", () => {
      const next = enterShell("infra/databases", {
        database_monitoring_enabled: false,
        features: { db_monitoring: "hidden" },
      });
      expect(next).toHaveBeenCalledWith({ name: "traces", query: { org_identifier: "acme" } });
    });

    it("opens locked profiles though profiling is off, and still bounces hidden ones", () => {
      expect(
        enterShell("profiles", {
          profiling_enabled: false,
          features: { continuous_profiling: "locked" },
        }),
      ).toHaveBeenCalledWith();
      expect(
        enterShell("profiles", {
          profiling_enabled: false,
          features: { continuous_profiling: "hidden" },
        }),
      ).toHaveBeenCalledWith({ name: "home", query: { org_identifier: "acme" } });
    });

    it("sends the old public links URL to the rail entry, or to the list when the feature is off", () => {
      const previous = store.state.zoConfig;
      const run = (zoConfig: Record<string, unknown>) => {
        store.state.zoConfig = zoConfig;
        return findRoute(useRoutes().homeChildRoutes, "publicDashboardLinks").redirect({
          query: { org_identifier: "acme" },
        });
      };
      const rail = {
        name: "dashboards",
        query: { org_identifier: "acme", folder: PUBLIC_LINKS_FOLDER_ID },
      };
      try {
        expect(run({ public_dashboards_enabled: true })).toEqual(rail);
        expect(run({})).toEqual(rail);
        expect(
          run({ public_dashboards_enabled: false, features: { dashboards: "locked" } }),
        ).toEqual(rail);
        expect(
          run({ public_dashboards_enabled: false, features: { dashboards: "hidden" } }),
        ).toEqual({ name: "dashboards", query: { org_identifier: "acme" } });
      } finally {
        store.state.zoConfig = previous;
      }
    });
  });

  // the paywall predicate treats a matched beforeEnter as proof that routeGuard runs there.
  describe("paywall guard proxy (A-27)", () => {
    const EXPIRED_MICROS = (Date.now() - 30 * 24 * 60 * 60 * 1000) * 1000;

    const flatten = (routes: any[], prefix = ""): any[] =>
      routes.flatMap((r) => {
        const path = r.path.startsWith("/") ? r.path : `${prefix}/${r.path}`.replace(/\/+/g, "/");
        return [{ ...r, fullPath: path }, ...(r.children ? flatten(r.children, path) : [])];
      });

    // Runs the chain the way vue-router does on entering from outside: every record's beforeEnter, parent first.
    const chainReachesRouteGuard = (resolved: any): boolean => {
      vi.mocked(routeGuard).mockClear();
      let to = resolved;
      for (let hop = 0; hop < 3; hop++) {
        let redirect: any = null;
        for (const record of to.matched) {
          if (typeof record.beforeEnter !== "function") continue;
          record.beforeEnter(to, {}, (arg?: any) => {
            if (arg && typeof arg === "object" && arg.name) redirect = arg;
          });
          if (redirect) break;
        }
        if (vi.mocked(routeGuard).mock.calls.length) return true;
        // Only a self-redirect (traces canonicalising its tab query) is followed; a different route is a feature gate.
        if (!redirect || redirect.name !== to.name) return false;
        to = { ...to, query: redirect.query ?? to.query };
      }
      return false;
    };

    let previousZoConfig: any;

    beforeEach(() => {
      config.isEnterprise = "true";
      config.isCloud = "true";
      previousZoConfig = store.state.zoConfig;
      store.state.zoConfig = {
        ...(store.state.zoConfig ?? {}),
        database_monitoring_enabled: true,
        public_dashboards_enabled: true,
      };
    });

    afterEach(() => {
      store.state.zoConfig = previousZoConfig;
    });

    it("mutes a home child route exactly when its guard chain reaches routeGuard and the paywall applies", () => {
      const { parentRoutes, homeChildRoutes } = useRoutes();
      const catchAll = homeChildRoutes.find((r: any) => r.path === "/:catchAll(.*)*");
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          ...parentRoutes,
          {
            path: "/",
            component: { name: "Layout" },
            children: homeChildRoutes.filter((r: any) => r !== catchAll),
          },
          catchAll,
        ],
      });
      const candidates = flatten(homeChildRoutes).filter(
        (r) => r.name && r !== catchAll && !r.fullPath.includes(":"),
      );
      expect(candidates.length).toBeGreaterThan(30);

      const mismatches = candidates
        .map((r) => {
          const resolved = router.resolve({
            path: r.fullPath,
            query: { org_identifier: "default" },
          });
          const muted = isPaywalledDestination(EXPIRED_MICROS, resolved);
          const blocked =
            chainReachesRouteGuard(resolved) && shouldPaywallRoute(EXPIRED_MICROS, resolved.name);
          return muted === blocked
            ? null
            : `${String(resolved.name)}: muted=${muted} blocked=${blocked}`;
        })
        .filter((line): line is string => line !== null);
      expect(mismatches).toEqual([]);
    });
  });

  describe("allowOnEmptyData", () => {
    it.each(["home", "logs", "metrics", "traces", "dashboards"])(
      "opens %s on an empty org",
      (name) => {
        const { homeChildRoutes } = useRoutes();
        expect(findRoute(homeChildRoutes, name).meta.allowOnEmptyData).toBe(true);
      },
    );

    it.each(["viewDashboard", "searchJobInspector"])("keeps the empty-data guard on %s", (name) => {
      const { homeChildRoutes } = useRoutes();
      expect(findRoute(homeChildRoutes, name).meta?.allowOnEmptyData).toBeUndefined();
    });
  });
});

describe("useRoutes lazy loading", () => {
  // An eager route component lands in the entry bundle the login page downloads.
  it("lazy-loads every route component except Login", () => {
    const { parentRoutes, homeChildRoutes } = useRoutes();
    const walk = (routes: any[]): void =>
      routes.forEach((route) => {
        if (route.component && route.component !== Login) {
          expect(typeof route.component, route.path).toBe("function");
        }
        if (route.children) walk(route.children);
      });
    walk([...parentRoutes, ...homeChildRoutes]);
  });

  it("loads the sign-in page only when a sign-in route opens", async () => {
    const { parentRoutes } = useRoutes();
    for (const path of ["/login", "/cb", "/logout"]) {
      const component = parentRoutes.find((r: any) => r.path === path).component;
      expect(typeof component, path).toBe("function");
      expect((await component()).default, path).toBe(Login);
    }
  });

  it("hands a failed sign-in page chunk to the router error handler", async () => {
    const login = useRoutes().parentRoutes.find((r: any) => r.path === "/login");
    vi.doMock("@/views/Login.vue", () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    try {
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: "/", component: { template: "<div />" } }, login],
      });
      const onError = vi.fn();
      router.onError(onError);
      await router.push("/");
      await router.push("/login").catch(() => {});
      expect(onError).toHaveBeenCalledTimes(1);
      expect(router.currentRoute.value.path).toBe("/");
    } finally {
      vi.doMock("@/views/Login.vue", () => ({ default: Login }));
    }
  });
});
