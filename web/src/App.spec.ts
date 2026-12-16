import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { nextTick } from "vue";
import { mount, VueWrapper } from "@vue/test-utils";
import { createStore } from "vuex";
import { createRouter, createWebHistory } from "vue-router";
import App from "@/App.vue";
import { applyCurrentTheme } from "@/utils/themeManager";

// Mock localStorage
const mockLocalStorage = {
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
  clear: vi.fn(),
};
Object.defineProperty(window, "localStorage", {
  value: mockLocalStorage,
});

// Spy on theme application so the org-settings watcher can be asserted
vi.mock("@/utils/themeManager", () => ({
  applyCurrentTheme: vi.fn(),
}));

// Mock aws-exports
vi.mock("@/aws-exports", () => ({
  default: {
    isCloud: "false",
  },
}));

describe("App.vue", () => {
  let wrapper: VueWrapper;
  let store: any;
  let router: any;
  let mockDispatch: ReturnType<typeof vi.fn>;
  let mockPush: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Reset mocks
    vi.clearAllMocks();
    mockLocalStorage.getItem.mockReturnValue(null);

    // Create mock store
    mockDispatch = vi.fn();
    store = createStore({
      state: {
        defaultThemeColors: {
          light: "#3F7994",
          dark: "#5B9FBE",
        },
        tempThemeColors: {
          light: null,
          dark: null,
        },
        theme: "light",
        organizationData: {
          organizationSettings: {},
        },
      },
      mutations: {},
      actions: {},
      dispatch: mockDispatch,
    });
    store.dispatch = mockDispatch;

    // Create mock router
    mockPush = vi.fn();
    router = createRouter({
      history: createWebHistory(),
      routes: [
        { path: "/", component: { template: "<div>Home</div>" } },
        { path: "/logs", component: { template: "<div>Logs</div>" } },
      ],
    });
    router.push = mockPush;
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  describe("Component Setup", () => {
    it("renders router-view correctly", () => {
      wrapper = mount(App, {
        global: {
          plugins: [store, router],
          stubs: {
            "router-view": true,
          },
        },
      });

      expect(wrapper.find("router-view-stub").exists()).toBe(true);
    });

    it("initializes without localStorage credentials", () => {
      mockLocalStorage.getItem.mockReturnValue(null);

      wrapper = mount(App, {
        global: {
          plugins: [store, router],
          stubs: {
            "router-view": true,
          },
        },
      });

      expect(mockLocalStorage.getItem).toHaveBeenCalledWith("creds");
      expect(mockPush).not.toHaveBeenCalled();
    });

    it("redirects to logs when credentials exist in localStorage", () => {
      const mockCreds = JSON.stringify({ username: "test", token: "abc123" });
      mockLocalStorage.getItem.mockReturnValue(mockCreds);

      wrapper = mount(App, {
        global: {
          plugins: [store, router],
          stubs: {
            "router-view": true,
          },
        },
      });

      expect(mockLocalStorage.getItem).toHaveBeenCalledWith("creds");
      expect(mockPush).toHaveBeenCalledWith("/logs");
    });

    it("handles empty string credentials", () => {
      mockLocalStorage.getItem.mockReturnValue("");

      wrapper = mount(App, {
        global: {
          plugins: [store, router],
          stubs: {
            "router-view": true,
          },
        },
      });

      expect(mockLocalStorage.getItem).toHaveBeenCalledWith("creds");
      expect(mockPush).not.toHaveBeenCalled();
    });

    it("handles localStorage access errors gracefully", () => {
      mockLocalStorage.getItem.mockImplementation(() => {
        throw new Error("localStorage not available");
      });

      // The component will throw because localStorage access fails in setup
      expect(() => {
        wrapper = mount(App, {
          global: {
            plugins: [store, router],
            stubs: {
              "router-view": true,
            },
          },
        });
      }).toThrow("localStorage not available");
    });
  });

  describe("Credential Handling", () => {
    it("handles valid JSON credentials", () => {
      const validCreds = JSON.stringify({ user: "test@example.com", token: "valid-token" });
      mockLocalStorage.getItem.mockReturnValue(validCreds);

      wrapper = mount(App, {
        global: {
          plugins: [store, router],
          stubs: {
            "router-view": true,
          },
        },
      });

      expect(mockPush).toHaveBeenCalledWith("/logs");
    });

    it("handles whitespace-only credentials", () => {
      mockLocalStorage.getItem.mockImplementation((key: string) =>
        key === "creds" ? "   " : null,
      );

      wrapper = mount(App, {
        global: {
          plugins: [store, router],
          stubs: {
            "router-view": true,
          },
        },
      });

      // Whitespace-only string is truthy in JavaScript, so it will redirect
      expect(mockPush).toHaveBeenCalledWith("/logs");
    });

    it("handles null credentials", () => {
      mockLocalStorage.getItem.mockReturnValue(null);

      wrapper = mount(App, {
        global: {
          plugins: [store, router],
          stubs: {
            "router-view": true,
          },
        },
      });

      expect(mockPush).not.toHaveBeenCalled();
    });

    it("handles undefined credentials", () => {
      mockLocalStorage.getItem.mockReturnValue(undefined);

      wrapper = mount(App, {
        global: {
          plugins: [store, router],
          stubs: {
            "router-view": true,
          },
        },
      });

      expect(mockPush).not.toHaveBeenCalled();
    });
  });

  describe("Store and Router Integration", () => {
    it("uses the provided store correctly", () => {
      wrapper = mount(App, {
        global: {
          plugins: [store, router],
          stubs: {
            "router-view": true,
          },
        },
      });

      // Verify store is accessible in component
      expect(wrapper.vm).toBeDefined();
    });

    it("uses the provided router correctly", () => {
      const mockCreds = JSON.stringify({ test: "data" });
      mockLocalStorage.getItem.mockReturnValue(mockCreds);

      wrapper = mount(App, {
        global: {
          plugins: [store, router],
          stubs: {
            "router-view": true,
          },
        },
      });

      expect(mockPush).toHaveBeenCalledWith("/logs");
    });

    it("handles router push errors gracefully", () => {
      const mockCreds = JSON.stringify({ test: "data" });
      mockLocalStorage.getItem.mockReturnValue(mockCreds);
      mockPush.mockImplementation(() => {
        throw new Error("Navigation failed");
      });

      // The component will throw because router.push fails
      expect(() => {
        wrapper = mount(App, {
          global: {
            plugins: [store, router],
            stubs: {
              "router-view": true,
            },
          },
        });
      }).toThrow("Navigation failed");
    });
  });

  describe("Component Structure", () => {
    it("has correct template structure", () => {
      wrapper = mount(App, {
        global: {
          plugins: [store, router],
          stubs: {
            "router-view": true,
          },
        },
      });

      const routerView = wrapper.find("router-view-stub");
      expect(routerView.exists()).toBe(true);
    });

    it("renders without any props", () => {
      wrapper = mount(App, {
        global: {
          plugins: [store, router],
          stubs: {
            "router-view": true,
          },
        },
      });

      expect(wrapper.props()).toEqual({});
    });
  });

  describe("Org theme colors", () => {
    const mountApp = () =>
      mount(App, {
        global: {
          plugins: [store, router],
          stubs: { "router-view": true },
        },
      });

    it("reapplies the theme once the org theme colors are loaded", async () => {
      wrapper = mountApp();
      vi.mocked(applyCurrentTheme).mockClear();

      store.state.organizationData.organizationSettings = {
        light_mode_theme_color: "#F9CD1C",
        dark_mode_theme_color: "#F9CD1C",
      };
      await nextTick();

      expect(applyCurrentTheme).toHaveBeenCalledTimes(1);
      expect(applyCurrentTheme).toHaveBeenCalledWith(store);
    });

    it("does not override a live preview from General Settings", async () => {
      wrapper = mountApp();
      vi.mocked(applyCurrentTheme).mockClear();

      store.state.tempThemeColors.light = "#123456";
      store.state.organizationData.organizationSettings = {
        light_mode_theme_color: "#F9CD1C",
      };
      await nextTick();

      expect(applyCurrentTheme).not.toHaveBeenCalled();
    });

    it("ignores org settings changes that leave the theme colors untouched", async () => {
      store.state.organizationData.organizationSettings = {
        light_mode_theme_color: "#F9CD1C",
      };
      wrapper = mountApp();
      vi.mocked(applyCurrentTheme).mockClear();

      store.state.organizationData.organizationSettings = {
        light_mode_theme_color: "#F9CD1C",
        scrape_interval: 30,
      };
      await nextTick();

      expect(applyCurrentTheme).not.toHaveBeenCalled();
    });
  });
});
