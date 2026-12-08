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

import { configFullQuery, configQuery, isFullConfigLoaded } from "@/services/config.queries";
import { orgSettingsQuery } from "@/services/organizations.queries";
import { prefetchOrgList } from "@/services/organizations";
import { getDecodedUserInfo } from "@/utils/auth";
import { createApp } from "vue";
import { VueQueryPlugin } from "@tanstack/vue-query";
import store from "./stores";
import App from "./App.vue";
import createRouter from "./router";
import { prefetchPageChunk, whenFirstPageLoaded } from "./router/lazyPage";
import { orgOverviewQuery } from "@/services/overview.queries";
import i18n, {
  applyDocumentLocale,
  getLocale,
  loadLazyLocaleBlocks,
  loadLocaleMessages,
} from "./locales";
import "./styles/tailwind.css";
import "./styles/rtl.css";
// Global generated-content stylesheet: syntax classes (.log-key, .log-string, …)
// applied to v-html-highlighted log output across logs/traces/RUM. Loaded once
// here instead of re-@imported inside each consumer's <style> block.
import "./assets/styles/log-highlighting.css";
import config from "./aws-exports";

import { useReo } from "./services/reodotdev_analytics";
import { contextRegistry, createDefaultContextProvider } from "./composables/contextProviders";
import { buildVersionChecker, isChunkLoadError } from "./utils/buildVersionChecker";
import { queryClient, setMutationNotifier } from "./composables/query/queryClient";
import { toast } from "@/lib/feedback/Toast/useToast";
import { bootstrapTheme } from "@/utils/themeManager";
import { raw } from "@/types/i18n";
import { bindAccess } from "@/composables/useAccessStore";
import { installFetchLicenseReceiver } from "@/services/licenseDenialReceiver";
import { captureInviteProof } from "@/utils/inviteProof";

installFetchLicenseReceiver();
// Before the router, whose sign-in redirect saves the current URL.
captureInviteProof();

// Apply the resolved theme synchronously before the app mounts so the first
// paint already uses the correct colors (no flash of the base stylesheet theme).
bootstrapTheme();

const activeLocale = getLocale();
applyDocumentLocale(activeLocale);

// The assistant's sheet needs the on-screen keyboard to resize the layout.
document
  .querySelector('meta[name="viewport"]')
  ?.setAttribute(
    "content",
    "width=device-width, initial-scale=1.0, interactive-widget=resizes-content",
  );

const app = createApp(App);
const router = createRouter(store);

app.use(i18n);

// const router = createRouter(store);
app.use(store).use(router);
// Bound before mount: a 403 while the layout still shows its skeleton has no boundary to bind it yet.
bindAccess(router, store);

app.use(VueQueryPlugin, { queryClient });

// Mutation success/error feedback. Injected rather than imported by the query
// client so that module stays free of UI and i18n at runtime.
setMutationNotifier((variant, message) => toast({ variant, message }));

// Initialize default context provider globally
const defaultProvider = createDefaultContextProvider(router, store);
contextRegistry.register("default", defaultProvider);

const { reoInit } = useReo();

// app.use(SearchPlugin);

// Unauthenticated bootstrap payload: only what the login page needs. The full
// configuration is fetched authenticated (per org) once the user is signed in.
interface ConfigResponse {
  data?: {
    telemetry_enabled?: boolean;
    build_type?: string;
    commit_hash?: string;
  };
}

const getConfig = async () => {
  // Seeds the shared bootstrap `/config` query — Login and the version checker
  // read the same cached entry instead of each issuing their own request. The
  // authenticated full config is a separate entry (`configFullQuery`), fetched
  // per org once the user is signed in.
  await queryClient.fetchQuery(configQuery()).then((data: ConfigResponse["data"]) => {
    const res: ConfigResponse = { data };
    if (!res.data) return;

    // Never clobber the authenticated full config with the bootstrap subset if
    // the full fetch (MainLayout) happens to resolve first.
    if (!isFullConfigLoaded(store.state.zoConfig)) {
      store.dispatch("setConfig", res.data);
    }
    config.enableAnalytics = res.data.telemetry_enabled?.toString() ?? "false";

    // Store initial commit hash for version checking
    if (res.data.commit_hash) {
      buildVersionChecker.setInitialVersion(res.data.commit_hash);
    }
    startAssistantOffPublicShare(res.data.commit_hash?.slice(0, 12) ?? "unknown");
  });
};

