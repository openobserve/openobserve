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

import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import Login from "@/components/login/Login.vue";
import i18n from "@/locales";
import { createStore } from "vuex";
import { createRouter, createWebHistory } from "vue-router";

// Mock toast notification
const mockNotify = vi.fn();
vi.mock("@/lib/feedback/Toast/useToast", () => ({
  toast: (...args: any[]) => mockNotify(...args),
}));

// Mock dependencies
vi.mock("@/services/auth", () => ({
  default: {
    sign_in_user: vi.fn(),
    get_dex_login: vi.fn(),
  },
}));

vi.mock("@/services/organizations", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      os_list: vi.fn().mockResolvedValue({
        data: { data: [] },
      }),
    },
  });
});

vi.mock("@/utils/zincutils", () => ({
  getBasicAuth: vi.fn().mockReturnValue("basic-auth-token"),
  b64EncodeStandard: vi.fn().mockReturnValue("encoded-data"),
  useLocalUserInfo: vi.fn(),
  useLocalCurrentUser: vi.fn(),
  useLocalOrganization: vi.fn(() => ({ value: null })),
  getImageURL: vi.fn().mockReturnValue("image-url"),
}));

vi.mock("@/utils/common", () => ({
  redirectUser: vi.fn(),
}));

vi.mock("@/aws-exports", () => ({
  default: {
    isCloud: "false",
    isEnterprise: "true",
  },
}));

vi.mock("@openobserve/browser-rum", () => ({
  openobserveRum: {
    setUser: vi.fn(),
    startSessionReplayRecording: vi.fn(),
  },
}));

vi.mock("@/utils/rum/rumSdk", async () => {
  const { openobserveRum } = await import("@openobserve/browser-rum");
  return { callRum: (call: (rum: unknown) => void) => call(openobserveRum) };
});

const node = document.createElement("div");
node.setAttribute("id", "app");
document.body.appendChild(node);

