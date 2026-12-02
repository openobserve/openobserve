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

import {
  captureRecentResourceRequest,
  removeFailedResourceRequest,
  type RecentResourceRequest,
} from "@/components/commandPalette/useRecentlyViewed";
import store from "../stores";
import type { AxiosInstance } from "axios";
import axios from "axios";
import config from "../aws-exports";
import { expireSession } from "@/utils/sessionServices";
import {
  currentAccessRouteKey,
  noteAccessSuccess,
  recordForbidden,
} from "@/composables/useAccessStore";
import { usePasswordReset } from "@/composables/usePasswordReset";
import { isPasswordResetError } from "@/utils/passwordResetErrors";
import { receiveLicenseDenial } from "@/services/licenseDenialReceiver";

declare module "axios" {
  interface AxiosRequestConfig {
    /** The caller renders a 403 itself, so the access boundary does not record it. */
    skipAccessToast?: boolean;
    /** The caller handles the refusal itself, so the access boundary does not record the 403. */
    silentForbidden?: boolean;
    /** An assistant request that handles 401 itself, so it never takes the logout-and-reload branch. */
    assistantManaged?: boolean;
    /** A request that needs no session, so a 401 is the answer and never a logout or refresh. */
    anonymous?: boolean;
    /** Set on the one retry of an assistant request after an SSO refresh. */
    assistantRetried?: boolean;
    /** Route the request started on, so a late 403 is not pinned on the page the user moved to. */
    accessRouteKey?: string;
    startedAt?: number;
    recentResourceRequest?: RecentResourceRequest;
    /** Set on the retry after a token refresh, so a second 401 is not refreshed again. */
    _afterRefresh?: boolean;
  }
}

// Shared refresh state — ensures only one dex_refresh request is in-flight
// at a time across all axios instances and streaming fetch requests. All
// concurrent 401s wait on the same Promise and retry once it resolves.
let refreshPromise: Promise<void> | null = null;

// The one dex_refresh request in flight; assistant 401s share it without the logout-on-failure wrapper.
let dexRefreshPromise: Promise<void> | null = null;

const sharedDexRefresh = (): Promise<void> => {
  dexRefreshPromise ??= axios
    .create({ withCredentials: true, baseURL: store.state.API_ENDPOINT })
    .get("/config/dex_refresh")
    .then((res) => {
      if (res.status !== 200) return Promise.reject(new Error("Refresh returned non-200"));
      return undefined;
    })
    .finally(() => {
      dexRefreshPromise = null;
    });
  return dexRefreshPromise;
};

/** Whether this deployment refreshes an expired session through dex: self-hosted enterprise with SSO on. */
export const ssoRefreshable = (): boolean =>
  config.isCloud != "true" &&
  config.isEnterprise == "true" &&
  !!(store.state as any).zoConfig?.sso_enabled;

/** Refreshes the session for an assistant call; never logs out, clears storage or reloads (`00` §5.1). */
export const refreshSession = (): Promise<"refreshed" | "expired"> => {
  if (!ssoRefreshable()) return Promise.resolve("expired");
  return (refreshPromise ?? sharedDexRefresh()).then(
    () => "refreshed" as const,
    () => "expired" as const,
  );
};

// Exported so streaming (fetch-based) requests that bypass the axios interceptor
// can participate in the same token-refresh flow.
export const attemptTokenRefresh = (requestUrl: string = ""): Promise<void> => {
  // Avoid infinite loops for auth endpoints
  if (
    requestUrl.includes("/config/dex_login") ||
    requestUrl.includes("/config/dex_refresh") ||
    requestUrl.includes("/auth/login")
  ) {
    return Promise.reject(new Error("Cannot refresh: auth endpoint"));
  }

  if (config.isCloud == "true") {
    expireSession(store);
    return Promise.reject(new Error("Cloud environment: direct logout"));
  }

  if (ssoRefreshable()) {
    if (!refreshPromise) {
      const refreshInstance = axios.create({
        withCredentials: true,
        baseURL: store.state.API_ENDPOINT,
      });
      refreshPromise = sharedDexRefresh()
        .catch(() => {
          return refreshInstance
            .get("/config/logout")
            .finally(() => expireSession(store))
            .then(() => Promise.reject(new Error("Refresh failed")));
        })
        .finally(() => {
          refreshPromise = null;
        });
    }
    return refreshPromise;
  }

  // Not enterprise SSO — standard logout
  expireSession(store);
  return Promise.reject(new Error("Not SSO: cannot refresh"));
};

