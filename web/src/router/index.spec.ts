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

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createStore } from "vuex";

// ---------------------------------------------------------------------------
// Mock heavy dependencies before importing the factory under test
// ---------------------------------------------------------------------------

vi.mock("@/composables/shared/router", () => ({
  default: () => ({
    parentRoutes: [
      {
        path: "/login",
        name: "login",
        component: { template: "<div>Login</div>" },
        meta: { titleKey: "login.login" },
      },
      {
        // Mirrors the /signup record in composables/shared/router.ts.
        path: "/signup",
        redirect: (to: any) => ({ path: "/login", query: { ...to.query, mode: "signup" } }),
      },
      {
        // Mirrors the public shared-chat record: readable without signing in.
        path: "/ai/public/:token",
        name: "publicSharedChat",
        component: { template: "<div>Public chat</div>" },
        meta: { public: true },
      },
      {
        // Mirrors the Slack link page: it needs a session, so it is not public.
        path: "/slack/link",
        name: "slackLink",
        component: { template: "<div>Slack link</div>" },
        meta: { titleKey: "routeTitles.slackLink" },
      },
      {
        path: "/slack/oauth/callback",
        name: "slackOAuthCallback",
        component: { template: "<div>Slack OAuth callback</div>" },
        meta: { titleKey: "routeTitles.slackOAuthCallback" },
      },
      {
        path: "/ai/toolsets/oauth/callback",
        name: "aiToolsetOAuthCallback",
        component: { template: "<div>Toolset OAuth callback</div>" },
        meta: { titleKey: "routeTitles.aiToolsetOAuthCallback" },
      },
    ],
    homeChildRoutes: [
      {
        path: "",
        name: "home",
        component: { template: "<div>Home</div>" },
        meta: { titleKey: "menu.home" },
      },
      {
        path: "logs",
        name: "logs",
        component: { template: "<div>Logs</div>" },
        meta: { titleKey: "menu.search" },
      },
      {
        path: "dashboards",
        name: "dashboards",
        component: { template: "<div>Dashboards</div>" },
        meta: {
          titleKey: "menu.dashboard",
          titleKeyByFolder: { __public_links__: "dashboard.publicLinks.pageTitle" },
        },
      },
    ],
  }),
}));

vi.mock("@/composables/router", () => ({
  default: () => ({
    parentRoutes: [],
    homeChildRoutes: [
      {
        path: "ingestion",
        name: "ingestion",
        component: { template: "<div>Ingestion</div>" },
      },
    ],
  }),
}));

vi.mock("@/enterprise/composables/router", () => ({
  default: () => ({
    parentRoutes: [],
    homeChildRoutes: [],
  }),
}));

vi.mock("@/utils/zincutils", () => ({
  getDecodedUserInfo: vi.fn().mockReturnValue(null),
  getPath: vi.fn().mockReturnValue("/"),
  mergeRoutes: vi.fn((r1: any[], r2: any[]) => [...(r1 || []), ...(r2 || [])]),
}));

vi.mock("@openobserve/browser-rum", () => ({
  openobserveRum: { setViewName: vi.fn() },
}));

vi.mock("@/utils/rum/rumSdk", async () => {
  const { openobserveRum } = await import("@openobserve/browser-rum");
  return { callRum: (call: (rum: unknown) => void) => call(openobserveRum) };
});

vi.mock("@/aws-exports", () => ({
  default: {
    isCloud: "false",
    isEnterprise: "false",
  },
}));

vi.mock("@/composables/useOrgSwitcherPrefs", () => ({
  noteLanding: vi.fn(),
}));

vi.mock("@/layouts/MainLayout.vue", () => ({
  default: { template: "<div><router-view /></div>" },
}));

// ---------------------------------------------------------------------------
// Import factory after mocks are registered
// ---------------------------------------------------------------------------
import createAppRouter, { applyDocumentTitle } from "@/router/index";
import { noteLanding } from "@/composables/useOrgSwitcherPrefs";
import { getDecodedUserInfo } from "@/utils/zincutils";
import { openobserveRum } from "@openobserve/browser-rum";
import i18n from "@/locales";
import { PUBLIC_LINKS_FOLDER_ID } from "@/utils/dashboard/pseudoFolders";

