import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent } from "vue";
import { createStore } from "vuex";

import appStore from "@/stores";

import type { PackInstallRecord, StarterPack } from "./types";
import { StarterPackBusyError, StarterPackStaleError } from "./types";
import { markRunStartedHere, RUN_STALE_US } from "./useInstallRecords";
import { useStarterPackFlow } from "./useStarterPackFlow";

const fake = vi.hoisted(() => ({
  installs: [] as PackInstallRecord[],
  listError: null as unknown,
  onList: null as null | (() => void),
  installPack: vi.fn(),
  previewPack: vi.fn(),
  refreshResources: vi.fn(),
  push: vi.fn(async () => undefined),
  alerts: [] as Array<{ enabled: boolean }>,
  holdAlerts: null as Promise<void> | null,
  holdDashboards: null as Promise<void> | null,
  deletedDashboards: [] as string[],
}));

vi.mock("./useStarterPacks", () => ({
  useStarterPacks: () => ({
    installPack: fake.installPack,
    previewPack: fake.previewPack,
    listInstalls: async () => {
      if (fake.listError) throw fake.listError;
      fake.onList?.();
      return fake.installs;
    },
  }),
}));
vi.mock("vue-router", () => ({ useRouter: () => ({ push: fake.push }) }));
vi.mock("@/composables/query/readQuery", () => ({
  readQuery: async ({ queryKey }: { queryKey: unknown[] }) => {
    if (!queryKey.includes("dashboards")) {
      if (fake.holdAlerts) await fake.holdAlerts;
      return fake.alerts;
    }
    if (fake.holdDashboards) await fake.holdDashboards;
    const folder = queryKey[queryKey.length - 1];
    return fake.installs
      .flatMap(({ items }) => items)
      .filter(({ kind, id, folderId }) => kind === "dashboard" && id && folderId === folder)
      .filter(({ id }) => !fake.deletedDashboards.includes(id!))
      .map(({ id }) => ({ dashboard_id: id }));
  },
}));
vi.mock("@/composables/useOrgResources", () => ({ refreshOrgResources: fake.refreshResources }));

const PACK = {
  id: "kubernetes",
  alerts: ["a1"],
  savedViews: [],
  dashboards: [],
  nativeView: { feature: "kubernetes_monitoring", route: "infraKubernetes" },
} as unknown as StarterPack;

const record = (over: Partial<PackInstallRecord> = {}): PackInstallRecord => ({
  packId: "kubernetes",
  installId: "i1",
  status: "complete",
  installedAt: Date.now() * 1000,
  installedBy: "me@x",
  items: [
    { kind: "folder", itemId: "alerts", status: "created", id: "fa" },
    { kind: "dashboard", itemId: "overview", status: "created", id: "d1", folderId: "fd" },
    { kind: "alert", itemId: "a1", status: "created", id: "al1" },
  ],
  ...over,
});

const setup = (state: Record<string, unknown> = {}, pack: StarterPack = PACK) => {
  const store = createStore({
    state: {
      userInfo: { email: "me@x", role: "editor" },
      zoConfig: { features: {} },
      alertLibrary: { manifest: null },
      ...state,
    },
  });
  let flow!: ReturnType<typeof useStarterPackFlow>;
  mount(
    defineComponent({
      setup() {
        flow = useStarterPackFlow("org", pack);
        return () => null;
      },
    }),
    { global: { plugins: [store] } },
  );
  return flow;
};

describe("repair answers", () => {
  it("keeps every answer for the next preview and the install", async () => {
    const flow = setup();
    await flow.chooseStream("k8s_events", { to: "edge" });
    expect(fake.previewPack).toHaveBeenLastCalledWith(PACK, {
      streams: { k8s_events: { to: "edge" } },
      fields: {},
    });
  });

  it("drops an older preview that finishes after a newer answer", async () => {
    const flow = setup();
    let finishOld!: (value: unknown) => void;
    fake.previewPack.mockImplementationOnce(() => new Promise((done) => (finishOld = done)));
    const older = flow.loadPreview();
    const newest = { items: [], names: {}, notIncluded: [] };
    fake.previewPack.mockResolvedValueOnce(newest);
    await flow.loadPreview();
    finishOld({ items: [], names: { old: "x" }, notIncluded: [] });
    await older;
    expect(flow.preview.value).toEqual(newest);
    expect(flow.previewState.value).toBe("ready");
  });

  it("refuses __name__ as a field", async () => {
    const flow = setup();
    fake.previewPack.mockClear();
    await flow.chooseField("x", "__name__");
    expect(fake.previewPack).not.toHaveBeenCalled();
  });

  it("sends a field change to every stream that has the column", async () => {
    const flow = setup();
    fake.previewPack.mockResolvedValue({
      items: [],
      names: {},
      notIncluded: [],
      bindings: [
        { stream: "a", from: "x", to: "y", tier: "alias" },
        { stream: "b", from: "x", to: "y", tier: "alias" },
      ],
      columns: { a: ["z"], b: ["y"] },
    });
    await flow.loadPreview();
    await flow.chooseField("x", "z");
    expect(fake.previewPack.mock.lastCall?.[1].fields).toEqual({ "a/x": "z" });
  });
});

