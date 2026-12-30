import { afterEach, beforeAll, beforeEach, describe, it, expect, vi } from "vitest";

vi.mock("@/utils/whenPageSettled", () => ({
  ASSISTANT_WAIT_MS: 0,
  whenPageSettled: (task: () => void) =>
    typeof window.requestIdleCallback === "function"
      ? window.requestIdleCallback(task)
      : setTimeout(task, 1500),
}));
const rumInit = vi.hoisted(() => vi.fn());
const routerOnError = vi.hoisted(() => vi.fn());
const isStaleChunkError = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => vi.fn());
const logsInit = vi.hoisted(() => vi.fn());
const setInitialVersion = vi.hoisted(() => vi.fn());
const bindAccess = vi.hoisted(() => vi.fn());
const appMount = vi.hoisted(() => vi.fn());
const reoInit = vi.hoisted(() => vi.fn());
const warmLocaleSections = vi.hoisted(() => vi.fn());
const stopFirstNavigation = vi.hoisted(() => vi.fn());
const routerBeforeEach = vi.hoisted(() => vi.fn(() => stopFirstNavigation));
const firstRoute = vi.hoisted(() => {
  let settle = () => {};
  const ready = new Promise<void>((_resolve, reject) => {
    settle = () => reject(new Error("chunk"));
  });
  return { ready, fail: () => settle() };
});
const startLayoutReads = vi.hoisted(() => vi.fn());
const assistantInit = vi.hoisted(() => vi.fn());
const awsExports = vi.hoisted((): { isEnterprise?: string; isCloud?: string } => ({}));
const bootstrap = vi.hoisted(() => ({ wait: Promise.resolve() }));

vi.mock("@/services/config.queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/config.queries")>()),
  configQuery: () => ({}),
}));
vi.mock("vue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("vue")>();
  const app = { use: () => app, mount: appMount };
  return { ...actual, createApp: () => app };
});
vi.mock("@tanstack/vue-query", () => ({ VueQueryPlugin: {} }));
vi.mock("./stores", () => ({
  default: { state: { zoConfig: {}, API_ENDPOINT: "http://localhost:5080" }, dispatch: vi.fn() },
}));
vi.mock("./App.vue", () => ({ default: {} }));
vi.mock("./router", () => ({
  default: () => ({
    onError: routerOnError,
    beforeEach: routerBeforeEach,
    isReady: () => firstRoute.ready,
  }),
}));
vi.mock("@/layouts/startReads", () => ({ startLayoutReads }));
vi.mock("@/composables/assistant", () => ({
  assistantStore: { init: assistantInit, telemetryContext: vi.fn() },
}));
vi.mock("@/services/assistantAnalytics", () => ({ setAssistantTelemetryContext: vi.fn() }));
vi.mock("@/components/ai-assistant/share/chatShare", () => ({}));
vi.mock("./locales", () => ({
  default: { global: { t: (key: string) => key } },
  applyDocumentLocale: vi.fn(),
  getLocale: () => "en-US",
  // Fails, as with a language file that cannot download: the app must still open, in English.
  loadLocaleMessages: () => Promise.reject(new Error("offline")),
  warmLocaleSections,
}));
vi.mock("./aws-exports", () => ({ default: awsExports }));
vi.mock("@openobserve/browser-rum", () => ({ openobserveRum: { init: rumInit } }));
vi.mock("@openobserve/browser-logs", () => ({ openobserveLogs: { init: logsInit } }));
vi.mock("./services/reodotdev_analytics", () => ({ useReo: () => ({ reoInit }) }));
vi.mock("./composables/contextProviders", () => ({
  contextRegistry: { register: vi.fn() },
  createDefaultContextProvider: vi.fn(),
}));
vi.mock("./utils/buildVersionChecker", () => ({
  buildVersionChecker: { setInitialVersion, isStaleChunkError },
  isChunkLoadError: (e: { message?: string } | undefined) =>
    /dynamically imported module|Unable to preload CSS/.test(e?.message ?? ""),
}));
vi.mock("./composables/query/queryClient", () => ({
  queryClient: {
    fetchQuery: () =>
      bootstrap.wait.then(() => ({
        commit_hash: "abc123",
        // A stale server may still send rum in the bootstrap; the SDK must wait for login anyway.
        rum: {
          enabled: true,
          client_token: "t",
          application_id: "a",
          site: "s",
          service: "web",
          env: "test",
          version: "v0.70.0",
          organization_identifier: "o",
        },
      })),
  },
  setMutationNotifier: vi.fn(),
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));
vi.mock("@/utils/themeManager", () => ({ bootstrapTheme: vi.fn() }));
vi.mock("@/composables/useAccessStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/useAccessStore")>()),
  bindAccess,
}));