describe("Login", () => {
  let wrapper: any = null;
  let store: any;
  let router: any;

  // Helper function to mount component with mocks
  const mountComponentWithMocks = (options: any = {}) => {
    const mockResetValidation = options.mockResetValidation || vi.fn();

    wrapper = mount(Login, {
      global: {
        plugins: [i18n, options.customStore || store, router],
        ...options.globalOptions,
      },
      ...options.mountOptions,
    });

    // Set up component mocks after mounting
    Object.defineProperty(wrapper.vm, "loginform", {
      value: { value: { resetValidation: mockResetValidation } },
      writable: true,
    });

    return { mockResetValidation };
  };

  beforeEach(async () => {
    // Reset all mocks
    vi.clearAllMocks();
    mockNotify.mockClear();

    // Set default mock implementations
    const authService = await import("@/services/auth");
    (authService.default.sign_in_user as any).mockResolvedValue({
      data: { status: true, role: "admin" },
    });
    (authService.default.get_dex_login as any).mockResolvedValue("https://sso.example.com");

    // Create mock store
    store = createStore({
      state: {
        zoConfig: {
          sso_enabled: true,
          native_login_enabled: true,
          rum: {
            enabled: true,
          },
        },
        userInfo: {
          email: "test@example.com",
        },
      },
      actions: {
        setUserInfo: vi.fn(),
        setCurrentUser: vi.fn(),
        setSelectedOrganization: vi.fn(),
      },
      mutations: {
        SET_USER_INFO: vi.fn(),
        SET_CURRENT_USER: vi.fn(),
        SET_SELECTED_ORGANIZATION: vi.fn(),
      },
      dispatch: vi.fn(),
    });

    // Create mock router
    router = createRouter({
      history: createWebHistory(),
      routes: [
        { path: "/", component: { template: "<div>Home</div>" } },
        { path: "/cb", component: { template: "<div>Callback</div>" } },
      ],
    });

    // Mock window methods
    Object.defineProperty(window, "sessionStorage", {
      value: {
        getItem: vi.fn(),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      },
      writable: true,
    });

    Object.defineProperty(window, "location", {
      value: {
        href: "",
      },
      writable: true,
    });
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  it("should return false for showSSO when SSO is disabled", () => {
    const storeWithoutSSO = createStore({
      state: {
        zoConfig: {
          sso_enabled: false,
          native_login_enabled: true,
        },
        userInfo: {
          email: "test@example.com",
        },
      },
      actions: {
        setUserInfo: vi.fn(),
        setCurrentUser: vi.fn(),
        setSelectedOrganization: vi.fn(),
      },
      dispatch: vi.fn(),
    });

    wrapper = mount(Login, {
      global: {
        plugins: [i18n, storeWithoutSSO, router],
      },
    });
    expect(wrapper.vm.showSSO).toBe(false);
  });

  it("should return false for showInternalLogin when native login is disabled", () => {
    const storeWithoutNativeLogin = createStore({
      state: {
        zoConfig: {
          sso_enabled: true,
          native_login_enabled: false,
        },
        userInfo: {
          email: "test@example.com",
        },
      },
      actions: {
        setUserInfo: vi.fn(),
        setCurrentUser: vi.fn(),
        setSelectedOrganization: vi.fn(),
      },
      dispatch: vi.fn(),
    });

    wrapper = mount(Login, {
      global: {
        plugins: [i18n, storeWithoutNativeLogin, router],
      },
    });
    expect(wrapper.vm.showInternalLogin).toBe(false);
  });

  it("should call notify when username is empty", async () => {
    mountComponentWithMocks();

    wrapper.vm.name = "";
    wrapper.vm.password = "password123";

    await wrapper.vm.onSignIn();

    expect(mockNotify).toHaveBeenCalled();
  });

  it("should call notify when password is empty", async () => {
    mountComponentWithMocks();

    wrapper.vm.name = "testuser";
    wrapper.vm.password = "";

    await wrapper.vm.onSignIn();

    expect(mockNotify).toHaveBeenCalled();
  });

  it("should redirect to SSO URL when get_dex_login returns a URL", async () => {
    wrapper = mount(Login, {
      global: {
        plugins: [i18n, store, router],
      },
    });

    await wrapper.vm.loginWithSSo();
    expect(window.location.href).toBe("https://sso.example.com");
  });

  describe("index.html SSO fast path", () => {
    afterEach(() => {
      delete (window as any).__o2SsoFastPath;
    });

    it("does not request dex_login again when the fast path already redirected", async () => {
      const authService = await import("@/services/auth");
      (window as any).__o2SsoFastPath = Promise.resolve(true);
      wrapper = mount(Login, { global: { plugins: [i18n, store, router] } });

      await wrapper.vm.loginWithSSo();

      expect(authService.default.get_dex_login).not.toHaveBeenCalled();
    });

    it("lets a later SSO click start a fresh request after the fast path was used", async () => {
      const authService = await import("@/services/auth");
      (window as any).__o2SsoFastPath = Promise.resolve(true);
      wrapper = mount(Login, { global: { plugins: [i18n, store, router] } });

      await wrapper.vm.loginWithSSo();
      await wrapper.vm.loginWithSSo();

      expect(authService.default.get_dex_login).toHaveBeenCalledTimes(1);
    });

    it("falls back to its own dex_login request when the fast path failed", async () => {
      const authService = await import("@/services/auth");
      (window as any).__o2SsoFastPath = Promise.resolve(false);
      wrapper = mount(Login, { global: { plugins: [i18n, store, router] } });

      await wrapper.vm.loginWithSSo();

      expect(authService.default.get_dex_login).toHaveBeenCalledTimes(1);
      expect(window.location.href).toBe("https://sso.example.com");
    });
  });

  it("should not log a dex login request the browser aborted", async () => {
    const authService = await import("@/services/auth");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    wrapper = mount(Login, { global: { plugins: [i18n, store, router] } });
    (authService.default.get_dex_login as any).mockRejectedValueOnce(
      Object.assign(new Error("Request aborted"), { code: "ECONNABORTED" }),
    );

    await expect(wrapper.vm.loginWithSSo()).resolves.toBeUndefined();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("should handle a failed dex login request instead of leaving it unhandled", async () => {
    const authService = await import("@/services/auth");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    wrapper = mount(Login, { global: { plugins: [i18n, store, router] } });
    const serverError = Object.assign(new Error("Request failed with status code 500"), {
      code: "ERR_BAD_RESPONSE",
    });
    (authService.default.get_dex_login as any).mockRejectedValueOnce(serverError);

    await expect(wrapper.vm.loginWithSSo()).resolves.toBeUndefined();
    expect(consoleError).toHaveBeenCalledWith("Error during redirection:", serverError);
    consoleError.mockRestore();
  });

  it("should not log a dex login request that never reached the network", async () => {
    const authService = await import("@/services/auth");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    wrapper = mount(Login, { global: { plugins: [i18n, store, router] } });
    (authService.default.get_dex_login as any).mockRejectedValueOnce(
      Object.assign(new Error("Network Error"), { code: "ERR_NETWORK" }),
    );

    await expect(wrapper.vm.loginWithSSo()).resolves.toBeUndefined();
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  // A refused SSO sign-in gets the code page (or the ask-your-admin page), a refused email
  // domain its own notice, any other failure the generic one. None of them retries SSO.
  it.each([
    ["sign_in_failed", "login-sso-error-banner", "login.ssoSignInFailed"],
    ["email_domain_not_accepted", "login-sso-error-banner", "login.ssoEmailDomainNotAccepted"],
    ["check_email&hint=a%E2%80%A2%E2%80%A2%E2%80%A2e%40acme.io&option=GitHub", "sso-code-page", ""],
    ["ask_admin&hint=a%E2%80%A2%E2%80%A2%E2%80%A2e%40acme.io&option=GitHub", "sso-ask-admin", ""],
  ])("sso_error=%s shows %s and does not retry SSO", async (query, shown, message) => {
    const awsConfig = (await import("@/aws-exports")).default as any;
    const authService = await import("@/services/auth");
    awsConfig.isCloud = "true";
    try {
      await router.push(`/?sso_error=${query}`);
      wrapper = mount(Login, { global: { plugins: [i18n, store, router] } });
      await flushPromises();
      for (const page of ["login-sso-error-banner", "sso-code-page", "sso-ask-admin"]) {
        expect(wrapper.find(`[data-test="${page}"]`).exists(), page).toBe(page === shown);
      }
      expect(wrapper.text(), "an option a link still carries is never shown").not.toContain(
        "GitHub",
      );
      if (message) {
        const banner = wrapper.find('[data-test="login-sso-error-banner"]');
        expect(banner.text()).toBe(i18n.global.t(message));
      }
      expect(wrapper.vm.loginAsInternalUser).toBe(false);
      expect(authService.default.get_dex_login).not.toHaveBeenCalled();
    } finally {
      awsConfig.isCloud = "false";
    }
  });

  it("continues after a code by signing in through the connector that was used", async () => {
    const authService = await import("@/services/auth");
    (authService.default.get_dex_login as any).mockResolvedValue(
      "https://dex.example.com/dex/auth?client_id=o2",
    );
    await router.push("/?sso_error=check_email&hint=a&option=GitHub&connector=github");
    wrapper = mount(Login, { global: { plugins: [i18n, store, router] } });
    await wrapper.vm.continueAfterCode();
    await flushPromises();
    expect(window.location.href).toBe(
      "https://dex.example.com/dex/auth?client_id=o2&connector_id=github",
    );
    expect(window.sessionStorage.setItem).toHaveBeenCalledWith("o2_sso_code_added", "1");
  });

  describe("sign-up intent (screen_hint)", () => {
    const DEX_URL =
      "https://dex.example.com/dex/auth?client_id=o2&redirect_uri=https%3A%2F%2Fcloud.example.com%2Fweb%2Fcb&scope=openid%20profile";

    const redirectFrom = async (path: string, dexUrl = DEX_URL) => {
      const authService = await import("@/services/auth");
      (authService.default.get_dex_login as any).mockResolvedValue(dexUrl);
      await router.push(path);
      wrapper?.unmount();
      wrapper = mount(Login, { global: { plugins: [i18n, store, router] } });
      await wrapper.vm.loginWithSSo();
      await flushPromises();
      return window.location.href;
    };

    it("appends screen_hint=signup and keeps the existing query byte-for-byte", async () => {
      expect(await redirectFrom("/?mode=signup")).toBe(`${DEX_URL}&screen_hint=signup`);
    });

    it("adds a query when the dex URL has none", async () => {
      expect(await redirectFrom("/?mode=signup", "https://sso.example.com/dex/auth")).toBe(
        "https://sso.example.com/dex/auth?screen_hint=signup",
      );
    });

    it("leaves the dex URL untouched without mode=signup", async () => {
      expect(await redirectFrom("/")).toBe(DEX_URL);
      expect(await redirectFrom("/?mode=login")).toBe(DEX_URL);
    });

    it("does not add a second screen_hint", async () => {
      const hinted = `${DEX_URL}&screen_hint=signup`;
      expect(await redirectFrom("/?mode=signup", hinted)).toBe(hinted);
    });
  });

  it("should dispatch setUserInfo action on successful sign in", async () => {
    const mockDispatch = vi.fn();
    const testStore = createStore({
      state: {
        zoConfig: {
          sso_enabled: true,
          native_login_enabled: true,
          rum: { enabled: false },
        },
        userInfo: {
          email: "test@example.com",
        },
      },
      actions: {
        setUserInfo: vi.fn(),
        setCurrentUser: vi.fn(),
        setSelectedOrganization: vi.fn(),
      },
    });
    testStore.dispatch = mockDispatch;

    wrapper = mount(Login, {
      global: {
        plugins: [i18n, testStore, router],
      },
    });

    wrapper.vm.name = "testuser";
    wrapper.vm.password = "password123";

    await wrapper.vm.onSignIn();
    // The store must hold the decoded object: the dialog and MainLayout read `.email` off it directly.
    expect(mockDispatch).toHaveBeenCalledWith(
      "setUserInfo",
      expect.objectContaining({ email: "testuser", name: "testuser" }),
    );
    expect(mockDispatch).not.toHaveBeenCalledWith("setUserInfo", "encoded-data");
  });

  it("should dispatch setCurrentUser action on successful sign in", async () => {
    const mockDispatch = vi.fn();
    const testStore = createStore({
      state: {
        zoConfig: {
          sso_enabled: true,
          native_login_enabled: true,
          rum: { enabled: false },
        },
        userInfo: {
          email: "test@example.com",
        },
      },
      actions: {
        setUserInfo: vi.fn(),
        setCurrentUser: vi.fn(),
        setSelectedOrganization: vi.fn(),
      },
    });
    testStore.dispatch = mockDispatch;

    wrapper = mount(Login, {
      global: {
        plugins: [i18n, testStore, router],
      },
    });

    wrapper.vm.name = "testuser";
    wrapper.vm.password = "password123";

    await wrapper.vm.onSignIn();
    expect(mockDispatch).toHaveBeenCalledWith(
      "setCurrentUser",
      expect.objectContaining({
        given_name: "testuser",
        name: "testuser",
        email: "testuser",
        role: "admin",
      }),
    );
  });

  it("should set RUM user when RUM is enabled on successful sign in", async () => {
    const rum = await import("@openobserve/browser-rum");
    const rumStore = createStore({
      state: {
        zoConfig: {
          sso_enabled: true,
          native_login_enabled: true,
          rum: { enabled: true },
        },
        userInfo: {
          email: "test@example.com",
        },
      },
      actions: {
        setUserInfo: vi.fn(),
        setCurrentUser: vi.fn(),
        setSelectedOrganization: vi.fn(),
      },
      dispatch: vi.fn(),
    });

    wrapper = mount(Login, {
      global: {
        plugins: [i18n, rumStore, router],
      },
    });

    wrapper.vm.name = "testuser";
    wrapper.vm.password = "password123";

    await wrapper.vm.onSignIn();
    expect(rum.openobserveRum.setUser).toHaveBeenCalledWith({
      id: "testuser",
      name: "testuser ",
      email: "testuser",
    });
    expect(rum.openobserveRum.startSessionReplayRecording).toHaveBeenCalledWith({
      force: true,
    });
  });

  it("should handle session storage operations on successful sign in", async () => {
    const mockGetItem = vi.fn().mockReturnValue("/dashboard");
    const mockRemoveItem = vi.fn();

    Object.defineProperty(window, "sessionStorage", {
      value: {
        getItem: mockGetItem,
        setItem: vi.fn(),
        removeItem: mockRemoveItem,
      },
      writable: true,
    });

    const noRumStore = createStore({
      state: {
        zoConfig: {
          sso_enabled: true,
          native_login_enabled: true,
          rum: { enabled: false },
        },
        userInfo: {
          email: "test@example.com",
        },
      },
      actions: {
        setUserInfo: vi.fn(),
        setCurrentUser: vi.fn(),
        setSelectedOrganization: vi.fn(),
      },
      dispatch: vi.fn(),
    });

    wrapper = mount(Login, {
      global: {
        plugins: [i18n, noRumStore, router],
      },
    });

    wrapper.vm.name = "testuser";
    wrapper.vm.password = "password123";

    await wrapper.vm.onSignIn();
    expect(mockGetItem).toHaveBeenCalledWith("redirectURI");
    expect(mockRemoveItem).toHaveBeenCalledWith("redirectURI");
  });

  it("should handle sign in exceptions gracefully", async () => {
    const authService = await import("@/services/auth");

    // Setup the mock to reject
    (authService.default.sign_in_user as any).mockRejectedValueOnce(new Error("Network error"));

    mountComponentWithMocks();

    wrapper.vm.name = "testuser";
    wrapper.vm.password = "password123";

    await wrapper.vm.onSignIn();
    await flushPromises();

    // Should handle the error gracefully and set submitting to false
    expect(wrapper.vm.submitting).toBe(false);
  });

  it("should not set autoRedirectDexLogin when on callback route", async () => {
    const mockRouter = createRouter({
      history: createWebHistory(),
      routes: [
        { path: "/", component: { template: "<div>Home</div>" } },
        { path: "/cb", component: { template: "<div>Callback</div>" } },
      ],
    });

    await mockRouter.push("/cb");

    wrapper = mount(Login, {
      global: {
        plugins: [i18n, store, mockRouter],
      },
    });

    expect(wrapper.vm.autoRedirectDexLogin).toBe(false);
  });

  it("should set loginAsInternalUser when login_as_internal_user query param is true", async () => {
    const mockRouter = createRouter({
      history: createWebHistory(),
      routes: [{ path: "/", component: { template: "<div>Home</div>" } }],
    });

    await mockRouter.push("/?login_as_internal_user=true");

    wrapper = mount(Login, {
      global: {
        plugins: [i18n, store, mockRouter],
      },
    });

    expect(wrapper.vm.loginAsInternalUser).toBe(true);
  });

  it("should set correct expiration time in user info object", async () => {
    const zincUtils = await import("@/utils/zincutils");
    const mockB64Encode = vi.fn();
    (zincUtils.b64EncodeStandard as any).mockImplementation(mockB64Encode);

    mountComponentWithMocks();

    const now = Date.now();
    wrapper.vm.name = "testuser";
    wrapper.vm.password = "password123";

    await wrapper.vm.onSignIn();
    const userInfo = JSON.parse(mockB64Encode.mock.calls[0][0]);
    const expectedExp = Math.floor((now + 1000 * 60 * 60 * 24 * 30) / 1000);

    expect(userInfo.exp).toBeCloseTo(expectedExp, -2);
  });

  it("should use existing local organization when available", async () => {
    const zincUtils = await import("@/utils/zincutils");
    const mockLocalOrg = {
      value: {
        id: "1",
        label: "Existing Org",
        user_email: "testuser",
      },
    };
    (zincUtils.useLocalOrganization as any).mockReturnValue(mockLocalOrg);

    const mockDispatch = vi.fn();
    const testStore = createStore({
      state: {
        zoConfig: {
          sso_enabled: true,
          native_login_enabled: true,
          rum: { enabled: false },
        },
        userInfo: {
          email: "testuser",
        },
      },
      actions: {
        setUserInfo: vi.fn(),
        setCurrentUser: vi.fn(),
        setSelectedOrganization: vi.fn(),
      },
    });
    testStore.dispatch = mockDispatch;

    mountComponentWithMocks({ customStore: testStore });

    wrapper.vm.name = "testuser";
    wrapper.vm.password = "password123";

    await wrapper.vm.onSignIn();
    expect(mockDispatch).toHaveBeenCalledWith("setSelectedOrganization", expect.any(Object));
  });

  it("should clear organization when user email does not match", async () => {
    const zincUtils = await import("@/utils/zincutils");
    const mockUseLocalOrganization = vi.fn();
    const mockLocalOrg = {
      value: {
        id: "1",
        label: "Existing Org",
        user_email: "different@example.com",
      },
    };

    (zincUtils.useLocalOrganization as any).mockImplementation((arg?: any) => {
      if (arg !== undefined) {
        mockUseLocalOrganization(arg);
      }
      return mockLocalOrg;
    });

    const noRumStore = createStore({
      state: {
        zoConfig: {
          sso_enabled: true,
          native_login_enabled: true,
          rum: { enabled: false },
        },
        userInfo: {
          email: "test@example.com",
        },
      },
      actions: {
        setUserInfo: vi.fn(),
        setCurrentUser: vi.fn(),
        setSelectedOrganization: vi.fn(),
      },
      dispatch: vi.fn(),
    });

    wrapper = mount(Login, {
      global: {
        plugins: [i18n, noRumStore, router],
      },
    });

    wrapper.vm.name = "testuser";
    wrapper.vm.password = "password123";

    await wrapper.vm.onSignIn();
    expect(mockUseLocalOrganization).toHaveBeenCalledWith("");
  });

  it("shows a rejected sign in as an inline alert, not a toast, and clears it on retry", async () => {
    const authService = await import("@/services/auth");
    (authService.default.sign_in_user as any).mockRejectedValueOnce({ response: { status: 401 } });
    mockNotify.mockClear();

    wrapper = mount(Login, { global: { plugins: [i18n, store, router] } });
    wrapper.vm.name = "testuser";
    wrapper.vm.password = "wrongpassword";
    await wrapper.vm.onSignIn();
    await flushPromises();

    await wrapper.find('[data-test="login-as-internal-user"]').trigger("click");
    const alert = wrapper.find('[data-test="login-error-message"]');
    expect(alert.attributes("role")).toBe("alert");
    expect(alert.text()).toBe("Invalid username or password");
    expect(mockNotify).not.toHaveBeenCalled();

    (authService.default.sign_in_user as any).mockResolvedValueOnce({ data: { status: false } });
    await wrapper.vm.onSignIn();
    await flushPromises();
    expect(wrapper.find('[data-test="login-error-message"]').exists()).toBe(false);
  });

  it("should handle failed sign in form validation reset", async () => {
    const authService = await import("@/services/auth");

    (authService.default.sign_in_user as any).mockResolvedValueOnce({
      data: {
        status: false,
        message: "Invalid credentials",
      },
    });

    wrapper = mount(Login, {
      global: {
        plugins: [i18n, store, router],
      },
    });

    wrapper.vm.name = "testuser";
    wrapper.vm.password = "wrongpassword";

    await wrapper.vm.onSignIn();

    // submitting is reset and error toast is shown
    expect(wrapper.vm.submitting).toBe(false);
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Invalid credentials" }),
    );
  });

  it("should handle null response from get_dex_login", async () => {
    const authService = await import("@/services/auth");
    (authService.default.get_dex_login as any).mockResolvedValueOnce(null);

    wrapper = mount(Login, {
      global: {
        plugins: [i18n, store, router],
      },
    });

    await wrapper.vm.loginWithSSo();
    expect(window.location.href).toBe(""); // Should not change
  });

  it("exposes the internal-login toggle as a button with aria-expanded", async () => {
    store.state.zoConfig.sso_enabled = true;
    store.state.zoConfig.native_login_enabled = true;
    wrapper = mount(Login, { global: { plugins: [i18n, store, router] } });
    const toggle = wrapper.find('[data-test="login-as-internal-user"]');
    expect(toggle.element.tagName).toBe("BUTTON");
    expect(toggle.attributes("aria-expanded")).toBe("false");
    await toggle.trigger("click");
    expect(toggle.attributes("aria-expanded")).toBe("true");
  });

  it("moves focus to the email field when the internal login opens", async () => {
    store.state.zoConfig.sso_enabled = true;
    store.state.zoConfig.native_login_enabled = true;
    wrapper = mount(Login, {
      attachTo: document.body,
      global: { plugins: [i18n, store, router] },
    });
    await wrapper.find('[data-test="login-as-internal-user"]').trigger("click");
    await flushPromises();
    expect(document.activeElement?.getAttribute("data-test")).toBe("login-user-id-field");
  });

  // OForm migration: the internal-user login form must submit on Enter (native
  // <form> submit) and validate email/password before calling the auth service.
  describe("internal login form (OForm)", () => {
    let internalStore: any;

    beforeEach(() => {
      // sso_enabled false => showSSO false => the OForm block renders directly.
      internalStore = createStore({
        state: {
          zoConfig: {
            sso_enabled: false,
            native_login_enabled: true,
            rum: { enabled: false },
          },
          userInfo: { email: "test@example.com" },
        },
        actions: {
          setUserInfo: vi.fn(),
          setCurrentUser: vi.fn(),
          setSelectedOrganization: vi.fn(),
        },
        dispatch: vi.fn(),
      });

      wrapper = mount(Login, {
        attachTo: "#app",
        global: { plugins: [i18n, internalStore, router] },
      });
    });

    it("should not call sign_in_user and should show errors when submitting an empty form", async () => {
      const authService = await import("@/services/auth");

      await wrapper.find("form").trigger("submit");
      await flushPromises();

      expect(authService.default.sign_in_user).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="login-user-id-error"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="login-password-error"]').exists()).toBe(true);
    });

    it("should show an invalid-email error and not submit when the email is malformed", async () => {
      const authService = await import("@/services/auth");

      await wrapper.find('[data-test="login-user-id-field"]').setValue("not-an-email");
      await wrapper.find('[data-test="login-password-field"]').setValue("password123");
      await wrapper.find("form").trigger("submit");
      await flushPromises();

      expect(authService.default.sign_in_user).not.toHaveBeenCalled();
      const emailError = wrapper.find('[data-test="login-user-id-error"]');
      expect(emailError.exists()).toBe(true);
      expect(emailError.attributes("data-test-error-text")).toBe("Please enter a valid email");
    });

    it("should call sign_in_user with the entered credentials when the form is submitted with valid values", async () => {
      const authService = await import("@/services/auth");

      await wrapper.find('[data-test="login-user-id-field"]').setValue("user@example.com");
      await wrapper.find('[data-test="login-password-field"]').setValue("password123");
      await wrapper.find("form").trigger("submit");

      // Async schema validation resolves before onSubmit runs, so poll rather
      // than assume a fixed number of microtask ticks.
      await vi.waitFor(() =>
        expect(authService.default.sign_in_user).toHaveBeenCalledWith({
          name: "user@example.com",
          password: "password123",
        }),
      );
    });
  });
});