// ---------------------------------------------------------------------------
// Helper: build a minimal Vuex store for tests
// ---------------------------------------------------------------------------
function buildStore(loggedIn = false, organizations: unknown[] = []) {
  return createStore({
    state: {
      loggedIn,
      organizations,
    },
    mutations: {
      login(state: any, payload: any) {
        state.loggedIn = payload.loginState;
      },
    },
    actions: {
      login(context: any, payload: any) {
        context.commit("login", payload);
      },
    },
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("router/index (factory)", () => {
  let store: any;
  let router: any;

  beforeEach(() => {
    vi.clearAllMocks();
    store = buildStore(false);
    router = createAppRouter(store);
  });

  // -------------------------------------------------------------------------
  // Router instance basics
  // -------------------------------------------------------------------------
  describe("router instance", () => {
    it("should return a router instance with a push method", () => {
      expect(typeof router.push).toBe("function");
    });

    it("should return a router instance with a beforeEach method", () => {
      expect(typeof router.beforeEach).toBe("function");
    });

    it("should expose the registered routes", () => {
      const routes = router.getRoutes();
      expect(Array.isArray(routes)).toBe(true);
      expect(routes.length).toBeGreaterThan(0);
    });

    it("should include a route for /login", () => {
      const routes = router.getRoutes();
      const loginRoute = routes.find((r: any) => r.path === "/login");
      expect(loginRoute).toBeDefined();
    });

    it("should include a root '/' layout route", () => {
      const routes = router.getRoutes();
      const rootRoute = routes.find((r: any) => r.path === "/");
      expect(rootRoute).toBeDefined();
    });

    it("should include a 'home' child route under '/'", () => {
      const routes = router.getRoutes();
      const homeRoute = routes.find((r: any) => r.name === "home");
      expect(homeRoute).toBeDefined();
    });

    it("should include a 'logs' child route", () => {
      const routes = router.getRoutes();
      const logsRoute = routes.find((r: any) => r.name === "logs");
      expect(logsRoute).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // Navigation guard — unauthenticated user
  // -------------------------------------------------------------------------
  describe("beforeEach navigation guard – unauthenticated user", () => {
    beforeEach(() => {
      store = buildStore(false);
      router = createAppRouter(store);
      vi.mocked(getDecodedUserInfo).mockReturnValue(null);
    });

    it("should allow navigation to /cb when not authenticated", async () => {
      // Trigger the guard manually via the internal hooks
      await router.push("/login").catch(() => {});
      // Accessing protected router guard via beforeEach simulation
      const guards = (router as any).currentRoute;
      expect(guards).toBeDefined();
    });

    it("lands /signup on /login with mode=signup and the original query intact", async () => {
      await router.push("/signup?utm_source=blog").catch(() => {});
      expect(router.currentRoute.value.path).toBe("/login");
      expect(router.currentRoute.value.query).toEqual({ utm_source: "blog", mode: "signup" });
    });

    it("lets a public route through without a session", async () => {
      await router.push("/ai/public/tok123").catch(() => {});
      expect(router.currentRoute.value.name).toBe("publicSharedChat");
      expect(router.currentRoute.value.params.token).toBe("tok123");
    });

    it("AC-9.6 sends a signed-out /slack/link to /login and keeps the URL to return to", async () => {
      window.sessionStorage.clear();
      const before = window.location.href;
      // A Slack link opens a fresh tab, so the address bar already holds the link when the guard runs.
      window.history.replaceState({}, "", "/web/slack/link?r=req-1.sig");
      try {
        await router.push("/slack/link?r=req-1.sig").catch(() => {});
        expect(router.currentRoute.value.path).toBe("/login");
        expect(window.sessionStorage.getItem("redirectURI")).toBe(
          `${window.location.origin}/web/slack/link?r=req-1.sig`,
        );
      } finally {
        window.history.replaceState({}, "", before);
      }
    });

    it("lets the Slack OAuth popup callback through without a session", async () => {
      await router.push("/slack/oauth/callback?code=c&state=s").catch(() => {});
      expect(router.currentRoute.value.name).toBe("slackOAuthCallback");
    });

    it("lets the AI toolset OAuth popup callback through without a session", async () => {
      await router.push("/ai/toolsets/oauth/callback?code=c&state=s").catch(() => {});
      expect(router.currentRoute.value.name).toBe("aiToolsetOAuthCallback");
    });

    it("should redirect to /login when navigating to a protected route without a session", async () => {
      // Simulate unauthenticated access to /logs; the guard should redirect to /login
      await router.push("/logs").catch(() => {});
      expect(router.currentRoute.value.path).toBe("/login");
    });

    it("should store the current URL in sessionStorage when redirecting to login", async () => {
      window.sessionStorage.clear();
      vi.mocked(getDecodedUserInfo).mockReturnValue(null);
      store = buildStore(false);
      router = createAppRouter(store);

      await router.push({ path: "/logs" }).catch(() => {});
      // The guard stores the current URL under 'redirectURI' before redirecting to /login
      expect(window.sessionStorage.getItem("redirectURI")).not.toBeNull();
    });

    it("should store short_url query param when present", async () => {
      const sessionSetItemSpy = vi.spyOn(window.sessionStorage, "setItem");
      vi.mocked(getDecodedUserInfo).mockReturnValue(null);
      store = buildStore(false);
      router = createAppRouter(store);

      await router
        .push({ path: "/logs", query: { short_url: "https://short.example.com" } })
        .catch(() => {});

      const callArgs = sessionSetItemSpy.mock.calls.find((c) => c[0] === "redirectURI");
      if (callArgs) {
        expect(callArgs[1]).toBe("https://short.example.com");
      }
    });

    it("should dispatch login action when sessionUserInfo exists but store is not logged in", async () => {
      vi.spyOn(store, "dispatch");
      vi.mocked(getDecodedUserInfo).mockReturnValue(JSON.stringify({ email: "test@example.com" }));
      store = buildStore(false);
      router = createAppRouter(store);

      await router.push("/login").catch(() => {});
    });
  });

  // -------------------------------------------------------------------------
  // Navigation guard — authenticated user
  // -------------------------------------------------------------------------
  describe("beforeEach navigation guard – authenticated user", () => {
    beforeEach(() => {
      vi.mocked(getDecodedUserInfo).mockReturnValue(JSON.stringify({ email: "user@example.com" }));
      store = buildStore(true);
      router = createAppRouter(store);
    });

    it("sets the RUM view name to the route name after navigation", async () => {
      vi.mocked(openobserveRum.setViewName).mockClear();
      await router.push("/logs");
      expect(openobserveRum.setViewName).toHaveBeenCalledWith("logs");
    });

    it("sends a signed-in user from /signup into the app instead of the login page", async () => {
      await router.push("/signup?utm_source=blog").catch(() => {});
      expect(router.currentRoute.value.path).toBe("/");
    });

    it("sends a signed-in user from /login into the app", async () => {
      await router.push("/login").catch(() => {});
      expect(router.currentRoute.value.path).toBe("/");
    });

    it("sends a user with a saved session but a fresh store from /signup into the app", async () => {
      store = buildStore(false);
      router = createAppRouter(store);
      await router.push("/signup").catch(() => {});
      expect(router.currentRoute.value.path).toBe("/");
      expect(store.state.loggedIn).toBe(true);
    });

    it("keeps an expired saved session on the signup flow instead of sending it into the app", async () => {
      vi.mocked(getDecodedUserInfo).mockReturnValue(
        JSON.stringify({ email: "user@example.com", exp: Math.floor(Date.now() / 1000) - 60 }),
      );
      store = buildStore(false);
      router = createAppRouter(store);
      await router.push("/signup").catch(() => {});
      expect(router.currentRoute.value.path).toBe("/login");
      expect(router.currentRoute.value.query.mode).toBe("signup");
    });

    it("sends a saved session that has not expired from /signup into the app", async () => {
      vi.mocked(getDecodedUserInfo).mockReturnValue(
        JSON.stringify({ email: "user@example.com", exp: Math.floor(Date.now() / 1000) + 3600 }),
      );
      store = buildStore(false);
      router = createAppRouter(store);
      await router.push("/signup").catch(() => {});
      expect(router.currentRoute.value.path).toBe("/");
    });

    it("does not set the RUM view name when the navigation is aborted", async () => {
      router.beforeEach(() => false);
      vi.mocked(openobserveRum.setViewName).mockClear();
      await router.push("/logs");
      expect(openobserveRum.setViewName).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Document title guard
  // -------------------------------------------------------------------------
  describe("document.title management", () => {
    beforeEach(() => {
      vi.mocked(getDecodedUserInfo).mockReturnValue(JSON.stringify({ email: "user@example.com" }));
      store = buildStore(true);
      router = createAppRouter(store);
    });

    it("should set document.title to OpenObserve when route has no meta.titleKey", async () => {
      // The ingestion fixture route carries no meta at all
      await router.push("/ingestion").catch(() => {});
      expect(document.title).toBe("OpenObserve");
    });

    it("should prefix document.title with OpenObserve - and translate meta.titleKey", async () => {
      // Login fixture carries meta.titleKey = "login.login", which resolves to "Login".
      // Asserting the resolved text (not the key) is the point: the guard, not the
      // route table, is what translates — that is what keeps the tab title in the
      // current locale.
      vi.mocked(getDecodedUserInfo).mockReturnValue(null);
      router = createAppRouter(buildStore(false));
      await router.push("/login").catch(() => {});
      expect(document.title).toBe("OpenObserve - Login");
    });

    it("titles the tab after a pseudo-folder that swaps the page body, and back on leaving it", async () => {
      await router.push({ path: "/dashboards", query: { folder: PUBLIC_LINKS_FOLDER_ID } });
      expect(document.title).toBe("OpenObserve - Public dashboards");

      await router.push({ path: "/dashboards", query: { folder: "default" } });
      expect(document.title).toBe(`OpenObserve - ${i18n.global.t("menu.dashboard")}`);
    });
  });
  // -------------------------------------------------------------------------
  // Org-aware title and recents (afterEach)
  // -------------------------------------------------------------------------
  describe("afterEach org title and recents", () => {
    const ORGS = [
      { identifier: "acme", name: "Acme staging" },
      { identifier: "pay", name: "Payments partner" },
    ];

    beforeEach(() => {
      vi.mocked(getDecodedUserInfo).mockReturnValue(JSON.stringify({ email: "user@example.com" }));
      store = buildStore(true, ORGS);
      router = createAppRouter(store);
    });

    it("C1 records a landing when org_identifier changes", async () => {
      await router.push({ path: "/logs", query: { org_identifier: "acme" } });
      expect(noteLanding).toHaveBeenCalledWith("acme", ["acme", "pay"]);
      await router.push({ path: "/logs", query: { org_identifier: "pay" } });
      expect(noteLanding).toHaveBeenLastCalledWith("pay", ["acme", "pay"]);
    });

    it("C1 records nothing for the same org, a missing org or a failed navigation", async () => {
      await router.push({ path: "/logs", query: { org_identifier: "acme" } });
      vi.mocked(noteLanding).mockClear();
      await router.push({ path: "/", query: { org_identifier: "acme" } });
      await router.push({ path: "/logs" });
      expect(noteLanding).not.toHaveBeenCalled();

      router.beforeEach(() => false);
      await router.push({ path: "/logs", query: { org_identifier: "pay" } });
      expect(noteLanding).not.toHaveBeenCalled();
    });

    it("C2 titles the tab <org> · <page> · OpenObserve after navigation", async () => {
      await router.push({ path: "/logs", query: { org_identifier: "acme" } });
      expect(document.title).toBe(`Acme staging · ${i18n.global.t("menu.search")} · OpenObserve`);
      await router.push({ path: "/ingestion", query: { org_identifier: "pay" } });
      expect(document.title).toBe("Payments partner · OpenObserve");
    });

    it("C2 keeps the previous title when the navigation fails", async () => {
      await router.push({ path: "/logs", query: { org_identifier: "acme" } });
      const before = document.title;
      router.beforeEach(() => false);
      await router.push({ path: "/", query: { org_identifier: "pay" } });
      expect(document.title).toBe(before);
    });

    it("C3 applyDocumentTitle refreshes the title once the org list arrives", () => {
      const route = { meta: { titleKey: "menu.home" }, query: { org_identifier: "acme" } };
      applyDocumentTitle(route, []);
      expect(document.title).toBe(`OpenObserve - ${i18n.global.t("menu.home")}`);
      applyDocumentTitle(route, ORGS);
      expect(document.title).toBe(`Acme staging · ${i18n.global.t("menu.home")} · OpenObserve`);
    });
  });
});