describe("useStarterPackFlow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fake.installs = [];
    fake.listError = null;
    fake.alerts = [];
    fake.holdAlerts = null;
    fake.holdDashboards = null;
    fake.deletedDashboards = [];
    fake.previewPack.mockResolvedValue({ items: [], names: {}, notIncluded: [] });
  });

  it("hides a dashboard deleted by hand from the pack's items and its Open link", async () => {
    fake.installs = [record()];
    fake.deletedDashboards = ["d1"];
    const flow = setup();
    await flow.load();
    expect(flow.items.value.map(({ itemId }) => itemId)).toEqual(["a1"]);
    expect(flow.made.value.map(({ itemId }) => itemId)).toEqual(["a1"]);
    expect(flow.dashboardItem.value).toBeUndefined();
  });

  it("keeps a deleted dashboard hidden while a reload reads the folders again", async () => {
    fake.installs = [record()];
    fake.deletedDashboards = ["d1"];
    const flow = setup();
    await flow.load();
    let release!: () => void;
    fake.holdDashboards = new Promise<void>((done) => (release = done));
    const reloading = flow.load();
    await flushPromises();
    expect(flow.items.value.map(({ itemId }) => itemId)).toEqual(["a1"]);
    release();
    await reloading;
    expect(flow.items.value.map(({ itemId }) => itemId)).toEqual(["a1"]);
  });

  it("keeps a dashboard that is still there", async () => {
    fake.installs = [record()];
    const flow = setup();
    await flow.load();
    expect(flow.items.value.map(({ itemId }) => itemId)).toEqual(["overview", "a1"]);
    expect(flow.dashboardItem.value?.id).toBe("d1");
  });

  it("has no counts before the preview, then counts what the popup would create", async () => {
    const flow = setup();
    expect([flow.dashboardCount.value, flow.alertCount.value, flow.viewCount.value]).toEqual([
      null,
      null,
      null,
    ]);
    fake.previewPack.mockResolvedValue({
      items: [
        { kind: "folder", itemId: "alerts", status: "pending" },
        { kind: "dashboard", itemId: "overview", status: "pending" },
        { kind: "alert", itemId: "a1", status: "pending" },
        { kind: "alert", itemId: "a2", status: "existing" },
      ],
      names: {},
      notIncluded: [{ kind: "savedView", itemId: "events", name: "Events", reason: "no_data" }],
    });
    await flow.loadPreview();
    expect([flow.dashboardCount.value, flow.alertCount.value, flow.viewCount.value]).toEqual([
      1, 1, 0,
    ]);
  });

  it("links each created item to its own page, and each kind to its list in the pack folder", async () => {
    const pack = {
      ...PACK,
      savedViews: [
        {
          id: "events",
          name: "Events",
          search: { data: { stream: { streamType: "logs", selectedStream: ["k8s_events"] } } },
        },
      ],
    } as unknown as StarterPack;
    fake.installs = [
      record({
        items: [
          { kind: "folder", itemId: "dashboards", status: "created", id: "fd" },
          { kind: "dashboard", itemId: "overview", status: "created", id: "d1", folderId: "fd" },
          { kind: "alert", itemId: "a1", status: "created", id: "al1", folderId: "fa" },
          { kind: "savedView", itemId: "events", status: "created", id: "v1" },
        ],
      }),
    ];
    const flow = setup({}, pack);
    await flow.load();
    const [dashboard, alert, view] = flow.items.value;
    expect(flow.itemRoute(dashboard)).toEqual({
      name: "viewDashboard",
      query: { org_identifier: "org", dashboard: "d1", folder: "fd" },
    });
    expect(flow.itemRoute(alert)).toEqual({
      name: "alertDetail",
      params: { alert_id: "al1" },
      query: { org_identifier: "org", folder: "fa" },
    });
    expect(flow.itemRoute(view)).toEqual({
      name: "logs",
      query: { org_identifier: "org", stream_type: "logs", stream: "k8s_events" },
    });
    expect(flow.dashboardsRoute.value).toEqual({
      name: "dashboards",
      query: { org_identifier: "org", folder: "fd" },
    });
  });

  it("completes setup, excludes what the preview left out, and lands on the built-in view", async () => {
    fake.previewPack.mockResolvedValue({
      items: [],
      names: {},
      notIncluded: [
        { itemId: "no", reason: "no_data" },
        { itemId: "gone", reason: "unavailable" },
        { itemId: "mine", reason: "already_have" },
        { itemId: "plan", reason: "needs_plan" },
      ],
    });
    fake.installPack.mockResolvedValue(record());
    const flow = setup();
    expect(await flow.install()).toBe(true);
    expect(fake.installPack.mock.calls[0][1].exclude).toEqual(["no", "gone", "plan"]);
    await flow.land();
    expect(fake.push).toHaveBeenCalledWith({
      name: "viewDashboard",
      query: { org_identifier: "org", dashboard: "d1", folder: "fd" },
    });
  });

  it("counts the plan the user saw before the install record is first written", async () => {
    fake.previewPack.mockResolvedValue({
      items: [
        { kind: "folder", itemId: "alerts", status: "pending" },
        { kind: "dashboard", itemId: "overview", status: "pending" },
        { kind: "alert", itemId: "a1", status: "pending" },
        { kind: "alert", itemId: "a2", status: "pending" },
        { kind: "savedView", itemId: "v1", status: "existing" },
      ],
      names: {},
      notIncluded: [],
    });
    let finish!: (value: PackInstallRecord) => void;
    fake.installPack.mockImplementationOnce(() => new Promise((done) => (finish = done)));
    const flow = setup();
    await flow.loadPreview();
    const running = flow.install(undefined, { exclude: ["a2"] });
    await flushPromises();
    expect(flow.toCreate.value.map(({ itemId }) => itemId)).toEqual(["overview", "a1"]);
    expect(flow.made.value).toEqual([]);
    finish(record());
    await running;
    expect(flow.toCreate.value.map(({ itemId }) => itemId)).toEqual(["overview", "a1"]);
  });

  it("adds the ids the user unticked to the ones the preview left out", async () => {
    fake.previewPack.mockResolvedValue({
      items: [],
      names: {},
      notIncluded: [{ itemId: "no", reason: "no_data" }],
    });
    fake.installPack.mockResolvedValue(record());
    const flow = setup();
    await flow.install(undefined, { exclude: ["v1", "no"] });
    expect(fake.installPack.mock.calls[0][1].exclude).toEqual(["no", "v1"]);
    expect(fake.installPack.mock.calls[0][1].enableAlerts).toBe(false);
  });

  it("asks for started alerts and counts them on", async () => {
    fake.installPack.mockResolvedValue(record());
    fake.alerts = [{ alert_id: "al1", enabled: true }] as any;
    const flow = setup();
    await flow.install(undefined, { enableAlerts: true });
    expect(fake.installPack.mock.calls[0][1].enableAlerts).toBe(true);
    expect(flow.enabledAlertIds.value.has("al1")).toBe(true);
  });

  it("re-reads which pack alerts are on once the install finishes", async () => {
    const items = [
      ...record().items,
      { kind: "alert" as const, itemId: "a2", status: "existing" as const, id: "al2" },
      { kind: "alert" as const, itemId: "a3", status: "existing" as const, id: "al3" },
    ];
    fake.installPack.mockResolvedValue(record({ items }));
    fake.alerts = [
      { alert_id: "al1", enabled: true },
      { alert_id: "al2", enabled: true },
      { alert_id: "al3", enabled: false },
    ] as any;
    const flow = setup();
    await flow.install(undefined, { enableAlerts: true });
    expect([...flow.enabledAlertIds.value].sort()).toEqual(["al1", "al2"]);
  });

  it("keeps alerts it just created on when the tag search has not caught up", async () => {
    fake.installPack.mockResolvedValue(record());
    fake.alerts = [] as any;
    const flow = setup();
    await flow.install(undefined, { enableAlerts: true });
    expect(flow.enabledAlertIds.value.has("al1")).toBe(true);
  });

  it("passes the chosen destination to the install", async () => {
    fake.installPack.mockResolvedValue(record());
    const flow = setup();
    await flow.install(undefined, { enableAlerts: true, destination: "oncall" });
    expect(fake.installPack.mock.calls[0][1].destination).toBe("oncall");
  });

  it("never carries an earlier choice into an ordinary install", async () => {
    fake.installPack.mockResolvedValue(record());
    const flow = setup();
    await flow.install(undefined, { exclude: ["v1"], enableAlerts: true, destination: "oncall" });
    await flow.install();
    const second = fake.installPack.mock.calls[1][1];
    expect(second.enableAlerts).toBe(false);
    expect(second.destination).toBeUndefined();
    expect(second.exclude).not.toContain("v1");
  });

  it("retries an interrupted install with the choice stored on its record", async () => {
    fake.installs = [record({ status: "incomplete", enableAlerts: true, destination: "oncall" })];
    fake.installPack.mockResolvedValue(record());
    const flow = setup();
    await flow.load();
    expect(await flow.retry()).toBe(true);
    const retry = fake.installPack.mock.calls[0][1];
    expect(retry.enableAlerts).toBe(true);
    expect(retry.destination).toBe("oncall");
  });

  it("retries with the Email me failure stored on the record", async () => {
    fake.installs = [record({ status: "incomplete", emailFailure: "forbidden" })];
    fake.installPack.mockResolvedValue(record());
    const flow = setup();
    await flow.load();
    await flow.retry();
    expect(fake.installPack.mock.calls[0][1].emailFailure).toBe("forbidden");
    await flow.install(undefined, { emailFailure: "email" });
    expect(fake.installPack.mock.calls[1][1].emailFailure).toBe("email");
  });

  it("retries a record without a stored choice with alerts off", async () => {
    fake.installs = [record({ status: "incomplete" })];
    fake.installPack.mockResolvedValue(record());
    const flow = setup();
    await flow.load();
    await flow.retry();
    const retry = fake.installPack.mock.calls[0][1];
    expect(retry.enableAlerts).toBe(false);
    expect(retry.destination).toBeUndefined();
  });

  it("keeps alerts silent by default", async () => {
    fake.installPack.mockResolvedValue(record());
    const flow = setup();
    await flow.install();
    expect(fake.installPack.mock.calls[0][1].enableAlerts).toBe(false);
    expect(flow.enabledAlertIds.value.size).toBe(0);
  });

  it("counts only the alerts the install created", async () => {
    const items = record().items;
    fake.installs = [
      record({ items: [...items, { kind: "alert", itemId: "a2", status: "failed" }] }),
    ];
    const flow = setup();
    await flow.load();
    expect(flow.alertsTotal.value).toBe(1);
  });

  it("lands on the pack dashboard when the plan has no Kubernetes view", async () => {
    fake.installPack.mockResolvedValue(record());
    const flow = setup({ zoConfig: { features: { kubernetes_monitoring: "locked" } } });
    await flow.install();
    await flow.land();
    expect(fake.push).toHaveBeenCalledWith({
      name: "viewDashboard",
      query: { org_identifier: "org", dashboard: "d1", folder: "fd" },
    });
  });

  it("lands a pack without a built-in view on its dashboard whatever the plan", async () => {
    fake.installPack.mockResolvedValue(record({ packId: "hosts" }));
    const flow = setup({}, { ...PACK, id: "hosts", nativeView: undefined });
    await flow.install();
    expect(flow.licensed.value).toBe(false);
    await flow.land();
    expect(fake.push).toHaveBeenCalledWith({
      name: "viewDashboard",
      query: { org_identifier: "org", dashboard: "d1", folder: "fd" },
    });
  });

  it("names items from the pack itself until the preview has loaded", async () => {
    const pack = {
      ...PACK,
      alerts: ["lib/cpu", "lib/bare"],
      dashboards: [{ id: "host_metrics", title: "Host Metrics" }],
      savedViews: [{ id: "events", name: "Events" }],
      bundledAlerts: [{ entry: { id: "lib/cpu", title: "High CPU" }, file: {} }],
    } as unknown as StarterPack;
    fake.previewPack.mockRejectedValueOnce(new Error("down"));
    const flow = setup({}, pack);
    await flow.loadPreview();
    expect(["host_metrics", "events", "lib/cpu", "lib/bare"].map(flow.nameOf)).toEqual([
      "Host Metrics",
      "Events",
      "High CPU",
      "lib/bare",
    ]);
  });

  it("names a Library alert from the cached Library before the preview has loaded", () => {
    const pack = { ...PACK, alerts: ["lib/cpu"] } as unknown as StarterPack;
    const manifest = { alerts: [{ id: "lib/cpu", title: "Host high CPU usage" }] };
    const flow = setup({ alertLibrary: { manifest } }, pack);
    expect(flow.nameOf("lib/cpu")).toBe("Host high CPU usage");
  });

  it("names a Use all copy by its alert and stream, before and after the preview", async () => {
    const pack = { ...PACK, alerts: ["lib/cpu"] } as unknown as StarterPack;
    const manifest = { alerts: [{ id: "lib/cpu", title: "High CPU" }] };
    const flow = setup({ alertLibrary: { manifest } }, pack);
    expect(flow.nameOf("lib/cpu@edge")).toBe("High CPU (edge)");
    fake.previewPack.mockResolvedValueOnce({ items: [], names: {}, notIncluded: [] });
    await flow.loadPreview();
    expect(flow.nameOf("lib/cpu@edge")).toBe("High CPU (edge)");
  });

  const refused = Object.assign(new Error("http"), {
    response: { status: 403 },
    config: { method: "post" },
  });
  const refusedRead = Object.assign(new Error("http"), {
    response: { status: 403 },
    config: { method: "get" },
  });

  it("calls a refused preview forbidden, not a load error to retry", async () => {
    fake.previewPack.mockRejectedValueOnce(refused);
    const flow = setup();
    await flow.loadPreview();
    expect(flow.previewState.value).toBe("forbidden");
    expect(flow.forbidden.value).toBe(true);
    fake.previewPack.mockRejectedValueOnce(new Error("down"));
    await flow.loadPreview();
    expect(flow.previewState.value).toBe("error");
  });

  it("calls a refused record read forbidden, not a load failure", async () => {
    fake.listError = refused;
    const flow = setup();
    await flow.load();
    expect(flow.forbidden.value).toBe(true);
    expect(flow.loadFailed.value).toBe(false);
    fake.listError = new Error("down");
    await flow.load();
    expect(flow.loadFailed.value).toBe(true);
  });

  it("goes back to the review after a refused setup, and says only a failed one", async () => {
    fake.installPack.mockRejectedValueOnce(refused);
    const flow = setup();
    expect(await flow.install()).toBe(false);
    expect(flow.forbidden.value).toBe(false);
    expect(flow.installFailed.value).toBe(false);
    expect(flow.record.value).toBeNull();
    expect(flow.running.value).toBe(false);
    expect(flow.interrupted.value).toBe(false);
    fake.installPack.mockRejectedValueOnce(new Error("down"));
    await flow.install();
    expect(flow.installFailed.value).toBe(true);
  });

  it("locks the setup when a read it needs is refused, though the records still load", async () => {
    fake.installPack.mockRejectedValueOnce(refusedRead);
    const flow = setup();
    await flow.install();
    expect(flow.forbidden.value).toBe(true);
    expect(flow.installFailed.value).toBe(false);
  });

  it("locks the setup when its planning read is refused after the claim", async () => {
    fake.installPack.mockImplementationOnce(async (_pack, { onProgress }) => {
      onProgress(record({ status: "installing", items: [], updatedAt: Date.now() * 1000 }));
      throw refusedRead;
    });
    const flow = setup();
    await flow.install();
    expect(flow.forbidden.value).toBe(true);
    expect(flow.record.value).toBeNull();
  });

  describe("a run whose claim is held but not planned", () => {
    const pending = { kind: "alert", itemId: "a1", status: "pending" } as const;
    const unplanned = () =>
      record({ status: "installing", items: [], updatedAt: Date.now() * 1000 });

    it("is setting up at once, with the counts of the plan it started from", async () => {
      fake.previewPack.mockResolvedValue({ items: [pending], names: {}, notIncluded: [] });
      let finish!: () => void;
      fake.installPack.mockImplementationOnce(async (_pack, { onProgress }) => {
        onProgress(unplanned());
        await new Promise<void>((done) => (finish = done));
        return record();
      });
      const flow = setup();
      const run = flow.install();
      await flushPromises();
      expect([flow.running.value, flow.claimed.value]).toEqual([true, true]);
      expect([flow.made.value.length, flow.toCreate.value.length]).toEqual([0, 1]);
      finish();
      await run;
    });

    it("goes back to the review when its plan fails, for its claim was withdrawn", async () => {
      fake.installPack.mockImplementationOnce(async (_pack, { onProgress }) => {
        onProgress(unplanned());
        throw new Error("down");
      });
      const flow = setup();
      expect(await flow.install()).toBe(false);
      expect(flow.record.value).toBeNull();
      expect(flow.interrupted.value).toBe(false);
      expect(flow.installFailed.value).toBe(true);
    });

    it("stays a stopped setup that can be continued when a resume's plan fails", async () => {
      fake.installs = [record({ status: "incomplete", runId: "r1", items: [pending] })];
      const flow = setup();
      await flow.load();
      fake.installPack.mockImplementationOnce(async (_pack, { onProgress }) => {
        onProgress(unplanned());
        fake.installs = [record({ status: "incomplete", runId: "r2", items: [pending] })];
        throw new Error("down");
      });
      expect(await flow.retry()).toBe(false);
      expect(flow.interrupted.value).toBe(true);
      expect(flow.installFailed.value).toBe(true);
      fake.installPack.mockResolvedValueOnce(record());
      expect(await flow.retry()).toBe(true);
    });
  });

  it("never calls another user's running setup stopped after its own refused start", async () => {
    const flow = setup();
    fake.installs = [
      record({ installedBy: "other@x", status: "installing", updatedAt: Date.now() * 1000 }),
    ];
    fake.installPack.mockRejectedValueOnce(refused);
    await flow.install();
    expect(flow.interrupted.value).toBe(false);
    expect(flow.runningBy.value).toBe("other@x");
  });

  it("reads a setup refused partway as stopped, with no second message", async () => {
    fake.installPack.mockImplementationOnce(async (_pack, { onProgress }) => {
      onProgress(record({ status: "installing", updatedAt: Date.now() * 1000 }));
      throw refused;
    });
    const flow = setup();
    expect(await flow.install()).toBe(false);
    expect(flow.interrupted.value).toBe(true);
    expect(flow.installFailed.value).toBe(false);
    expect(flow.forbidden.value).toBe(false);
  });

  it("holds its claim from the first progress, and keeps a stopped setup stopped until then", async () => {
    fake.installs = [record({ status: "incomplete" })];
    const flow = setup();
    await flow.load();
    expect(flow.claimed.value).toBe(false);
    let claim!: () => void;
    let finish!: () => void;
    fake.installPack.mockImplementationOnce(async (_pack, { onProgress }) => {
      await new Promise<void>((done) => (claim = done));
      onProgress(record({ status: "installing" }));
      await new Promise<void>((done) => (finish = done));
      return record();
    });
    const run = flow.retry();
    await flushPromises();
    expect([flow.running.value, flow.claimed.value, flow.interrupted.value]).toEqual([
      true,
      false,
      true,
    ]);
    claim();
    await flushPromises();
    expect([flow.running.value, flow.claimed.value, flow.interrupted.value]).toEqual([
      true,
      true,
      false,
    ]);
    finish();
    expect(await run).toBe(true);
  });

  it("keeps what a failed folder blocked as failed until a retry holds its claim", async () => {
    fake.installs = [
      record({
        status: "incomplete",
        items: [
          { kind: "folder", itemId: "alerts", status: "failed" },
          { kind: "alert", itemId: "a1", status: "pending" },
        ],
      }),
    ];
    const flow = setup();
    await flow.load();
    expect(flow.failed.value).toHaveLength(1);
    let refuse!: () => void;
    fake.installPack.mockImplementationOnce(async () => {
      await new Promise<void>((done) => (refuse = done));
      throw refused;
    });
    const run = flow.retry();
    await flushPromises();
    expect(flow.failed.value).toHaveLength(1);
    refuse();
    expect(await run).toBe(false);
    expect(flow.interrupted.value).toBe(true);
    expect(flow.failed.value).toHaveLength(1);
  });

  it("names who is already setting the pack up, and clears it on the next setup", async () => {
    fake.installPack.mockRejectedValueOnce(new StarterPackBusyError("first@x"));
    const flow = setup();
    expect(await flow.install()).toBe(false);
    expect(flow.busyBy.value).toBe("first@x");
    expect(flow.installFailed.value).toBe(false);
    expect(flow.forbidden.value).toBe(false);
    fake.installPack.mockResolvedValueOnce(record());
    await flow.install();
    expect(flow.busyBy.value).toBeNull();
  });

  it("drops ask an admin once a later read or preview succeeds", async () => {
    fake.previewPack.mockRejectedValueOnce(refused);
    const flow = setup();
    await flow.loadPreview();
    expect(flow.forbidden.value).toBe(true);
    await flow.loadPreview();
    expect(flow.forbidden.value).toBe(false);

    fake.listError = refused;
    await flow.load();
    expect(flow.forbidden.value).toBe(true);
    fake.listError = null;
    await flow.load();
    expect(flow.forbidden.value).toBe(false);
  });

  it("drops the busy notice once a reload finds no setup running", async () => {
    fake.installPack.mockRejectedValue(new StarterPackBusyError("first@x"));
    const flow = setup();
    await flow.install();
    fake.installs = [record({ installedBy: "first@x", status: "installing" })];
    await flow.load();
    expect(flow.busyBy.value).toBe("first@x");
    fake.installs = [record({ installedBy: "first@x" })];
    await flow.load();
    expect(flow.busyBy.value).toBeNull();
  });

  it("shows partial progress, then failed items, then retry to complete", async () => {
    const incomplete = record({
      status: "incomplete",
      items: [
        { kind: "alert", itemId: "a1", status: "created", id: "1" },
        { kind: "alert", itemId: "a2", status: "failed" },
      ],
    });
    fake.installPack.mockImplementationOnce(async (_pack, { onProgress }) => {
      onProgress({ ...incomplete, status: "installing" });
      return incomplete;
    });
    const flow = setup();
    expect(await flow.install()).toBe(false);
    expect(flow.failed.value).toHaveLength(1);
    expect(flow.interrupted.value).toBe(true);
    fake.installPack.mockResolvedValueOnce(record());
    expect(await flow.install()).toBe(true);
    expect(flow.interrupted.value).toBe(false);
  });

  it("treats an install record left unfinished as interrupted on return", async () => {
    fake.installs = [
      record({ installId: "old" }),
      record({ installId: "i2", status: "installing", installedAt: Date.now() * 1000 - 600e6 }),
    ];
    const flow = setup();
    await flow.load();
    expect(flow.record.value?.installId).toBe("i2");
    expect(flow.interrupted.value).toBe(true);
  });

  it("names who started an unfinished setup when it was not this user", async () => {
    fake.installs = [record({ status: "incomplete", installedBy: "other@x" })];
    const other = setup();
    await other.load();
    expect(other.interrupted.value).toBe(true);
    expect(other.interruptedBy.value).toBe("other@x");

    fake.installs = [record({ status: "incomplete", installedBy: undefined })];
    const unknown = setup();
    await unknown.load();
    expect(unknown.interruptedBy.value).toBe("");

    fake.installs = [record({ status: "incomplete" })];
    const own = setup();
    await own.load();
    expect(own.interruptedBy.value).toBeNull();
    fake.installs = [record()];
    const done = setup();
    await done.load();
    expect(done.interruptedBy.value).toBeNull();
  });

  it("shows this user's own unfinished setup over someone else's", async () => {
    fake.installs = [
      record({ installId: "theirs", status: "incomplete", installedBy: "other@x" }),
      record({ installId: "mine", status: "incomplete" }),
    ];
    const flow = setup();
    await flow.load();
    expect(flow.record.value?.installId).toBe("mine");
    expect(flow.interruptedBy.value).toBeNull();
  });

  it("counts the items a failed folder left unmade as failed, so they can be retried", async () => {
    const stopped = record({
      status: "incomplete",
      items: [
        { kind: "folder", itemId: "alerts", status: "failed" },
        { kind: "dashboard", itemId: "overview", status: "pending" },
        { kind: "alert", itemId: "a1", status: "pending" },
      ],
    });
    fake.installs = [stopped];
    fake.installPack.mockResolvedValueOnce(stopped);
    const flow = setup();
    expect(await flow.install()).toBe(false);
    expect(flow.failed.value.map(({ itemId }) => itemId)).toEqual(["overview", "a1"]);
    expect(flow.toCreate.value).toHaveLength(2);
    fake.installPack.mockResolvedValueOnce(record());
    expect(await flow.retry()).toBe(true);
    expect(flow.failed.value).toHaveLength(0);
  });

  it("counts a failed folder that blocked nothing as the failure, so Retry is offered", async () => {
    fake.installPack.mockResolvedValueOnce(
      record({
        status: "incomplete",
        items: [
          { kind: "folder", itemId: "alerts", status: "failed" },
          { kind: "dashboard", itemId: "overview", status: "existing", id: "d1" },
          { kind: "alert", itemId: "a1", status: "skipped" },
        ],
      }),
    );
    const flow = setup();
    expect(await flow.install()).toBe(false);
    expect(flow.failed.value.map(({ kind, itemId }) => [kind, itemId])).toEqual([
      ["folder", "alerts"],
    ]);
    expect(flow.items.value.some(({ kind }) => kind === "folder")).toBe(false);
  });

  it("refreshes the org's resources check after every install", async () => {
    fake.installs = [record()];
    const flow = setup();
    fake.installPack.mockResolvedValueOnce(record());
    await flow.install();
    expect(fake.refreshResources).toHaveBeenLastCalledWith("org");
    fake.installPack.mockRejectedValueOnce(new Error("down"));
    await flow.install();
    expect(fake.refreshResources).toHaveBeenCalledTimes(2);
    expect(fake.refreshResources.mock.calls.every(([org]) => org === "org")).toBe(true);
  });

  it.each([
    ["success", () => fake.installPack.mockResolvedValueOnce(record())],
    ["failure", () => fake.installPack.mockRejectedValueOnce(new Error("down"))],
  ])(
    "drops the session's catalog and gate answer once a setup ends in %s",
    async (_how, arrange) => {
      window.sessionStorage.setItem("o2.starterPacks.catalog.org", "{}");
      window.sessionStorage.setItem("o2.starterPacks.catalog.other", "{}");
      appStore.commit("setUserInfo", { email: "me@x" });
      window.sessionStorage.setItem("o2.starterPacks.gate.org.me@x", "open");
      arrange();
      await setup().install();
      expect(Object.keys(window.sessionStorage)).toEqual(["o2.starterPacks.catalog.other"]);
      window.sessionStorage.clear();
      appStore.commit("setUserInfo", {});
    },
  );

  it("lands an unlicensed org on the dashboard it already has when nothing is left to create", async () => {
    fake.previewPack.mockResolvedValue({
      items: [
        { kind: "dashboard", itemId: "overview", status: "existing", id: "d9", folderId: "f9" },
      ],
      names: {},
      notIncluded: [],
    });
    const flow = setup({ zoConfig: { features: { kubernetes_monitoring: "locked" } } });
    await flow.loadPreview();
    await flow.land();
    expect(fake.push).toHaveBeenCalledWith({
      name: "viewDashboard",
      query: { org_identifier: "org", dashboard: "d9", folder: "f9" },
    });
  });

  it("stays put when the pack made no dashboard", async () => {
    const flow = setup({ zoConfig: { features: { kubernetes_monitoring: "locked" } } });
    await flow.land();
    expect(fake.push).not.toHaveBeenCalled();
  });
});