const PUBLIC_SHARE_PATH = /(?:^|\/)ai\/public\//;

let assistantStarted = false;
let markAppMounted: () => void = () => {};
const appMounted = new Promise<void>((resolve) => (markAppMounted = resolve));

// A public shared page never loads the runtime; leaving it for the app starts it then.
function startAssistantOffPublicShare(uiVersion: string) {
  const start = () => {
    if (assistantStarted) return;
    assistantStarted = true;
    // After the first page paints, so its ~40 chunks never queue ahead of the layout's on a slow network.
    void appMounted
      .then(() => whenFirstPageLoaded(router))
      .then(() =>
        // A failed chunk load leaves the assistant off; the rest of the app is unaffected.
        initAssistant(uiVersion).catch((err) =>
          console.error("Assistant runtime failed to load", err),
        ),
      );
  };
  if (!PUBLIC_SHARE_PATH.test(window.location.pathname)) return start();
  const stop = router.afterEach((to) => {
    if (PUBLIC_SHARE_PATH.test(to.path)) return;
    stop();
    start();
  });
}

// Dynamic imports keep the assistant runtime out of the entry chunk.
async function initAssistant(uiVersion: string) {
  const [{ assistantStore }, { setAssistantTelemetryContext }, share] = await Promise.all([
    import("@/composables/assistant"),
    import("@/services/assistantAnalytics"),
    import("@/components/ai-assistant/share/chatShare"),
  ]);
  assistantStore.init({
    getOrg: () => {
      const org = store.state.selectedOrganization;
      return org?.identifier ? { identifier: org.identifier, name: org.label ?? "" } : null;
    },
    getUser: () => {
      const email = (store.state.userInfo as { email?: string })?.email;
      const role = (store.state.currentuser as { role?: string })?.role ?? "";
      return email ? { email, role } : null;
    },
    getConfig: () => {
      const zo = store.state.zoConfig;
      if (typeof zo?.ai_enabled !== "boolean") return null;
      return {
        aiEnabled: zo.ai_enabled,
        rbacEnabled: zo.rbac_enabled !== false,
        persistence: share.isChatPersistenceEnabled(zo),
        sharing: share.isChatSharingEnabled(zo),
        publicLinks: share.isPublicChatEnabled(zo),
        publicMaxExpiryDays: share.publicMaxExpirySecs(zo) / 86_400,
        rcaEnabled: zo.rca_enabled === true,
      };
    },
    isOrgAdmin: () => share.orgAdminFlag(store.state),
    getOrganizations: () =>
      (store.state.organizations as { identifier?: string }[])
        .map((org) => org.identifier)
        .filter((id): id is string => !!id),
    router,
  });
  setAssistantTelemetryContext(assistantStore.telemetryContext(uiVersion));
}

// The layout's first calls start once /config lands (the 401 handler reads sso_enabled), still before the layout chunk.
const startLayoutCalls = () => {
  if (getDecodedUserInfo() === null) return;
  const to = router.resolve(router.options.history.location);
  if (to.matched[0]?.path !== "/" || to.meta?.public) return;
  prefetchOrgList();
  const org = to.query.org_identifier;
  if (typeof org !== "string" || !org) return;
  void queryClient.prefetchQuery(orgSettingsQuery(org));
  void queryClient.prefetchQuery(configFullQuery(org));
};
getConfig().finally(startLayoutCalls);

