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

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

// All vi.mock() / vi.unmock() calls must be at top — Vitest hoists them before any import

// The global test setup in __mocks__/http.ts registers a vi.mock for "@/services/http.ts"
// that only exports `default`. This spec tests the real implementation, so we unmock it
// here so the actual module (with its named exports) is used instead.
vi.unmock("@/services/http.ts");

vi.mock("../stores", () => ({
  default: {
    state: {
      API_ENDPOINT: "http://localhost:5080",
      zoConfig: { sso_enabled: false },
    },
    dispatch: vi.fn(),
  },
}));

vi.mock("../aws-exports", () => ({
  default: {
    isCloud: "false",
    isEnterprise: "false",
  },
}));

vi.mock("@/utils/zincutils", () => ({
  getPath: () => "/web/",
  useLocalCurrentUser: vi.fn(),
  useLocalUserInfo: vi.fn(),
}));

vi.mock("axios");

const { recordForbidden, noteAccessSuccess, currentAccessRouteKey } = vi.hoisted(() => ({
  recordForbidden: vi.fn(),
  noteAccessSuccess: vi.fn(),
  currentAccessRouteKey: vi.fn(() => undefined),
}));
vi.mock("@/composables/useAccessStore", () => ({
  recordForbidden,
  noteAccessSuccess,
  currentAccessRouteKey,
  resetAccess: vi.fn(),
}));
const { addLicenseDeniedError } = vi.hoisted(() => ({ addLicenseDeniedError: vi.fn() }));
vi.mock("@/composables/useLicenseDenials", () => ({ addLicenseDeniedError }));
const { toast, toastRecords } = vi.hoisted(() => ({
  toast: vi.fn(),
  toastRecords: [] as { id: string; open: boolean }[],
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast, toastRecords, dismissAll: vi.fn() }));
vi.mock("@/types/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/types/i18n")>()),
  gt: (key: string) => key,
}));

import config from "../aws-exports";
import store from "../stores";
import axios from "axios";
import http, {
  attemptTokenRefresh,
  notifyAuthzUnavailable,
  refreshSession,
  REFUSED_REFRESH_RETRY_DELAY_MS,
} from "./http";
import { clearSessionStorageExcept } from "@/utils/clearSessionStorage";
import {
  FORBIDDEN_READ_TTL_MS,
  clearForbiddenReads,
  isForbiddenRead,
  rememberForbiddenRead,
} from "@/utils/forbiddenReads";
import { supportSessionEnded } from "@/utils/supportSession";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Build a minimal axios instance mock with a controllable .get() spy. */
function buildAxiosMock(getImpl: () => Promise<any>) {
  const mockInstance = { get: vi.fn().mockImplementation(getImpl) };
  vi.mocked(axios.create).mockReturnValue(mockInstance as any);
  return mockInstance;
}