// main.ts boots the whole app on import, which can outlast the default hook timeout on a busy runner.
beforeAll(async () => {
  document.body.innerHTML = '<div id="o2-boot"></div>';
  await import("./main");
  await vi.waitFor(() => expect(setInitialVersion).toHaveBeenCalledWith("abc123"), {
    timeout: 20000,
  });
}, 60000);

describe("main.ts access store", () => {
  it("binds the access store to the app's router and store before the app mounts", async () => {
    const store = (await import("./stores")).default;
    expect(bindAccess).toHaveBeenCalledTimes(1);
    const [router, boundStore] = bindAccess.mock.calls[0];
    expect(router.onError).toBe(routerOnError);
    expect(boundStore).toBe(store);
    await vi.waitFor(() => expect(appMount).toHaveBeenCalled());
    expect(bindAccess.mock.invocationCallOrder[0]).toBeLessThan(
      appMount.mock.invocationCallOrder[0],
    );
  });
});

describe("main.ts text", () => {
  it("mounts although the language file failed, and only then fetches the other text", async () => {
    await vi.waitFor(() => expect(warmLocaleSections).toHaveBeenCalledTimes(1));
    expect(appMount).toHaveBeenCalled();
    expect(warmLocaleSections.mock.invocationCallOrder[0]).toBeGreaterThan(
      appMount.mock.invocationCallOrder[0],
    );
  });
});

describe("main.ts app outline", () => {
  it("keeps the index.html outline until the first route settles, even when that route fails", async () => {
    await vi.waitFor(() => expect(appMount).toHaveBeenCalled());
    expect(document.getElementById("o2-boot")).not.toBeNull();
    firstRoute.fail();
    await vi.waitFor(() => expect(document.getElementById("o2-boot")).toBeNull());
  });
});

describe("main.ts Reo", () => {
  it("starts the Reo script only after the app has mounted", async () => {
    await vi.waitFor(() => expect(reoInit).toHaveBeenCalledTimes(1));
    expect(appMount).toHaveBeenCalled();
    expect(reoInit.mock.invocationCallOrder[0]).toBeGreaterThan(
      appMount.mock.invocationCallOrder[0],
    );
  });
});

describe("main.ts RUM", () => {
  it("does not start the RUM or logs SDK from the unauthenticated bootstrap config", () => {
    expect(rumInit).not.toHaveBeenCalled();
    expect(logsInit).not.toHaveBeenCalled();
  });
});