// The page's chunks and Home's main call start with the layout, not after org settings and config; the page still renders in order.
const startPageEarly = () => {
  const route = router.currentRoute.value;
  for (const r of route.matched) prefetchPageChunk(r.components?.default);
  if (route.name !== "home") return;
  const stop = store.watch(
    (s) => s.selectedOrganization?.identifier as string | undefined,
    (org) => {
      if (!org) return;
      stop();
      if (router.currentRoute.value.name === "home") {
        void queryClient.prefetchQuery(orgOverviewQuery(org));
      }
    },
    { immediate: true },
  );
};

// ===== Smart Stale Build Detection (Industry Standard) =====
// Detects stale build errors (new deployment, old chunks deleted) and prompts user to refresh

// Track if notification is already shown to prevent duplicates
let staleNotificationShown = false;

// Helper: Show new version notification (only once)
function showNewVersionNotification() {
  if (staleNotificationShown) {
    return;
  }

  staleNotificationShown = true;
  toast({
    variant: "error",
    message: raw(i18n.global.t("common.chunkLoadErrorMsg")),
    timeout: 0, // Don't auto-dismiss
    action: {
      label: raw(i18n.global.t("common.refresh")),
      handler: () => {
        window.location.reload();
      },
    },
  });
}

// Handle resource load errors (script/link tags)
window.addEventListener(
  "error",
  async (event) => {
    const target = event.target as HTMLScriptElement | HTMLLinkElement;

    // Check if the error is from loading a script or stylesheet
    if (target && (target.tagName === "SCRIPT" || target.tagName === "LINK")) {
      const url =
        target.tagName === "SCRIPT"
          ? (target as HTMLScriptElement).src
          : (target as HTMLLinkElement).href;

      if (!url) return;

      // Only check for OpenObserve's own chunks (relative URLs or same origin)
      // Ignore external CDN resources (absolute URLs with different origins)
      const isOpenObserveResource = (() => {
        try {
          // Resolve relative URLs against current origin
          const resourceUrl = new URL(url, window.location.origin);
          // Only check resources from same origin
          return resourceUrl.origin === window.location.origin;
        } catch (e) {
          // Invalid URL - assume it's a relative path (OpenObserve resource)
          return true;
        }
      })();

      if (isOpenObserveResource) {
        // Smart detection: Check if it's stale build
        const isStale = await buildVersionChecker.isStaleResourceError();

        if (isStale) {
          showNewVersionNotification();
          event.preventDefault();
        }
      }
    }
  },
  true,
);

// Handle dynamic import errors (for code splitting)
router.onError(async (error) => {
  if (isChunkLoadError(error)) {
    // Smart detection: Check if it's stale build or network error
    const isStale = await buildVersionChecker.isStaleChunkError(error);

    if (isStale) {
      showNewVersionNotification();
    }
  }
});

// router.onError only sees route chunks; lazy components (e.g. the alert dialog) fail through Vite's preload hook.
window.addEventListener("vite:preloadError", async (event) => {
  if (
    isChunkLoadError(event.payload) &&
    (await buildVersionChecker.isStaleChunkError(event.payload))
  ) {
    showNewVersionNotification();
  }
});

// A non-English locale loads before the first render; en-us core is in the entry, so it mounts at once.
// A failed chunk falls back to the en-us messages (no console noise) and the app still mounts.
Promise.allSettled([loadLocaleMessages(activeLocale)]).finally(() => {
  app.mount("#app");
  markAppMounted();
  // After the layout chunk, so the rest of en-US never competes with the shell; pages await it.
  const loadRest = () => void loadLazyLocaleBlocks().catch(() => {});
  router.isReady().then(loadRest, loadRest);
  router.isReady().then(startPageEarly, () => {});
  // reo.js is not needed to render, but the login callback identifies the user and then leaves the page.
  const startReo = () => void reoInit();
  if (/\/cb\/?$/.test(window.location.pathname)) startReo();
  else if (typeof requestIdleCallback !== "undefined")
    requestIdleCallback(startReo, { timeout: 5000 });
  else setTimeout(startReo, 0);
});