describe("a setup that is running or stopped", () => {
  const MINUTE_US = 60_000_000;
  const ago = (us: number) => Date.now() * 1000 - us;
  const theirs = (over: Partial<PackInstallRecord> = {}) =>
    record({
      status: "incomplete",
      installedBy: "other@x",
      installedAt: ago(MINUTE_US * 20),
      updatedAt: ago(MINUTE_US * 10),
      items: [
        { kind: "alert", itemId: "a1", status: "created", id: "al1" },
        { kind: "alert", itemId: "a2", status: "pending" },
      ],
      ...over,
    });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    fake.installs = [];
    fake.previewPack.mockResolvedValue({ items: [], names: {}, notIncluded: [] });
  });

  it("lets a member who can set up finish another user's stopped setup", async () => {
    fake.installs = [theirs()];
    const flow = setup();
    await flow.load();
    expect(flow.interrupted.value).toBe(true);
    expect(flow.runningBy.value).toBeNull();

    fake.installPack.mockResolvedValueOnce(theirs({ status: "complete" }));
    expect(await flow.retry()).toBe(true);
    expect(flow.busyBy.value).toBeNull();
    expect(flow.record.value?.installedBy).toBe("other@x");
  });

  it("shows a setup this user runs in another tab as running, not stopped", async () => {
    fake.installs = [theirs({ status: "installing", installedBy: "me@x", updatedAt: ago(5e6) })];
    const flow = setup();
    await flow.load();
    expect(flow.interrupted.value).toBe(false);
    expect(flow.runningBy.value).toBe("me@x");
  });

  it("shows the same setup as stopped once its record is 10 minutes old", async () => {
    fake.installs = [theirs({ status: "installing", installedBy: "me@x" })];
    const flow = setup();
    await flow.load();
    expect(flow.interrupted.value).toBe(true);
    expect(flow.runningBy.value).toBeNull();
  });

  it("reads a record with no updatedAt by its start time", async () => {
    fake.installs = [
      theirs({ status: "installing", updatedAt: undefined, installedAt: ago(MINUTE_US * 10) }),
    ];
    const flow = setup();
    await flow.load();
    expect(flow.interrupted.value).toBe(true);
  });

  it("reads a run by the time of the load, not by the last clock tick", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const flow = setup();
    // A background tab's clock stops ticking, so the next load is an hour on.
    vi.setSystemTime(Date.now() + 3_600_000);
    fake.installs = [theirs({ status: "installing", updatedAt: ago(5e6) })];
    await flow.load();
    vi.useRealTimers();
    expect(flow.runningBy.value).toBe("other@x");
    expect(flow.interrupted.value).toBe(false);
  });

  it("turns a running setup into a stopped one once a re-read confirms it, without a reload", async () => {
    vi.useFakeTimers();
    fake.installs = [theirs({ status: "installing", updatedAt: ago(5e6) })];
    const flow = setup();
    await flow.load();
    expect(flow.runningBy.value).toBe("other@x");
    vi.advanceTimersByTime(RUN_STALE_US / 1000);
    expect(flow.runningBy.value).toBe("other@x");
    // The re-read judges by the clock of its own moment, so the clock stays moved until it lands.
    await vi.runOnlyPendingTimersAsync();
    expect(flow.runningBy.value).toBeNull();
    expect(flow.interrupted.value).toBe(true);
    vi.useRealTimers();
  });

  it("re-reads the record when a Finish finds the setup still running", async () => {
    fake.installs = [theirs({ status: "installing" })];
    const flow = setup();
    await flow.load();
    // Someone else resumes it between this view's re-read and its run.
    fake.installPack.mockImplementationOnce(async () => {
      fake.installs = [theirs({ status: "installing", updatedAt: ago(5e6) })];
      throw new StarterPackBusyError("other@x");
    });
    expect(await flow.retry()).toBe(false);
    expect(flow.busyBy.value).toBe("other@x");
    expect(flow.runningBy.value).toBe("other@x");
  });

  it("stops reading this tab's own failed run as running", async () => {
    fake.installPack.mockImplementationOnce(async (_pack, { onProgress }) => {
      onProgress(theirs({ status: "installing", installedBy: "me@x", updatedAt: ago(0) }));
      throw new Error("kv down");
    });
    const flow = setup();
    expect(await flow.install()).toBe(false);
    expect(flow.runningBy.value).toBeNull();
    expect(flow.interrupted.value).toBe(true);
  });

  describe("a page reload during this tab's own setup", () => {
    const mine = (runId: string) =>
      theirs({ status: "installing", installedBy: "me@x", updatedAt: ago(5e6), runId });

    afterEach(() => sessionStorage.clear());

    it("shows the setup the reload stopped as stopped at once, and finishes it", async () => {
      markRunStartedHere("reloaded");
      window.dispatchEvent(new Event("pagehide"));
      fake.installs = [mine("reloaded")];
      const flow = setup();
      await flow.load();
      expect(flow.runningBy.value).toBeNull();
      expect(flow.interrupted.value).toBe(true);

      fake.installPack.mockResolvedValueOnce(theirs({ status: "complete" }));
      expect(await flow.retry()).toBe(true);
      expect(fake.installPack.mock.lastCall?.[1].resumeOf).toBe("i1");
    });

    it("still shows a setup another tab runs as running", async () => {
      markRunStartedHere("reloaded");
      window.dispatchEvent(new Event("pagehide"));
      fake.installs = [mine("other-tab")];
      const flow = setup();
      await flow.load();
      expect(flow.runningBy.value).toBe("me@x");
      expect(flow.interrupted.value).toBe(false);
    });

    it("still shows the setup as running when its page was only kept for back/forward", async () => {
      markRunStartedHere("cached");
      window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }));
      fake.installs = [mine("cached")];
      const flow = setup();
      await flow.load();
      expect(flow.runningBy.value).toBe("me@x");
    });
  });

  describe("leaving the page during a setup", () => {
    const leave = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };

    it("asks before leaving only while the setup runs", async () => {
      let finish!: (value: PackInstallRecord) => void;
      fake.installPack.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      const flow = setup();
      expect(leave()).toBe(false);
      const run = flow.install();
      await flushPromises();
      expect(leave()).toBe(true);
      finish(theirs({ status: "complete" }));
      await run;
      expect(leave()).toBe(false);
    });

    it("stops asking once the setup fails", async () => {
      fake.installPack.mockRejectedValueOnce(new Error("kv down"));
      const flow = setup();
      await flow.install();
      expect(leave()).toBe(false);
    });
  });

  describe("a view that is out of date", () => {
    it("re-reads a setup it saw running once it goes quiet, and shows it set up", async () => {
      vi.useFakeTimers();
      fake.installs = [theirs({ status: "installing", updatedAt: ago(5e6) })];
      const flow = setup();
      await flow.load();
      expect(flow.runningBy.value).toBe("other@x");
      fake.installs = [theirs({ status: "complete" })];
      vi.advanceTimersByTime(RUN_STALE_US / 1000);
      expect(flow.interrupted.value).toBe(false);
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
      await flushPromises();
      expect(flow.installed.value).toBe(true);
      expect(flow.interrupted.value).toBe(false);
    });

    it("refreshes instead of finishing a setup another user has since finished", async () => {
      fake.installs = [theirs()];
      const flow = setup();
      await flow.load();
      fake.installs = [theirs({ status: "complete" })];
      expect(await flow.retry()).toBe(false);
      expect(fake.installPack).not.toHaveBeenCalled();
      expect(flow.installed.value).toBe(true);
    });

    it("refreshes instead of finishing a setup that is gone", async () => {
      fake.installs = [theirs()];
      const flow = setup();
      await flow.load();
      fake.installs = [];
      expect(await flow.retry()).toBe(false);
      expect(fake.installPack).not.toHaveBeenCalled();
      expect(flow.record.value).toBeNull();
    });

    it("still finishes a setup that goes quiet between the two reads of a Retry", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const now = Date.now();
      fake.installs = [
        theirs({ status: "installing", updatedAt: now * 1000 - RUN_STALE_US + 1000 }),
      ];
      const flow = setup();
      await flow.load();
      fake.onList = () => vi.setSystemTime(now + 2);
      fake.installPack.mockResolvedValueOnce(theirs({ status: "complete" }));
      try {
        expect(await flow.retry()).toBe(true);
        expect(fake.installPack).toHaveBeenCalledTimes(1);
      } finally {
        fake.onList = null;
        fake.installPack.mockReset();
        vi.useRealTimers();
      }
    });

    it("finishes only the setup it showed", async () => {
      fake.installs = [theirs()];
      const flow = setup();
      await flow.load();
      fake.installPack.mockResolvedValueOnce(theirs({ status: "complete" }));
      await flow.retry();
      expect(fake.installPack.mock.lastCall?.[1].resumeOf).toBe("i1");
    });

    it("refreshes when the setup to finish was taken over before the run began", async () => {
      fake.installs = [theirs()];
      const flow = setup();
      await flow.load();
      fake.installPack.mockRejectedValueOnce(new StarterPackStaleError());
      expect(await flow.retry()).toBe(false);
      expect(flow.busyBy.value).toBeNull();
      expect(flow.installFailed.value).toBe(false);
    });
  });
});
