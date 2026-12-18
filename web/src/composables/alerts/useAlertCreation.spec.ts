import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  consumeDraftKeptOnArrival,
  formPrefillRevision,
  useAlertCreation,
} from "./useAlertCreation";
import {
  ALERT_PREFILL_KEY,
  readAlertPrefill,
  clearAlertPrefill,
} from "@/utils/alerts/alertPrefillStorage";
import { ALERT_PREFILL_VERSION, type AlertPrefill } from "@/ts/interfaces/alertPrefill";

const mockRouterPush = vi.fn();
const mockFrom = "/dashboards/view?dashboard=d1&tab=t1";
vi.mock("vue-router", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return {
    ...actual,
    useRouter: () => ({ push: mockRouterPush, currentRoute: { value: { fullPath: mockFrom } } }),
  };
});

const mockStore = { state: { selectedOrganization: { identifier: "acme" } } };
vi.mock("vuex", async (importOriginal) => {
  const actual = (await importOriginal()) as any;
  return { ...actual, useStore: () => mockStore };
});

const prefill = (overrides: Partial<AlertPrefill> = {}): AlertPrefill => ({
  version: ALERT_PREFILL_VERSION,
  source: "logs",
  sourceLabel: "k8s_logs",
  streamType: "logs",
  streamName: "k8s_logs",
  queryType: "sql",
  sql: 'SELECT * FROM "k8s_logs"',
  warnings: [],
  ...overrides,
});

describe("useAlertCreation", () => {
  beforeEach(() => {
    mockRouterPush.mockClear();
    clearAlertPrefill();
  });

  it("stores the prefill and routes to the alert form", () => {
    const { openAlertCreation } = useAlertCreation();
    expect(openAlertCreation(prefill())).toBe(true);

    expect(mockRouterPush).toHaveBeenCalledWith({
      name: "addAlert",
      query: { org_identifier: "acme", folder: "default", prefill: "logs" },
    });
    expect(readAlertPrefill()?.streamName).toBe("k8s_logs");
  });

  it("keeps the payload out of the URL", () => {
    const { openAlertCreation } = useAlertCreation();
    openAlertCreation(prefill({ sql: "SELECT * FROM huge".repeat(500) }));

    const query = mockRouterPush.mock.calls[0][0].query;
    expect(JSON.stringify(query).length).toBeLessThan(200);
    expect(query.panelData).toBeUndefined();
  });

  it("honours an explicit folder", () => {
    const { openAlertCreation } = useAlertCreation();
    openAlertCreation(prefill(), { folder: "team-a" });
    expect(mockRouterPush.mock.calls[0][0].query.folder).toBe("team-a");
  });

  it("normalizes before storing", () => {
    const { openAlertCreation } = useAlertCreation();
    openAlertCreation(prefill({ periodMinutes: 99_999 }));
    expect(readAlertPrefill()?.periodMinutes).toBe(1440);
  });

  it("refuses to navigate when the prefill is blocked, and stores nothing", () => {
    const { openAlertCreation } = useAlertCreation();
    expect(openAlertCreation(prefill({ streamName: "" }))).toBe(false);
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(ALERT_PREFILL_KEY)).toBeNull();
  });

  it("records where a panel alert started, so Cancel can return there", () => {
    const { openAlertCreation } = useAlertCreation();
    openAlertCreation(prefill({ source: "panel" }));
    expect(readAlertPrefill()?.returnTo).toBe(mockFrom);
    expect(mockRouterPush.mock.calls[0][0].query.returnTo).toBeUndefined();
  });

  it("records no return path for a source that lands on the alert list", () => {
    const { openAlertCreation } = useAlertCreation();
    openAlertCreation(prefill());
    expect(readAlertPrefill()?.returnTo).toBeUndefined();
  });

  const withAlerts = (state: string) => ({
    router: { push: mockRouterPush },
    store: { state: { ...mockStore.state, zoConfig: { features: { alerts: state } } } },
  });

  it("does nothing while alerts is license-locked", () => {
    const { openAlertCreation } = useAlertCreation(withAlerts("locked"));
    expect(openAlertCreation(prefill())).toBe(false);
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(ALERT_PREFILL_KEY)).toBeNull();
  });

  it("routes to the alert form while alerts is enabled", () => {
    const { openAlertCreation } = useAlertCreation(withAlerts("enabled"));
    expect(openAlertCreation(prefill())).toBe(true);
    expect(mockRouterPush).toHaveBeenCalledTimes(1);
  });

  it.each(["addAlert", "addAnomalyDetection", "editAlert", "editAnomalyDetection"])(
    "asks the open form to re-apply the prefill when launched from %s",
    async (name) => {
      mockRouterPush.mockResolvedValue(undefined);
      const before = formPrefillRevision.value;
      const { openAlertCreation } = useAlertCreation({
        router: {
          push: mockRouterPush,
          replace: mockRouterPush,
          currentRoute: { value: { name, fullPath: "/x" } },
        },
        store: mockStore,
      });
      openAlertCreation(prefill({ source: "library" }));
      await Promise.resolve();
      await Promise.resolve();
      expect(formPrefillRevision.value).toBe(before + 1);
    },
  );

  it.each([
    ["addAlert", "replace"],
    ["addAnomalyDetection", "replace"],
    ["editAlert", "push"],
    ["alertList", "push"],
  ] as const)("from %s the form opens by router.%s", (name, used) => {
    const router = { push: vi.fn(), replace: vi.fn(), currentRoute: { value: { name } } };
    useAlertCreation({ router, store: mockStore }).openAlertCreation(prefill());
    expect(router[used]).toHaveBeenCalledTimes(1);
    expect(router[used === "push" ? "replace" : "push"]).not.toHaveBeenCalled();
  });

  describe("draft kept across the push from the list-hosted form", () => {
    const from = (name: string, query: Record<string, string> = {}) => ({
      push: mockRouterPush,
      currentRoute: { value: { name, query, fullPath: "/x" } },
    });
    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    it("is handed to the fresh add-alert view once, then forgotten", async () => {
      mockRouterPush.mockResolvedValue(undefined);
      useAlertCreation({
        router: from("alertList", { action: "add" }),
        store: mockStore,
      }).openAlertCreation(prefill());
      await flush();
      expect(consumeDraftKeptOnArrival()).toBe(true);
      expect(consumeDraftKeptOnArrival()).toBe(false);
    });

    it("is dropped when the user chooses Stay", async () => {
      mockRouterPush.mockResolvedValue({ type: 8 });
      useAlertCreation({
        router: from("alertList", { action: "add" }),
        store: mockStore,
      }).openAlertCreation(prefill());
      await flush();
      expect(consumeDraftKeptOnArrival()).toBe(false);
    });

    it("is not set from a list without the form open", async () => {
      mockRouterPush.mockResolvedValue(undefined);
      useAlertCreation({ router: from("alertList"), store: mockStore }).openAlertCreation(
        prefill(),
      );
      await flush();
      expect(consumeDraftKeptOnArrival()).toBe(false);
    });
  });
});