describe("attemptTokenRefresh", () => {
  let reloadMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Reset mutable config properties before every test
    (config as any).isCloud = "false";
    (config as any).isEnterprise = "false";
    (store.state as any).zoConfig.sso_enabled = false;

    // Spy on window.location.reload without touching read-only location
    reloadMock = vi.fn();
    Object.defineProperty(window, "location", {
      value: { ...window.location, reload: reloadMock },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // ---------------------------------------------------------------------------
  // Auth-endpoint guard — no logout should occur
  // ---------------------------------------------------------------------------

  it("should reject immediately for dex_login URL", async () => {
    await expect(attemptTokenRefresh("http://localhost:5080/config/dex_login")).rejects.toThrow();

    expect(store.dispatch).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
  });

  it("should reject immediately for dex_refresh URL", async () => {
    await expect(attemptTokenRefresh("http://localhost:5080/config/dex_refresh")).rejects.toThrow();

    expect(store.dispatch).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
  });

  it("should reject immediately for auth/login URL", async () => {
    await expect(attemptTokenRefresh("http://localhost:5080/auth/login")).rejects.toThrow();

    expect(store.dispatch).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Cloud environment — direct logout, no SSO refresh
  // ---------------------------------------------------------------------------

  it("should dispatch logout and reject for cloud environment", async () => {
    (config as any).isCloud = "true";

    await expect(attemptTokenRefresh("http://localhost:5080/api/org/_search")).rejects.toThrow();

    expect(vi.mocked(store.dispatch)).toHaveBeenCalledWith("logout");
    expect(reloadMock).toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Enterprise SSO — happy path
  // ---------------------------------------------------------------------------

  it("should call dex_refresh and resolve for enterprise SSO", async () => {
    (config as any).isEnterprise = "true";
    (store.state as any).zoConfig.sso_enabled = true;

    buildAxiosMock(() => Promise.resolve({ status: 200 }));

    await expect(attemptTokenRefresh("http://localhost:5080/api/org/_search")).resolves.toBe(
      "renewed",
    );

    expect(vi.mocked(store.dispatch)).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Enterprise SSO — dex_refresh fails → logout then reject
  // ---------------------------------------------------------------------------

  it("should call logout and reject when dex_refresh fails", async () => {
    (config as any).isEnterprise = "true";
    (store.state as any).zoConfig.sso_enabled = true;

    // First call (.get("/config/dex_refresh")) rejects;
    // second call (.get("/config/logout")) resolves.
    const mockInstance = {
      get: vi
        .fn()
        .mockRejectedValueOnce(new Error("Network error"))
        .mockResolvedValueOnce({ status: 200 }),
    };
    vi.mocked(axios.create).mockReturnValue(mockInstance as any);

    await expect(attemptTokenRefresh("http://localhost:5080/api/org/_search")).rejects.toThrow();

    expect(vi.mocked(store.dispatch)).toHaveBeenCalledWith("logout");
    expect(reloadMock).toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // Neither cloud nor enterprise SSO — standard logout
  // ---------------------------------------------------------------------------

  it("should dispatch logout and reject when neither cloud nor enterprise SSO", async () => {
    // Both flags are already "false" from beforeEach
    await expect(attemptTokenRefresh("http://localhost:5080/api/org/_search")).rejects.toThrow();

    expect(vi.mocked(store.dispatch)).toHaveBeenCalledWith("logout");
    expect(reloadMock).toHaveBeenCalled();
  });
});

describe("response interceptor — license 403 handling", () => {
  // Builds a real instance and returns the rejection handler it registered.
  function errorHandler() {
    const use = vi.fn();
    vi.mocked(axios.create).mockReturnValue({
      interceptors: { request: { use: vi.fn() }, response: { use } },
    } as any);
    http();
    return use.mock.calls[0][1] as (error: unknown) => Promise<unknown>;
  }

  const forbidden = (data: Record<string, unknown>) => ({
    response: { status: 403, data },
    request: { responseURL: "http://localhost:5080/api/org/synthetics" },
    config: { url: "/api/org/synthetics" },
  });

  beforeEach(() => {
    (config as any).isEnterprise = "true";
  });

  afterEach(() => {
    vi.clearAllMocks();
    (config as any).isEnterprise = "false";
  });

  it("sends the missing features of a code 40001 denial to the top bar", async () => {
    const error = forbidden({ code: 40001, error_detail: "oncall, synthetics" });
    (error.config as Record<string, unknown>).startedAt = 42;

    await expect(errorHandler()(error)).rejects.toBe(error);

    expect(addLicenseDeniedError).toHaveBeenCalledWith(["oncall", "synthetics"], 42);
    expect(recordForbidden).not.toHaveBeenCalled();
  });

  it("keeps a plain 403 on the RBAC access toast", async () => {
    const error = forbidden({ code: 403, message: "Unauthorized Access" });

    await expect(errorHandler()(error)).rejects.toBe(error);

    expect(recordForbidden).toHaveBeenCalledTimes(1);
    expect(addLicenseDeniedError).not.toHaveBeenCalled();
  });
});

describe("http 403 interceptor", () => {
  /** Builds an instance and returns the rejection handler it registered. */
  const errorHandler = () => {
    let onError: (error: any) => Promise<unknown> = () => Promise.resolve();
    vi.mocked(axios.create).mockReturnValue({
      interceptors: {
        request: { use: vi.fn() },
        response: {
          use: (_ok: unknown, err: (error: any) => Promise<unknown>) => {
            onError = err;
          },
        },
      },
    } as any);
    http();
    return onError;
  };

  const forbidden = (config: Record<string, unknown> = {}) => ({
    response: { status: 403, data: {} },
    request: { responseURL: "http://localhost:5080/api/v2/org/folders/alerts" },
    config: { url: "/api/v2/org/folders/alerts", ...config },
  });

  beforeEach(() => {
    (config as any).isEnterprise = "true";
    (config as any).isCloud = "false";
  });

  afterEach(() => {
    vi.clearAllMocks();
    (config as any).isEnterprise = "false";
  });

  it("records a 403 with the access boundary", async () => {
    const error = forbidden();
    await expect(errorHandler()(error)).rejects.toBe(error);
    expect(recordForbidden).toHaveBeenCalledWith({
      url: "http://localhost:5080/api/v2/org/folders/alerts",
      method: undefined,
      routeKey: undefined,
    });
  });

  it("stamps a new request with the current page but keeps a retried request's stamp", () => {
    let stamp: (config: any) => any = (c) => c;
    vi.mocked(axios.create).mockReturnValue({
      interceptors: {
        request: { use: (fn: (config: any) => any) => (stamp = fn) },
        response: { use: vi.fn() },
      },
    } as any);
    http();
    currentAccessRouteKey.mockReturnValue("acme|settings" as any);
    expect(stamp({}).accessRouteKey).toBe("acme|settings");
    expect(stamp({ accessRouteKey: "acme|users" }).accessRouteKey).toBe("acme|users");
    currentAccessRouteKey.mockReturnValue(undefined);
  });

  it("leaves a 403 unrecorded when the request opts out, and still rejects", async () => {
    const error = forbidden({ skipAccessToast: true });
    await expect(errorHandler()(error)).rejects.toBe(error);
    expect(recordForbidden).not.toHaveBeenCalled();
  });
});

describe("403 handling", () => {
  let onRejected: (error: any) => Promise<any>;
  const forbidden = (requestConfig: Record<string, unknown>) => ({
    response: { status: 403, data: {} },
    request: { responseURL: "http://localhost:5080/api/acme/x" },
    config: { url: "/api/acme/x", ...requestConfig },
  });

  beforeEach(() => {
    recordForbidden.mockClear();
    vi.mocked(axios.create).mockReturnValue({
      interceptors: {
        request: { use: vi.fn() },
        response: { use: (_ok: unknown, rejected: typeof onRejected) => (onRejected = rejected) },
      },
    } as any);
    http();
  });

  afterEach(() => {
    (config as any).isCloud = "false";
    (config as any).isEnterprise = "false";
  });

  it.each([
    ["enterprise", "isEnterprise"],
    ["cloud", "isCloud"],
  ])(
    "on %s, records an unflagged 403 and stays silent on a silentForbidden one",
    async (_, flag) => {
      (config as any)[flag] = "true";

      await expect(onRejected(forbidden({}))).rejects.toBeDefined();
      expect(recordForbidden).toHaveBeenCalledWith({
        url: "http://localhost:5080/api/acme/x",
        method: undefined,
        routeKey: undefined,
      });

      recordForbidden.mockClear();
      const silent = forbidden({ silentForbidden: true });
      await expect(onRejected(silent)).rejects.toBe(silent);
      expect(recordForbidden).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["secret_error", { code: "permission_denied", secret_error: "use_denied" }],
    ["secret_refused", { code: "secret_refused", message: "refused" }],
  ])("leaves a secret refusal (%s) unrecorded, and still rejects", async (_, data) => {
    (config as any).isEnterprise = "true";
    const refused = { ...forbidden({}), response: { status: 403, data } };
    await expect(onRejected(refused)).rejects.toBe(refused);
    expect(recordForbidden).not.toHaveBeenCalled();
  });

  it("does not record the 403 of a feature that is switched off", async () => {
    (config as any).isEnterprise = "true";
    const off = {
      ...forbidden({}),
      response: {
        status: 403,
        data: { code: 403, message: "Cipher keys are not enabled" },
      },
    };

    await expect(onRejected(off)).rejects.toBe(off);
    expect(recordForbidden).not.toHaveBeenCalled();
  });
});

describe("401 handling", () => {
  let onRejected: (error: any) => Promise<any>;
  const probe = vi.fn();
  const retry = vi.fn();
  const unauthorized = (url: string, requestConfig: Record<string, unknown> = {}) => ({
    response: { status: 401, data: "Unauthorized Access" },
    request: { responseURL: `http://localhost:5080${url}` },
    config: { url, method: "get", ...requestConfig },
  });
  const reloadMock = vi.fn();

  beforeEach(() => {
    (config as any).isEnterprise = "true";
    (config as any).isCloud = "false";
    (store.state as any).zoConfig.sso_enabled = false;
    Object.defineProperty(window, "location", {
      value: { ...window.location, pathname: "/web/", reload: reloadMock },
      writable: true,
      configurable: true,
    });
    vi.mocked(axios.create).mockReturnValue({
      interceptors: {
        request: { use: vi.fn() },
        response: { use: (_ok: unknown, rejected: typeof onRejected) => (onRejected = rejected) },
      },
      get: probe,
      request: retry,
    } as any);
    http();
  });

  afterEach(() => {
    vi.clearAllMocks();
    probe.mockReset();
    retry.mockReset();
    vi.useRealTimers();
    (config as any).isEnterprise = "false";
    (store.state as any).zoConfig.sso_enabled = false;
  });

  it("keeps a live session signed in when a Security route refuses with 401", async () => {
    probe.mockResolvedValue({ status: 200, data: { read: false } });
    const error = unauthorized("/api/acme/security/audit");
    await expect(onRejected(error)).rejects.toBe(error);
    expect(probe).toHaveBeenCalledWith("/api/acme/security/access");
    expect(store.dispatch).not.toHaveBeenCalledWith("logout");
    expect(recordForbidden).toHaveBeenCalledWith({
      url: "http://localhost:5080/api/acme/security/audit",
      method: "get",
      routeKey: undefined,
    });
  });

  it("asks once for a burst of Security 401s", async () => {
    let answer!: (value: unknown) => void;
    probe.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const pending = ["audit", "cases", "sources"].map((path) =>
      onRejected(unauthorized(`/api/acme/security/${path}`)).catch(() => undefined),
    );
    answer({ status: 200 });
    await Promise.all(pending);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(store.dispatch).not.toHaveBeenCalledWith("logout");
  });

  it("logs out when the probe confirms the session expired", async () => {
    probe.mockRejectedValue({ response: { status: 401 } });
    await expect(onRejected(unauthorized("/api/acme/security/cases"))).rejects.toBeTruthy();
    expect(store.dispatch).toHaveBeenCalledWith("logout");
  });

  it("stays signed in when the probe cannot reach the server", async () => {
    probe.mockRejectedValue(new Error("Network Error"));
    await expect(onRejected(unauthorized("/api/acme/security/cases"))).rejects.toBeTruthy();
    expect(store.dispatch).not.toHaveBeenCalledWith("logout");
  });

  it("never probes for the access route itself, which a dead session fails", async () => {
    await expect(onRejected(unauthorized("/api/acme/security/access"))).rejects.toBeTruthy();
    expect(probe).not.toHaveBeenCalled();
    expect(store.dispatch).toHaveBeenCalledWith("logout");
  });

  it("hands an anonymous request its 401 without a refresh or logout", async () => {
    (store.state as any).zoConfig.sso_enabled = true;
    const error = unauthorized("/api/public/ai_chats/tok", { anonymous: true });
    await expect(onRejected(error)).rejects.toBe(error);
    expect(probe).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
    expect(store.dispatch).not.toHaveBeenCalledWith("logout");
    expect(reloadMock).not.toHaveBeenCalled();
  });

  // An ended root session answers 401; its dialog signs in again, so the call is left pending.
  it.each([
    {
      session: false,
      path: "streams",
      alive: null,
      does: "logs out on a 401 outside Security as before",
    },
    {
      session: true,
      path: "streams",
      alive: null,
      does: "opens the ended dialog instead in a root session",
    },
    {
      session: true,
      path: "security/audit",
      alive: true,
      does: "records a live root session's Security refusal",
    },
    {
      session: true,
      path: "security/cases",
      alive: false,
      does: "opens the ended dialog when the probe finds it gone",
    },
  ])("$does", async ({ session, path, alive }) => {
    supportSessionEnded.value = false;
    (store.state as any).zoConfig.support_session = session
      ? { actor: "eng@staff.test" }
      : undefined;
    if (alive) probe.mockResolvedValue({ status: 200 });
    else probe.mockRejectedValue({ response: { status: 401 } });
    const settled = vi.fn();
    onRejected(unauthorized(`/api/acme/${path}`)).then(settled, settled);
    await new Promise((resolve) => setTimeout(resolve));
    delete (store.state as any).zoConfig.support_session;
    const ended = session && !alive;
    expect(settled).toHaveBeenCalledTimes(ended ? 0 : 1);
    expect(probe).toHaveBeenCalledTimes(alive === null ? 0 : 1);
    expect(recordForbidden).toHaveBeenCalledTimes(alive ? 1 : 0);
    expect(vi.mocked(store.dispatch).mock.calls.some(([action]) => action === "logout")).toBe(
      !session,
    );
    expect(supportSessionEnded.value).toBe(ended);
  });

  // Every reload of the callback page signs in again, so a refused sign-in stops at the notice.
  it.each(["false", "true"])(
    "ends a sign-in refused on the callback page at the failure notice (Cloud %s)",
    async (cloud) => {
      (config as any).isCloud = cloud;
      (store.state as any).zoConfig.sso_enabled = true;
      const assign = vi.fn();
      Object.defineProperty(window, "location", {
        value: { ...window.location, pathname: "/web/cb", assign, reload: reloadMock },
        writable: true,
        configurable: true,
      });
      probe.mockResolvedValue({ status: 200 });
      retry.mockImplementation((retried: any) =>
        onRejected(unauthorized("/api/organizations", { _afterRefresh: retried._afterRefresh })),
      );
      const error = unauthorized("/api/organizations");
      await expect(onRejected(error)).rejects.toBe(error);
      expect(probe.mock.calls.map(([url]) => url)).toEqual(["/config/logout"]);
      expect(retry).not.toHaveBeenCalled();
      expect(assign).toHaveBeenCalledWith("/web/login?sso_error=sign_in_failed");
      expect(reloadMock).not.toHaveBeenCalled();
    },
  );

  // A refresh that gets 401 lost to another tab's, whose cookie the retry carries.
  it.each([
    { outcome: "renewed", retryPasses: false, logsOut: false, does: "treats a 401 as a refusal" },
    { outcome: "refused", retryPasses: true, logsOut: false, does: "keeps a passing retry" },
    { outcome: "refused", retryPasses: false, logsOut: true, does: "logs out on a 401" },
  ] as const)(
    "refreshes an SSO token once and, after a $outcome refresh, retries once and $does",
    async ({ outcome, retryPasses, logsOut }) => {
      (store.state as any).zoConfig.sso_enabled = true;
      probe.mockImplementation((url: string) =>
        url === "/config/dex_refresh" && outcome === "refused"
          ? Promise.reject({ response: { status: 401 } })
          : Promise.resolve({ status: 200 }),
      );
      const second = unauthorized("/api/acme/security/audit", { _afterRefresh: outcome });
      retry.mockImplementation((retried: any) => {
        expect(retried._afterRefresh).toBe(outcome);
        return retryPasses ? Promise.resolve({ status: 200 }) : onRejected(second);
      });
      vi.useFakeTimers();
      const answer = onRejected(unauthorized("/api/acme/security/audit"));
      answer.catch(() => undefined);
      if (outcome === "refused") {
        await vi.advanceTimersByTimeAsync(REFUSED_REFRESH_RETRY_DELAY_MS - 1);
        expect(retry, "waits before the retry").not.toHaveBeenCalled();
      }
      await vi.advanceTimersByTimeAsync(REFUSED_REFRESH_RETRY_DELAY_MS);
      if (retryPasses) await expect(answer).resolves.toEqual({ status: 200 });
      else await expect(answer).rejects.toBe(second);
      expect(retry).toHaveBeenCalledTimes(1);
      expect(probe.mock.calls.map(([url]) => url)).toEqual(
        logsOut ? ["/config/dex_refresh", "/config/logout"] : ["/config/dex_refresh"],
      );
      expect(vi.mocked(store.dispatch).mock.calls.some(([action]) => action === "logout")).toBe(
        logsOut,
      );
      expect(recordForbidden).toHaveBeenCalledTimes(outcome === "renewed" ? 1 : 0);
    },
  );
});

describe("401 handling", () => {
  let onRejected: (error: any) => Promise<any>;
  const instance = {
    interceptors: {
      request: { use: vi.fn() },
      response: { use: (_ok: unknown, rejected: typeof onRejected) => (onRejected = rejected) },
    },
    get: vi.fn(),
    request: vi.fn(),
  };
  const unauthorized = (extra: Record<string, unknown> = {}) => ({
    response: { status: 401, data: {} },
    request: { responseURL: "http://localhost:5080/api/acme/ai/capabilities" },
    config: { url: "/api/acme/ai/capabilities", assistantManaged: true, ...extra },
  });

  beforeEach(() => {
    vi.mocked(store.dispatch).mockClear();
    instance.get.mockReset().mockResolvedValue({ status: 200 });
    instance.request.mockReset().mockResolvedValue({ data: { can_chat: true } });
    vi.mocked(axios.create).mockReturnValue(instance as any);
    http();
  });

  afterEach(() => {
    (config as any).isEnterprise = "false";
    (store.state as any).zoConfig.sso_enabled = false;
  });

  it("refreshes the SSO token and retries an assistant request once, without logging out", async () => {
    (config as any).isEnterprise = "true";
    (store.state as any).zoConfig.sso_enabled = true;
    await expect(onRejected(unauthorized())).resolves.toEqual({ data: { can_chat: true } });
    expect(instance.get).toHaveBeenCalledWith("/config/dex_refresh");
    expect(instance.request).toHaveBeenCalledWith(
      expect.objectContaining({ url: "/api/acme/ai/capabilities", assistantRetried: true }),
    );
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it("hands a failed SSO refresh and a second 401 back to the assistant caller", async () => {
    (config as any).isEnterprise = "true";
    (store.state as any).zoConfig.sso_enabled = true;
    instance.get.mockRejectedValueOnce(new Error("refresh failed"));
    const failed = unauthorized();
    await expect(onRejected(failed)).rejects.toBe(failed);
    const retried = unauthorized({ assistantRetried: true });
    await expect(onRejected(retried)).rejects.toBe(retried);
    expect(instance.get).toHaveBeenCalledTimes(1);
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  // A refresh that gets 401 lost to another tab's; the one retry carries the winning cookie.
  it.each([
    { retryPasses: true, does: "keeps a passing retry" },
    { retryPasses: false, does: "hands a second 401 back without logging out" },
  ])("waits after a refused assistant refresh, retries once and $does", async ({ retryPasses }) => {
    (config as any).isEnterprise = "true";
    (store.state as any).zoConfig.sso_enabled = true;
    instance.get.mockRejectedValueOnce({ response: { status: 401 } });
    const second = unauthorized({ assistantRetried: true });
    if (!retryPasses) instance.request.mockImplementationOnce(() => onRejected(second));
    vi.useFakeTimers();
    try {
      const answer = onRejected(unauthorized());
      answer.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(REFUSED_REFRESH_RETRY_DELAY_MS - 1);
      expect(instance.request, "waits before the retry").not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      if (retryPasses) await expect(answer).resolves.toEqual({ data: { can_chat: true } });
      else await expect(answer).rejects.toBe(second);
    } finally {
      vi.useRealTimers();
    }
    expect(instance.request).toHaveBeenCalledTimes(1);
    expect(instance.get.mock.calls.map(([url]) => url)).toEqual(["/config/dex_refresh"]);
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it("hands a Cloud 401, or one before the config loads, back without a dex refresh (WT-05)", async () => {
    (config as any).isEnterprise = "true";
    (config as any).isCloud = "true";
    (store.state as any).zoConfig.sso_enabled = true;
    const cloud = unauthorized();
    await expect(onRejected(cloud)).rejects.toBe(cloud);
    (config as any).isCloud = "false";
    const saved = (store.state as any).zoConfig;
    (store.state as any).zoConfig = undefined;
    try {
      const early = unauthorized();
      await expect(onRejected(early)).rejects.toBe(early);
    } finally {
      (store.state as any).zoConfig = saved;
    }
    expect(instance.get).not.toHaveBeenCalled();
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it("rejects with the retry's own error when the refresh worked but the retry failed", async () => {
    (config as any).isEnterprise = "true";
    (store.state as any).zoConfig.sso_enabled = true;
    const retryError = { response: { status: 403, data: {} }, config: {} };
    instance.request.mockRejectedValueOnce(retryError);
    const first = unauthorized();
    await expect(onRejected(first)).rejects.toBe(retryError);
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it("sends one dex_refresh for concurrent assistant and normal 401s", async () => {
    (config as any).isEnterprise = "true";
    (store.state as any).zoConfig.sso_enabled = true;
    let finish!: (res: { status: number }) => void;
    instance.get.mockReturnValueOnce(new Promise((r) => (finish = r)));
    const capabilities = onRejected(unauthorized());
    const probe = onRejected(unauthorized({ url: "/api/acme/ai/chats/x/cancel" }));
    const normal = attemptTokenRefresh("/api/acme/streams");
    finish({ status: 200 });
    await Promise.all([capabilities, probe, normal]);
    expect(instance.get.mock.calls.filter(([url]) => url === "/config/dex_refresh")).toHaveLength(
      1,
    );
    expect(instance.request).toHaveBeenCalledTimes(2);
  });

  it("logs out only the normal caller when an assistant-started refresh fails", async () => {
    (config as any).isEnterprise = "true";
    (store.state as any).zoConfig.sso_enabled = true;
    let fail!: (err: Error) => void;
    instance.get.mockReturnValueOnce(new Promise((_r, reject) => (fail = reject)));
    const failed = unauthorized();
    const assistantCall = onRejected(failed);
    const normal = attemptTokenRefresh("/api/acme/streams");
    fail(new Error("refresh token rotated"));
    await expect(assistantCall).rejects.toBe(failed);
    await expect(normal).rejects.toThrow("Refresh failed");
    expect(instance.get.mock.calls.filter(([url]) => url === "/config/dex_refresh")).toHaveLength(
      1,
    );
    expect(store.dispatch).toHaveBeenCalledTimes(1);
    expect(store.dispatch).toHaveBeenCalledWith("logout");
  });

  it("hands an assistant-managed 401 back to the caller without logging out", async () => {
    const error = {
      response: { status: 401, data: {} },
      request: { responseURL: "http://localhost:5080/api/acme/ai/capabilities" },
      config: { url: "/api/acme/ai/capabilities", assistantManaged: true },
    };
    await expect(onRejected(error)).rejects.toBe(error);
    expect(store.dispatch).not.toHaveBeenCalled();
  });
});

describe("503 permission-service outage", () => {
  let onRejected: (error: any) => Promise<any>;
  const unavailable = (
    response: { headers?: Record<string, string>; data?: unknown },
    requestConfig: Record<string, unknown> = {},
  ) => ({
    response: { status: 503, headers: {}, data: {}, ...response },
    request: { responseURL: "http://localhost:5080/api/acme/streams" },
    config: { url: "/api/acme/streams", ...requestConfig },
  });
  const outageHeader = { headers: { "x-o2-authz": "unavailable" } };

  beforeEach(() => {
    toast.mockReset();
    let nextId = 0;
    toast.mockImplementation(() => {
      const id = String(++nextId);
      toastRecords.push({ id, open: true });
      return Object.assign(() => {}, { id });
    });
    toastRecords.length = 0;
    recordForbidden.mockClear();
    vi.mocked(store.dispatch).mockClear();
    vi.mocked(axios.create).mockReturnValue({
      interceptors: {
        request: { use: vi.fn() },
        response: { use: (_ok: unknown, rejected: typeof onRejected) => (onRejected = rejected) },
      },
    } as any);
    http();
    (config as any).isEnterprise = "true";
  });

  afterEach(() => {
    (config as any).isEnterprise = "false";
    toastRecords.length = 0;
  });

  it.each([
    ["the x-o2-authz header", outageHeader],
    ["the authz_unavailable error_code", { data: { error_code: "authz_unavailable" } }],
  ])("shows one warning toast for an outage named by %s, and still rejects", async (_, body) => {
    const error = unavailable(body);
    await expect(onRejected(error)).rejects.toBe(error);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith({
      variant: "warning",
      message: "toastMessages.common.authzUnavailable",
    });
    expect(recordForbidden).not.toHaveBeenCalled();
    expect(store.dispatch).not.toHaveBeenCalled();
  });

  it("shows one toast for 20 failed requests while it is open, and a new one after it closes", async () => {
    await Promise.allSettled(
      Array.from({ length: 20 }, () => onRejected(unavailable(outageHeader))),
    );
    expect(toast).toHaveBeenCalledTimes(1);

    toastRecords[0].open = false;
    await expect(onRejected(unavailable(outageHeader))).rejects.toBeDefined();
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it("shares the open outage toast with a streaming search that hits the same outage", async () => {
    await expect(onRejected(unavailable(outageHeader))).rejects.toBeDefined();
    notifyAuthzUnavailable();
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("leaves a 503 that is not a permission-service outage untouched", async () => {
    const error = unavailable({ data: { error_code: "draining" } });
    await expect(onRejected(error)).rejects.toBe(error);
    expect(toast).not.toHaveBeenCalled();
    expect(recordForbidden).not.toHaveBeenCalled();
  });

  it("stays silent when the caller renders the outage itself", async () => {
    const error = unavailable(outageHeader, { silentAuthzUnavailable: true });
    await expect(onRejected(error)).rejects.toBe(error);
    expect(toast).not.toHaveBeenCalled();
  });

  it.each([["silentForbidden"], ["skipAccessToast"]])(
    "still shows the outage toast for a call that only renders its own 403 (%s)",
    async (flag) => {
      const error = unavailable(outageHeader, { [flag]: true });
      await expect(onRejected(error)).rejects.toBe(error);
      expect(toast).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps a real 403 deny on the access boundary with no outage toast", async () => {
    const error = {
      response: { status: 403, headers: {}, data: {} },
      request: { responseURL: "http://localhost:5080/api/acme/streams" },
      config: { url: "/api/acme/streams" },
    };
    await expect(onRejected(error)).rejects.toBe(error);
    expect(recordForbidden).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
  });
});

describe("refreshSession (round 1 E-01)", () => {
  let reloadMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    (config as any).isCloud = "false";
    (config as any).isEnterprise = "false";
    (store.state as any).zoConfig.sso_enabled = false;
    vi.mocked(store.dispatch).mockClear();
    reloadMock = vi.fn();
    Object.defineProperty(window, "location", {
      value: { ...window.location, reload: reloadMock },
      writable: true,
      configurable: true,
    });
    sessionStorage.setItem("o2.assistant.draft:k1:s1", "draft");
    sessionStorage.setItem("other", "x");
  });

  afterEach(() => {
    sessionStorage.clear();
    vi.clearAllMocks();
  });

  const untouched = () => {
    expect(store.dispatch).not.toHaveBeenCalled();
    expect(reloadMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("other")).toBe("x");
  };

  it("answers expired at once on Cloud, without the logout attemptTokenRefresh does", async () => {
    (config as any).isCloud = "true";
    const instance = buildAxiosMock(() => Promise.resolve({ status: 200 }));
    await expect(refreshSession()).resolves.toBe("expired");
    expect(instance.get).not.toHaveBeenCalled();
    untouched();
  });

  it("answers expired at once without SSO", async () => {
    (config as any).isEnterprise = "true";
    await expect(refreshSession()).resolves.toBe("expired");
    untouched();
  });

  it("refreshes through dex_refresh on SSO", async () => {
    (config as any).isEnterprise = "true";
    (store.state as any).zoConfig.sso_enabled = true;
    const instance = buildAxiosMock(() => Promise.resolve({ status: 200 }));
    await expect(refreshSession()).resolves.toBe("refreshed");
    expect(instance.get).toHaveBeenCalledWith("/config/dex_refresh");
    untouched();
  });

  it("answers expired on a failed SSO refresh and never calls /config/logout", async () => {
    (config as any).isEnterprise = "true";
    (store.state as any).zoConfig.sso_enabled = true;
    const instance = buildAxiosMock(() => Promise.reject(new Error("rotated")));
    await expect(refreshSession()).resolves.toBe("expired");
    expect(instance.get).not.toHaveBeenCalledWith("/config/logout");
    untouched();
  });

  it("answers refreshed after the wait when another tab won the SSO refresh", async () => {
    (config as any).isEnterprise = "true";
    (store.state as any).zoConfig.sso_enabled = true;
    buildAxiosMock(() => Promise.reject({ response: { status: 401 } }));
    vi.useFakeTimers();
    try {
      const answer = refreshSession();
      await vi.advanceTimersByTimeAsync(REFUSED_REFRESH_RETRY_DELAY_MS);
      await expect(answer).resolves.toBe("refreshed");
    } finally {
      vi.useRealTimers();
    }
    untouched();
  });

  it("shares the refresh attemptTokenRefresh already started", async () => {
    (config as any).isEnterprise = "true";
    (store.state as any).zoConfig.sso_enabled = true;
    let finish!: (res: { status: number }) => void;
    const instance = buildAxiosMock(() => new Promise((r) => (finish = r)));
    const normal = attemptTokenRefresh("/api/acme/streams");
    const assistant = refreshSession();
    finish({ status: 200 });
    await expect(Promise.all([normal, assistant])).resolves.toEqual(["renewed", "refreshed"]);
    expect(instance.get.mock.calls.filter(([url]) => url === "/config/dex_refresh")).toHaveLength(
      1,
    );
  });
});

describe("clearSessionStorageExcept", () => {
  afterEach(() => sessionStorage.clear());

  it("keeps the assistant drafts and removes everything else", () => {
    sessionStorage.setItem("o2.assistant.draft:k1:s1", "a");
    sessionStorage.setItem("o2.assistant.draft:k2:s2", "b");
    sessionStorage.setItem("o2.assistant.tab:k1", "t");
    sessionStorage.setItem("searchState", "s");
    clearSessionStorageExcept(/^o2\.assistant\.draft:/);
    expect(Object.keys(sessionStorage).sort()).toEqual([
      "o2.assistant.draft:k1:s1",
      "o2.assistant.draft:k2:s2",
    ]);
  });

  it("does nothing when storage is blocked", () => {
    const spy = vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    sessionStorage.setItem("a", "1");
    expect(() => clearSessionStorageExcept(/^x/)).not.toThrow();
    spy.mockRestore();
  });

  it("keeps drafts when a non-assistant 401 still logs out (the logout path stays)", async () => {
    (config as any).isCloud = "false";
    (config as any).isEnterprise = "false";
    (store.state as any).zoConfig.sso_enabled = false;
    sessionStorage.setItem("o2.assistant.draft:k1:s1", "a");
    sessionStorage.setItem("searchState", "s");
    const reloadMock = vi.fn();
    Object.defineProperty(window, "location", {
      value: { ...window.location, reload: reloadMock },
      writable: true,
      configurable: true,
    });
    await expect(attemptTokenRefresh("/api/acme/streams")).rejects.toThrow();
    expect(store.dispatch).toHaveBeenCalledWith("logout");
    expect(reloadMock).toHaveBeenCalled();
    expect(Object.keys(sessionStorage)).toEqual(["o2.assistant.draft:k1:s1"]);
  });
});

describe("remembered forbidden reads", () => {
  let onRequest: (config: any) => any;
  let onError: (error: any) => Promise<unknown>;

  const build = () => {
    vi.mocked(axios.create).mockReturnValue({
      interceptors: {
        request: { use: (fn: (c: any) => any) => (onRequest = fn) },
        response: {
          use: (_ok: unknown, err: (e: any) => Promise<unknown>) => (onError = err),
        },
      },
    } as any);
    http();
  };

  const refused = (rememberForbidden?: string, status = 403) => ({
    response: { status, data: {} },
    request: { responseURL: "http://localhost:5080/api/default/summary" },
    config: { url: "/api/default/summary", rememberForbidden },
  });

  beforeEach(() => {
    (config as any).isEnterprise = "true";
    (config as any).isCloud = "false";
    clearForbiddenReads();
    build();
  });

  afterEach(() => {
    vi.clearAllMocks();
    (config as any).isEnterprise = "false";
    clearForbiddenReads();
  });

  it("sends a flagged read that has not been refused", () => {
    const sent = onRequest({ url: "/api/default/summary", rememberForbidden: "default/summary" });
    expect(sent.url).toBe("/api/default/summary");
  });

  it("remembers a 403 on a flagged read and still rejects with the original error", async () => {
    const error = refused("default/summary");
    await expect(onError(error)).rejects.toBe(error);
    expect(isForbiddenRead("default/summary")).toBe(true);
  });

  it("answers a remembered read with a 403 without sending the request", async () => {
    rememberForbiddenRead("default/summary");
    const sent: any = onRequest({
      url: "/api/default/summary",
      rememberForbidden: "default/summary",
    });
    await expect(Promise.resolve(sent)).rejects.toMatchObject({ response: { status: 403 } });
  });

  it("does not remember a read that was not flagged", async () => {
    await expect(onError(refused(undefined))).rejects.toBeDefined();
    expect(isForbiddenRead("default/summary")).toBe(false);
  });

  it("does not remember any failure but a 403", async () => {
    await expect(onError(refused("default/summary", 500))).rejects.toBeDefined();
    await expect(onError(refused("default/summary", 404))).rejects.toBeDefined();
    expect(isForbiddenRead("default/summary")).toBe(false);
  });

  it("records the page's access notice for a remembered refusal as it does for a real one", async () => {
    rememberForbiddenRead("default/summary");
    const sent: any = onRequest({
      url: "/api/default/summary",
      rememberForbidden: "default/summary",
    });
    const error = await Promise.resolve(sent).catch((e) => e);
    await expect(onError(error)).rejects.toBe(error);
    expect(recordForbidden).toHaveBeenCalledTimes(1);
  });

  it("does not stretch the window when a remembered refusal passes through again", async () => {
    vi.useFakeTimers();
    rememberForbiddenRead("default/summary");
    vi.advanceTimersByTime(FORBIDDEN_READ_TTL_MS - 10);
    const sent: any = onRequest({
      url: "/api/default/summary",
      rememberForbidden: "default/summary",
    });
    const error = await Promise.resolve(sent).catch((e) => e);
    await expect(onError(error)).rejects.toBe(error);
    vi.advanceTimersByTime(20);
    expect(isForbiddenRead("default/summary")).toBe(false);
    vi.useRealTimers();
  });
});