describe("main.ts chunk load errors", () => {
  const originalLocation = window.location;
  const reload = vi.fn();
  const assign = vi.fn();
  const replace = vi.fn();
  const setHref = vi.fn();

  const preloadError = (message: string) => {
    const event = new Event("vite:preloadError", { cancelable: true }) as Event & {
      payload: Error;
    };
    event.payload = new Error(message);
    window.dispatchEvent(event);
    return event;
  };

  const stubLocation = () => {
    Object.defineProperty(window, "location", {
      configurable: true,
      writable: true,
      value: {
        get href() {
          return originalLocation.href;
        },
        set href(value: string) {
          setHref(value);
        },
        origin: originalLocation.origin,
        reload,
        assign,
        replace,
      },
    });
  };

  beforeEach(() => {
    isStaleChunkError.mockReset().mockResolvedValue(true);
    toast.mockClear();
    reload.mockReset();
    assign.mockReset();
    replace.mockReset();
    setHref.mockReset();
  });

  afterEach(() => {
    Object.defineProperty(window, "location", {
      configurable: true,
      writable: true,
      value: originalLocation,
    });
  });

  it("skips the stale check for a router error that is not a chunk failure", async () => {
    isStaleChunkError.mockResolvedValue(false);
    await routerOnError.mock.calls[0][0](new Error("navigation guard threw"));
    expect(isStaleChunkError).not.toHaveBeenCalled();
  });

  it("skips the stale check for a preload error that is not a chunk failure", async () => {
    isStaleChunkError.mockResolvedValue(false);
    const event = preloadError("something else");
    await Promise.resolve();
    expect(isStaleChunkError).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("offers the refresh toast for a stale route chunk without reloading", async () => {
    stubLocation();
    const error = new Error("Failed to fetch dynamically imported module: x.js");
    await routerOnError.mock.calls[0][0](error);
    expect(isStaleChunkError).toHaveBeenCalledWith(error);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(setHref).not.toHaveBeenCalled();
  });

  // The toast shows once per page, so each case needs a freshly booted main.ts.
  it.each([
    "Failed to fetch dynamically imported module: Alert.js",
    "Unable to preload CSS for /web/assets/a.css",
  ])(
    "offers the refresh toast for a stale preload of %s and lets the error propagate",
    async (message) => {
      vi.resetModules();
      await import("./main");
      stubLocation();
      const event = preloadError(message);
      await vi.waitFor(() => expect(toast).toHaveBeenCalled());
      expect(isStaleChunkError).toHaveBeenCalledWith(event.payload);
      expect(event.defaultPrevented).toBe(false);
      expect(reload).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      expect(setHref).not.toHaveBeenCalled();
    },
    60000,
  );
});

describe("main.ts first navigation", () => {
  const layout = [{ path: "/" }];
  const to = (over = {}) => ({ name: "logs", meta: {}, matched: layout, query: {}, ...over });
  type Guard = (_to: ReturnType<typeof to>) => void;

  const boot = async () => {
    vi.resetModules();
    const store = (await import("./stores")).default as unknown as {
      state: Record<string, unknown>;
    };
    store.state.loggedIn = true;
    store.state.userInfo = { email: "a@example.com" };
    await import("./main");
    const guard = (routerBeforeEach.mock.calls as unknown[][]).at(-1)![0] as Guard;
    const { fullConfigLoad } = await import("@/composables/useFullConfigLoad");
    const { setRuntimeHandle } = await import("@/composables/assistant/runtimeHandle");
    return { store, guard, fullConfigLoad, setRuntimeHandle };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  let idle: (() => void)[] = [];
  beforeEach(() => {
    startLayoutReads.mockClear();
    assistantInit.mockClear();
    stopFirstNavigation.mockClear();
    bootstrap.wait = Promise.resolve();
    idle = [];
    vi.stubGlobal("requestIdleCallback", (run: () => void) => idle.push(run));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    awsExports.isEnterprise = undefined;
  });

  it("starts the layout's reads for the org in the URL, once", async () => {
    const { guard } = await boot();
    guard(to({ query: { org_identifier: "acme" } }));
    expect(startLayoutReads).toHaveBeenCalledExactlyOnceWith("a@example.com", "acme");
    expect(stopFirstNavigation).toHaveBeenCalled();
  });

  it.each([
    ["the login page", { matched: [{ path: "/login" }] }],
    ["a public page", { meta: { public: true } }],
  ])("reads nothing on %s", async (_, over) => {
    const { guard } = await boot();
    guard(to(over));
    await settle();
    expect(startLayoutReads).not.toHaveBeenCalled();
  });

  it("reads nothing without a session", async () => {
    const { guard, store } = await boot();
    store.state.loggedIn = false;
    guard(to());
    await settle();
    expect(startLayoutReads).not.toHaveBeenCalled();
  });

  it("waits on enterprise for the bootstrap config, whose SSO flag decides what a 401 does", async () => {
    awsExports.isEnterprise = "true";
    let answer = () => {};
    bootstrap.wait = new Promise<void>((resolve) => (answer = resolve));
    const { guard } = await boot();
    guard(to());
    await settle();
    expect(startLayoutReads).not.toHaveBeenCalled();
    answer();
    await vi.waitFor(() => expect(startLayoutReads).toHaveBeenCalledTimes(1));
  });

  it("starts no assistant before the full config, then waits for idle", async () => {
    const { guard, fullConfigLoad } = await boot();
    guard(to());
    await settle();
    idle.splice(0).forEach((run) => run());
    await settle();
    expect(assistantInit).not.toHaveBeenCalled();

    fullConfigLoad.loadedOrg = "acme";
    await settle();
    expect(assistantInit).not.toHaveBeenCalled();
    idle.splice(0).forEach((run) => run());
    await vi.waitFor(() => expect(assistantInit).toHaveBeenCalledTimes(1));
  });

  it("starts the assistant at once when something builds its runtime before idle", async () => {
    const { guard, setRuntimeHandle } = await boot();
    guard(to());
    await settle();
    setRuntimeHandle({} as never);
    await vi.waitFor(() => expect(assistantInit).toHaveBeenCalledTimes(1));
  });

  it("starts the assistant with an enterprise Home, whose AI tab needs it", async () => {
    awsExports.isEnterprise = "true";
    let answer = () => {};
    bootstrap.wait = new Promise<void>((resolve) => (answer = resolve));
    const { guard } = await boot();
    guard(to({ name: "home" }));
    answer();
    await vi.waitFor(() => expect(assistantInit).toHaveBeenCalledTimes(1));
  });

  it("starts the assistant with any page when a reload has an open panel to put back", async () => {
    awsExports.isEnterprise = "true";
    sessionStorage.setItem(
      "o2.assistant.placement:user",
      JSON.stringify({ placement: { kind: "sidebar" }, previousPlacement: null }),
    );
    let answer = () => {};
    bootstrap.wait = new Promise<void>((resolve) => (answer = resolve));
    try {
      const { guard } = await boot();
      guard(to());
      answer();
      await vi.waitFor(() => expect(assistantInit).toHaveBeenCalledTimes(1));
    } finally {
      sessionStorage.removeItem("o2.assistant.placement:user");
    }
  });
});