// `/security/access` answers any signed-in member, so it is the probe and never probed itself.
const SECURITY_ROUTE = /\/api\/([^/?#]+)\/security\/(?!access(?:[/?#]|$))/;

// One probe per org at a time: a page fires several Security requests that 401 together.
const sessionProbes = new Map<string, Promise<boolean>>();

/** Org of a Security request other than the access probe, or null. */
export const securityRequestOrg = (url: string): string | null =>
  SECURITY_ROUTE.exec(url)?.[1] ?? null;

/** Whether the session still answers `/security/access`; only a 401 there means it really expired. */
export const sessionStillAlive = (org: string): Promise<boolean> => {
  let probe = sessionProbes.get(org);
  if (!probe) {
    probe = axios
      .create({ withCredentials: true, baseURL: store.state.API_ENDPOINT })
      .get(`/api/${org}/security/access`)
      .then(
        () => true,
        (err) => err?.response?.status !== 401,
      )
      .finally(() => sessionProbes.delete(org));
    sessionProbes.set(org, probe);
  }
  return probe;
};

const recordRefusal = (error: any) =>
  recordForbidden({
    url: error.request?.responseURL || error.config?.url || "",
    method: error.config?.method,
    routeKey: error.config?.accessRouteKey,
  });

// An assistant 401 keeps the SSO refresh and its one retry, but never the logout-and-reload branches (`00` §12.3).
const retryAssistantAfterRefresh = (instance: AxiosInstance, error: any): Promise<unknown> => {
  if (!ssoRefreshable() || error.config.assistantRetried) return Promise.reject(error);
  // A failed refresh rejects with the original 401; the retry settles with its own result.
  return sharedDexRefresh().then(
    () => instance.request({ ...error.config, assistantRetried: true }),
    () => Promise.reject(error),
  );
};

const http = ({ headers } = {} as any) => {
  let instance: AxiosInstance;

  headers = {
    ...headers,
  };

  instance = axios.create({
    // timeout: 10000,
    withCredentials: true,
    baseURL: store.state.API_ENDPOINT,
    headers,
  });

  instance.interceptors.request.use((requestConfig) => {
    // A retry after a token refresh reuses its config, so it keeps the page that first asked.
    requestConfig.accessRouteKey ??= currentAccessRouteKey();
    requestConfig.startedAt = Date.now();
    requestConfig.recentResourceRequest ??= captureRecentResourceRequest(
      requestConfig.url ?? "",
      requestConfig.method ?? "get",
    );
    return requestConfig;
  });

  instance.interceptors.response.use(
    function (response) {
      noteAccessSuccess({
        url: response.request?.responseURL || response.config?.url,
        method: response.config?.method,
        routeKey: response.config?.accessRouteKey,
      });
      return response;
    },
    function (error) {
      // Ahead of the status switch: a reset-required 403 is a policy state, not an authorization failure.
      if (isPasswordResetError(error)) {
        usePasswordReset().open(error.response.data.reason);
        // A blocked page fires many requests behind an undismissable dialog; one toast per rejection would stack.
        return new Promise(() => {});
      }
      // Ahead of the status switch: a license denial must not read as a missing RBAC permission.
      if (receiveLicenseDenial(error, error?.config?.startedAt)) return Promise.reject(error);
      removeFailedResourceRequest(error.config?.recentResourceRequest, error.response?.status);
      if (error && error.response && error.response.status) {
        switch (error.response.status) {
          case 400:
            break;
          case 401: {
            if (error.config?.anonymous) return Promise.reject(error);
            if (error.config?.assistantManaged) return retryAssistantAfterRefresh(instance, error);
            const responseUrl: string = error.request?.responseURL || error.config?.url || "";
            // A fresh token that still gets 401 is a refusal, not an expiry: refreshing again would loop.
            if (error.config?._afterRefresh) {
              recordRefusal(error);
              return Promise.reject(error);
            }
            const sso =
              config.isCloud != "true" &&
              config.isEnterprise == "true" &&
              (store.state as any).zoConfig.sso_enabled;
            const securityOrg = sso ? null : securityRequestOrg(responseUrl);
            if (securityOrg) {
              return sessionStillAlive(securityOrg).then((alive) => {
                if (alive) recordRefusal(error);
                else expireSession(store);
                return Promise.reject(error);
              });
            }
            if (config.isCloud == "true" && !responseUrl.includes("/auth/login")) {
              expireSession(store);
            }
            // Delegate to the shared refresh helper — it owns the URL exclusion
            // checks and the logout-on-failure path. Retry the original request
            // once the token is refreshed.
            else if (sso) {
              return attemptTokenRefresh(error.config.url)
                .then(() => instance.request({ ...error.config, _afterRefresh: true }))
                .catch((retryError) =>
                  Promise.reject(retryError?.config?._afterRefresh ? retryError : error),
                );
            } else {
              if (!responseUrl.includes("/login")) expireSession(store);
            }
            break;
          }
          case 403:
            if (
              (config.isEnterprise == "true" || config.isCloud == "true") &&
              !error.config?.skipAccessToast &&
              !error.config?.silentForbidden &&
              !(
                typeof error.response.data?.code === "string" &&
                error.response.data.code.startsWith("secret_")
              )
            ) {
              recordRefusal(error);
            }
            break;
          case 404:
            break;
          case 500:
            break;
          default:
          // noop
        }
      }
      return Promise.reject(error);
    },
  );

  return instance;
};

export default http;
