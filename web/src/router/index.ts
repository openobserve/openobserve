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

import { createRouter, createWebHistory } from "vue-router";
import { getDecodedUserInfo } from "@/utils/auth";
import { getPath, mergeRoutes } from "@/utils/pathUtils";
import { gt } from "@/types/i18n";
import { callRum } from "@/utils/rum/rumSdk";
import config from "@/aws-exports";
import { buildDocumentTitle } from "@/utils/orgSwitcherList";
import { noteLanding } from "@/composables/useOrgSwitcherPrefs";
// eslint-disable-next-line no-restricted-imports -- the pure barrel's side-effect imports would land in the entry chunk
import { noteNavigation } from "@/composables/assistant/fullThreadRoute";

import userCloudRoutes from "@/enterprise/composables/router";
import userRoutes from "@/composables/shared/router";
import useOSRoutes from "@/composables/router";

export default function (store: any) {
  let { parentRoutes, homeChildRoutes } = userRoutes();

  let envRoutes: any;
  if (config.isCloud == "true" || config.isEnterprise == "true") {
    envRoutes = userCloudRoutes();
  } else {
    envRoutes = useOSRoutes();
  }

  // parentRoutes = parentRoutes.concat(envRoutes.parentRoutes);
  // homeChildRoutes = homeChildRoutes.concat(envRoutes.homeChildRoutes);
  parentRoutes = mergeRoutes(parentRoutes, envRoutes.parentRoutes);
  homeChildRoutes = mergeRoutes(homeChildRoutes, envRoutes.homeChildRoutes);

  // Merge enterprise pipeline children (eval templates, etc.) as direct children of pipeline
  if (envRoutes.pipelineChildren) {
    const pipelineRoute = homeChildRoutes.find((r: any) => r.path === "pipeline");
    if (pipelineRoute) {
      pipelineRoute.children = mergeRoutes(
        pipelineRoute.children || [],
        envRoutes.pipelineChildren,
      );
    }
  }

  // Filter out catchall route from homeChildRoutes
  const catchAllRoute = homeChildRoutes.find((r: any) => r.path === "/:catchAll(.*)*");
  const nonCatchAllRoutes = homeChildRoutes.filter((r: any) => r.path !== "/:catchAll(.*)*");

  const routes = [
    ...parentRoutes,
    {
      path: "/",
      component: () => import("@/layouts/MainLayout.vue"),
      children: [...nonCatchAllRoutes],
    },
    // Add catchall at the end to match any unmatched routes
    ...(catchAllRoute ? [catchAllRoute] : []),
  ];

  interface RouterMap {
    history: any;
    routes: any;
  }
  const routerMap: RouterMap = {
    history: createWebHistory(getPath()),
    // history: createWebHistory(window.location.pathname),
    routes: routes,
  };

  const router = createRouter(routerMap);

  router.beforeEach((to: any, from: any, next: any) => {
    const isAuthenticated = store.state.loggedIn;

    // Public routes (unauthenticated viewer plane) opt out of the auth guard
    // entirely — never redirect an anonymous visitor to /login.
    if (to.meta && to.meta.public) {
      next();
      return;
    }

    // A signed-in user has no use for the login page; /signup lands here via its redirect.
    if (to.path === "/login") {
      let hasSession = isAuthenticated;
      if (!hasSession) {
        const savedSession = getDecodedUserInfo();
        const savedUserInfo = savedSession ? JSON.parse(String(savedSession)) : null;
        // An expired saved session would bounce through the 401 reload and lose ?mode=signup.
        if (savedUserInfo && !(savedUserInfo.exp && savedUserInfo.exp * 1000 < Date.now())) {
          store.dispatch("login", { loginState: true, userInfo: savedUserInfo });
          hasSession = true;
        }
      }
      if (hasSession) {
        next({ path: "/", replace: true });
        return;
      }
    }

    if (
      !isAuthenticated &&
      (to.meta?.public === true ||
        to.path === "/cb" ||
        to.path === "/web/cb" ||
        to.path === "/slack/oauth/callback" ||
        to.path === "/web/slack/oauth/callback" ||
        to.path === "/ai/toolsets/oauth/callback" ||
        to.path === "/web/ai/toolsets/oauth/callback")
    ) {
      next();
    } else if (!isAuthenticated) {
      const sessionUserInfo = getDecodedUserInfo();

      if (
        to.path !== "/login" &&
        to.path !== "/cb" &&
        to.path != "/web/cb" &&
        sessionUserInfo === null
      ) {
        if (to.path !== "/logout" && to.path !== "/cb" && to.path != "/web/cb") {
          // If query params contain short_url, store that URL; else store the
          // current URL. Needed for the short URL feature: after login the user
          // is redirected to the stored short URL.
          if (Object.hasOwn(to.query, "short_url")) {
            window.sessionStorage.setItem("redirectURI", to.query.short_url);
          } else {
            window.sessionStorage.setItem("redirectURI", window.location.href);
          }
        }
        next({ path: "/login" });
      } else {
        if (sessionUserInfo !== null) {
          const userInfo = JSON.parse(String(sessionUserInfo));
          store.dispatch("login", {
            loginState: true,
            userInfo: userInfo,
          });
        }
        next();
      }
    } else {
      getDecodedUserInfo();
      next();
    }
  });

  // Route names keep RUM view names low-cardinality; paths embed entity ids.
  router.afterEach((to: any, from: any, failure: any) => {
    if (!failure && to.name) {
      // Only the name is captured, so a queued call does not keep the route object alive.
      const viewName = String(to.name);
      callRum((rum) => rum.setViewName(viewName));
    }
    if (failure) return;
    noteNavigation(to, from);
    const organizations = store.state.organizations ?? [];
    applyDocumentTitle(to, organizations);
    // Recents come from confirmed landings, so links, reloads and logins count, and declined switches do not.
    const orgId = to.query?.org_identifier;
    if (typeof orgId === "string" && orgId && orgId !== from.query?.org_identifier) {
      noteLanding(
        orgId,
        organizations.map((o: { identifier: string }) => o.identifier),
      );
    }
  });
  return router;
}

/** Sets the tab title from the route's page name and the org it is scoped to. */
export function applyDocumentTitle(
  to: { meta?: Record<string, any>; query?: Record<string, any> },
  organizations: readonly { identifier: string; name?: string }[],
): void {
  // Resolve the i18n titleKey per navigation (module-scope route tables would freeze the locale); `gt` works outside setup.
  const titleKey =
    to.meta?.titleKeyByTab?.[to.query?.tab] ??
    to.meta?.titleKeyByFolder?.[to.query?.folder] ??
    to.meta?.titleKey;
  const routeTitle: string | undefined = titleKey ? gt(titleKey) : to.meta?.title;
  const orgName = organizations.find((o) => o.identifier === to.query?.org_identifier)?.name;
  document.title = buildDocumentTitle(orgName || undefined, routeTitle || undefined);
}
