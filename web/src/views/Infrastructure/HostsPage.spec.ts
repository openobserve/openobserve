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

// The Hosts fleet page (design 4.8/§6): onboarding empty state, URL-carried state, banners, tinting.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import { createStore } from "vuex";
import { createRouter, createMemoryHistory } from "vue-router";
import { computed, defineComponent, h, nextTick, ref } from "vue";
import HostsPage from "./HostsPage.vue";
import i18n from "@/locales";
import analytics from "@/services/product_analytics";

// Mock factories only dereference these at mount time, so module-scope reactive state is safe.
vi.mock("./useHostsList", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./useHostsList")>()),
  useHostsList: () => hostsListState,
}));

const { fetchStreamMock } = vi.hoisted(() => ({ fetchStreamMock: vi.fn() }));

vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: fetchStreamMock,
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));

vi.mock("@/services/stream", () => ({
  default: {
    schema: vi.fn().mockResolvedValue({ data: { schema: [{ name: "k8s_node_uid" }] } }),
  },
}));

const isMobile = ref(false);
const lgUp = computed(() => !isMobile.value);
vi.mock("@/composables/useBreakpoint", () => ({ default: () => ({ isMobile, lgUp }) }));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

vi.mock("@/composables/useWorkloadDetection", () => ({
  useWorkloadDetection: () => ({ states: workloadStates, refresh: detectionRefresh }),
}));

const END = 1_700_000_900_000_000;
const HOUR_US = 60 * 60 * 1_000_000;

const makeRow = (over: any = {}) => ({
  rowKey: over.host_name ?? "web-01",
  hostNames: [
    {
      host_name: over.host_name ?? "web-01",
      status: over.status ?? "ACTIVE",
      lastSeenUs: 1_700_000_890_000_000,
      startUs: null,
      ownsSamples: true,
    },
  ],
  k8s_node_uid: null,
  cluster: null,
  kubernetes: false,
  cloud: null,
  machineSize: null,
  region: null,
  instanceId: null,
  host_name: over.host_name ?? "web-01",
  display_name: over.host_name ?? "web-01",
  k8s_node_name: null,
  os_type: "linux",
  status: "ACTIVE",
  cpu: 95,
  memoryPct: 50,
  memoryUsedBytes: 8_000_000_000,
  memoryTotalBytes: 16_000_000_000,
  disk: 45,
  diskUsedBytes: 45_000_000_000,
  diskTotalBytes: 100_000_000_000,
  diskMount: "/data",
  diskDevice: "/dev/sdb1",
  load: 1.5,
  cores: 4,
  loadPerCore: 0.375,
  lastSeenUs: 1_700_000_890_000_000,
  ...over,
});

const facet = (entries: Record<string, number>, visible = true) => ({
  visible,
  options: Object.entries(entries).map(([value, count]) => ({ value, count })),
});

const emptyFacets = () => ({
  total: 0,
  status: [],
  cloud: facet({}, false),
  kubernetes: facet({}, false),
  os: facet({}, false),
});

const hostsListState = {
  rows: ref<any[]>([]),
  loadedRange: ref<any>(null),
  filteredRows: ref<any[]>([]),
  pagedRows: ref<any[]>([]),
  facets: ref<any>(emptyFacets()),
  fleetSize: ref(0),
  multiCluster: ref(false),
  banners: ref({ liveness: false, lastSeen: false, capped: false, partial: false }),
  pageError: ref<string | null>(null),
  settling: ref(false),
  trends: ref(new Map()),
  trendState: ref("idle"),
  loadFailed: ref(false),
  nameFilter: ref(""),
  statusFilter: ref(""),
  cloudFilter: ref<string[]>([]),
  kubernetesFilter: ref<string[]>([]),
  osFilter: ref<string[]>([]),
  filterCount: ref(0),
  filtered: ref(false),
  clearFilters: vi.fn(),
  sortBy: ref<string | null>(null),
  sortDesc: ref(true),
  activeSort: ref({ by: "cpu", desc: true }),
  page: ref(1),
  pageSize: ref(50),
  setPageSize: vi.fn(),
  refresh: vi.fn().mockResolvedValue(undefined),
  reset: vi.fn(),
};

const workloadStates = ref<Record<string, string>>({
  hosts: "detected",
  kubernetes: "undetected",
});
const detectionRefresh = vi.fn();

// Renders the page's #cell-* templates per row so tint/tooltip markup is real.
const OTableStub = defineComponent({
  name: "OTable",
  props: [
    "data",
    "columns",
    "loading",
    "rowKey",
    "sortBy",
    "sortOrder",
    "pageSize",
    "currentPage",
    "tableId",
    "persistColumns",
    "enableColumnResize",
  ],
  emits: ["sort-change", "row-click", "update:page-size", "update:current-page"],
  setup(props: any, { slots }: any) {
    return () =>
      h("div", { "data-test": "hosts-table-stub" }, [
        slots.toolbar?.(),
        ...(props.data?.length ? [] : [slots.empty?.()]),
        ...(props.data ?? []).map((row: any) =>
          h(
            "div",
            { class: "row-stub" },
            Object.keys(slots)
              .filter((s) => s.startsWith("cell-"))
              .map((s) => slots[s]?.({ row })),
          ),
        ),
      ]);
  },
});

const passthrough = (name: string) =>
  defineComponent({
    name,
    setup(_p: any, { slots }: any) {
      return () =>
        h("div", {}, [
          slots["header-tabs"]?.(),
          slots.default?.(),
          slots.actions?.(),
          slots.header?.(),
        ]);
    },
  });

// Mirrors DateTime.vue's exposed refresh(): the page re-anchors a relative
// range by calling it, so the stub has to expose a spy rather than a no-op.
const dateTimeRefreshSpy = vi.fn();
const dateTimeStub = defineComponent({
  name: "DateTime",
  emits: ["on:date-change"],
  setup(_p, { expose }) {
    expose({ refresh: dateTimeRefreshSpy });
    return () => h("div", { "data-test": "hosts-datetime-stub" });
  },
});

const drawerStub = {
  name: "HostDetailDrawer",
  props: [
    "hostName",
    "displayName",
    "status",
    "row",
    "range",
    "lastSeenUs",
    "state",
    "endUs",
    "newerPod",
    "missingPod",
    "sharedPod",
    "notice",
    "podStartUs",
    "listedFromUs",
    "settling",
  ],
  emits: ["close"],
  template:
    "<div data-test='host-drawer-stub' :data-host='hostName' :data-display-name='displayName' :data-os='row?.os_type' :data-last-seen-us='lastSeenUs' />",
};

const depsStub = {
  name: "HostsDependenciesView",
  props: ["orgId", "range", "refreshNonce", "knownHosts", "lowTraffic"],
  emits: ["open", "refresh", "loading", "update:lowTraffic"],
  template: "<div data-test='hosts-deps-stub' />",
};

const setupCardStub = {
  name: "DataSourceSetupCard",
  props: ["slug"],
  emits: ["detected"],
  template: "<div data-test='setup-card-stub' :data-slug='slug' />",
};

function seedFleet() {
  const rows = [
    makeRow({ host_name: "web-01", cpu: 95, memoryPct: 75, disk: 45 }),
    makeRow({ host_name: "web-02", cpu: 42, memoryPct: 30, disk: 20 }),
    makeRow({
      host_name: "db-01",
      status: "INACTIVE",
      cpu: null,
      memoryPct: null,
      memoryUsedBytes: null,
      memoryTotalBytes: null,
      disk: null,
      load: null,
    }),
  ];
  hostsListState.rows.value = rows;
  hostsListState.filteredRows.value = rows;
  hostsListState.pagedRows.value = rows;
  hostsListState.fleetSize.value = 3;
  hostsListState.loadedRange.value = { start: END - 3 * HOUR_US, end: END };
  hostsListState.facets.value = {
    ...emptyFacets(),
    total: 3,
    status: [
      { value: "ACTIVE", count: 2 },
      { value: "INACTIVE", count: 1 },
    ],
    os: facet({ linux: 2, windows: 1 }),
  };
}

describe("HostsPage", () => {
  let wrapper: VueWrapper<any>;
  let store: any;
  let router: any;

  const mountPage = async (query: Record<string, any> = {}, stubs: Record<string, any> = {}) => {
    store = createStore({
      state: {
        selectedOrganization: { identifier: "test-org" },
        timezone: "UTC",
        theme: "light",
        zoConfig: {},
        organizationData: {},
        userInfo: { email: "t@e.com" },
      },
    });
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/", component: { template: "<div />" } },
        { path: "/infra/hosts", name: "infraHosts", component: { template: "<div />" } },
      ],
    });
    await router.push({ path: "/infra/hosts", query });
    await router.isReady();
    const w = mount(HostsPage, {
      global: {
        plugins: [store, router, i18n],
        stubs: {
          OTable: OTableStub,
          OPageLayout: passthrough("OPageLayout"),
          OPageHeader: passthrough("OPageHeader"),
          DateTime: dateTimeStub,
          HostDetailDrawer: drawerStub,
          DataSourceSetupCard: setupCardStub,
          HostsDependenciesView: depsStub,
          ...stubs,
        },
      },
    });
    await flushPromises();
    return w;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations, so a per-test re-emit would leak.
    dateTimeRefreshSpy.mockReset();
    workloadStates.value = { hosts: "detected", kubernetes: "undetected" };
    hostsListState.rows.value = [];
    hostsListState.filteredRows.value = [];
    hostsListState.pagedRows.value = [];
    hostsListState.settling.value = false;
    isMobile.value = false;
    fetchStreamMock.mockReset();
    hostsListState.banners.value = {
      liveness: false,
      lastSeen: false,
      capped: false,
      partial: false,
    };
    hostsListState.filtered.value = false;
    hostsListState.multiCluster.value = false;
    hostsListState.activeSort.value = { by: "cpu", desc: true };
    hostsListState.pageSize.value = 50;
    hostsListState.trends.value = new Map();
    hostsListState.trendState.value = "idle";
    hostsListState.loadFailed.value = false;
    hostsListState.pageError.value = null;
    hostsListState.nameFilter.value = "";
    hostsListState.statusFilter.value = "";
    hostsListState.cloudFilter.value = [];
    hostsListState.kubernetesFilter.value = [];
    hostsListState.osFilter.value = [];
    hostsListState.page.value = 1;
    hostsListState.sortBy.value = null;
    hostsListState.sortDesc.value = true;
    seedFleet();
  });

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  describe("empty / first-run state", () => {
    it("mounts the inline agent setup cards instead of the table when undetected", async () => {
      workloadStates.value = { ...workloadStates.value, hosts: "undetected" };
      wrapper = await mountPage();
      expect(wrapper.find('[data-test="setup-card-stub"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="hosts-table-stub"]').exists()).toBe(false);
      // RBAC-honest copy: detection is permission-filtered (§7 risk 15).
      expect(wrapper.text()).toContain("No host telemetry visible to you yet");
      expect(wrapper.text()).toContain("ask your admin");
    });

    it("switches the embedded setup card's slug through the OS toggle (4.8)", async () => {
      workloadStates.value = { ...workloadStates.value, hosts: "undetected" };
      wrapper = await mountPage();
      expect(wrapper.find('[data-test="setup-card-stub"]').attributes("data-slug")).toBe("linux");
      await wrapper.find('[data-test="hosts-os-toggle-windows"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="setup-card-stub"]').attributes("data-slug")).toBe("windows");
      await wrapper.find('[data-test="hosts-os-toggle-macos"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="setup-card-stub"]').attributes("data-slug")).toBe("macos");
    });

    it("re-runs detection when the embedded setup card emits detected (empty→live wiring)", async () => {
      workloadStates.value = { ...workloadStates.value, hosts: "undetected" };
      wrapper = await mountPage();
      detectionRefresh.mockClear();
      // The card's own detection state never reaches this page's instance — the emit must.
      wrapper.findComponent({ name: "DataSourceSetupCard" }).vm.$emit("detected", 4);
      await flushPromises();
      // force:true — the stream cache may hold a stale empty list from this page's own mount.
      expect(detectionRefresh).toHaveBeenCalledWith({ force: true });
    });

    it("flips from the embedded setup card to the live table when detection connects", async () => {
      workloadStates.value = { ...workloadStates.value, hosts: "undetected" };
      wrapper = await mountPage();
      expect(wrapper.find('[data-test="setup-card-stub"]').exists()).toBe(true);
      workloadStates.value = { ...workloadStates.value, hosts: "detected" };
      await flushPromises();
      expect(wrapper.find('[data-test="setup-card-stub"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="hosts-table-stub"]').exists()).toBe(true);
    });
  });

  describe("columns", () => {
    const table = () => wrapper.findComponent({ name: "OTable" });

    it("lists the columns in reading order, without Cores and Last seen", async () => {
      wrapper = await mountPage();
      const columns = table().props("columns") as any[];
      expect(columns.map((c) => c.header)).toEqual([
        "Host",
        "OS",
        "Status",
        "CPU",
        "Memory",
        "Disk",
        "Load trend",
      ]);
    });

    it("keeps resized widths per browser, and offers no Columns menu", async () => {
      wrapper = await mountPage();
      expect(table().props("tableId")).toBeTruthy();
      expect(table().props("persistColumns")).toBe("");
      expect(table().props("enableColumnResize")).toBe("");
      // One hideable column is enough for the table to add its Columns menu.
      for (const col of table().props("columns") as any[]) expect(col.hideable).toBeUndefined();
    });

    it("keys rows by machine, so two rows of one pod name stay apart", async () => {
      wrapper = await mountPage();
      expect(table().props("rowKey")).toBe("rowKey");
    });

    it("moves the status under the host name on a phone", async () => {
      isMobile.value = true;
      wrapper = await mountPage();
      expect((table().props("columns") as any[]).map((c) => c.id)).not.toContain("status");
      const status = wrapper.findAll('[data-test="hosts-status-web-01"]');
      expect(status.length).toBeGreaterThan(0);
      const cell = status[0].element.closest('[data-test="hosts-cell-host-web-01"]');
      expect(cell?.classList).toContain("max-md:py-1");
    });
  });

  describe("fleet header & cells", () => {
    it("shows the size of the whole fleet, not of the filtered view", async () => {
      hostsListState.filteredRows.value = [hostsListState.rows.value[0]];
      wrapper = await mountPage();
      expect(wrapper.find('[data-test="hosts-fleet-count"]').text()).toBe("3 hosts");
    });

    it("pluralizes the fleet size", async () => {
      hostsListState.fleetSize.value = 1;
      wrapper = await mountPage();
      expect(wrapper.find('[data-test="hosts-fleet-count"]').text()).toBe("1 host");
    });

    it("shows no fleet size before the first load, rather than a false zero", async () => {
      hostsListState.loadedRange.value = null;
      hostsListState.fleetSize.value = 0;
      wrapper = await mountPage();
      expect(wrapper.find('[data-test="hosts-fleet-count"]').exists()).toBe(false);
    });

    it("explains the time range and Active behind the info icon", async () => {
      wrapper = await mountPage();
      const tip = wrapper
        .findAllComponents({ name: "OTooltip" })
        .find((c) => c.vm.$el.parentElement?.closest('[data-test="hosts-range-note"]'));
      const text = tip!.props("content");
      expect(text).toMatch(/latest sample at the end of the range/);
      expect(text).toMatch(/last 10 minutes/);
    });

    it("tints the % cells by threshold while always printing the value", async () => {
      wrapper = await mountPage();
      const cpuHot = wrapper.find('[data-test="hosts-cell-cpu-web-01"]');
      expect(cpuHot.attributes("data-tint")).toBe("critical");
      expect(cpuHot.text()).toContain("95");
      const memWarn = wrapper.find('[data-test="hosts-cell-memory-web-01"]');
      expect(memWarn.attributes("data-tint")).toBe("warn");
      expect(memWarn.text()).toContain("75");
      const cool = wrapper.find('[data-test="hosts-cell-cpu-web-02"]');
      expect(cool.attributes("data-tint")).toBe("");
      expect(cool.text()).toContain("42");
    });

    it("prints the absolute used/total memory in the cell, not only on hover", async () => {
      wrapper = await mountPage();
      const abs = wrapper.find('[data-test="hosts-memory-absolute-web-01"]');
      expect(abs.exists()).toBe(true);
      // 8e9 / 16e9 through the shared base-1024 byte scaler.
      expect(abs.text()).toBe("7.5GB / 14.9GB");
    });

    it("scales the absolutes per host instead of forcing GB", async () => {
      hostsListState.pagedRows.value = [
        makeRow({ host_name: "tiny", memoryUsedBytes: 300_000_000, memoryTotalBytes: 900_000_000 }),
        makeRow({ host_name: "huge", memoryUsedBytes: 4e12, memoryTotalBytes: 8e12 }),
      ];
      wrapper = await mountPage();
      expect(wrapper.find('[data-test="hosts-memory-absolute-tiny"]').text()).toBe(
        "286.1MB / 858.3MB",
      );
      expect(wrapper.find('[data-test="hosts-memory-absolute-huge"]').text()).toBe("3.6TB / 7.3TB");
    });

    it.each([
      ["used", { memoryUsedBytes: null }],
      ["total", { memoryTotalBytes: null }],
    ])("renders no absolutes when %s bytes is missing", async (_label, over) => {
      hostsListState.pagedRows.value = [makeRow({ host_name: "partial", ...over })];
      wrapper = await mountPage();
      expect(wrapper.find('[data-test="hosts-memory-absolute-partial"]').exists()).toBe(false);
      // The percentage is still a real reading, so the cell must not fall back to the em-dash.
      expect(wrapper.find('[data-test="hosts-cell-memory-partial"]').text()).toContain("50%");
    });

    it("keeps the bar and percentage alongside the absolutes", async () => {
      wrapper = await mountPage();
      const cell = wrapper.find('[data-test="hosts-cell-memory-web-01"]');
      expect(cell.find('[role="progressbar"]').exists()).toBe(true);
      expect(cell.find("span.tabular-nums").text()).toBe("75%");
      expect(cell.find('[data-test="hosts-memory-absolute-web-01"]').exists()).toBe(true);
    });
  });

  describe("cells with totals", () => {
    const show = async (over: any) => {
      hostsListState.pagedRows.value = [makeRow(over)];
      wrapper = await mountPage();
    };
    const tipIn = (selector: string) =>
      wrapper
        .findAllComponents({ name: "HostUsageCell" })
        .find((c) => c.find(selector).exists())!
        .props("tip");

    it("shows the cores in use of all cores", async () => {
      await show({ cpu: 92.5, cores: 8 });
      expect(wrapper.find('[data-test="hosts-cpu-absolute-web-01"]').text()).toBe("7.4 / 8 cores");
    });

    it("shows only the percentage when the core count is unknown", async () => {
      await show({ cpu: 92.5, cores: null });
      expect(wrapper.find('[data-test="hosts-cpu-absolute-web-01"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="hosts-cell-cpu-web-01"]').text()).toContain("93%");
    });

    it("shows the disk's used and total bytes, and its mount and device on hover", async () => {
      await show({});
      expect(wrapper.find('[data-test="hosts-disk-absolute-web-01"]').text()).toBe(
        "41.9GB / 93.1GB",
      );
      expect(tipIn('[data-test="hosts-cell-disk-web-01"]')).toBe("/data on /dev/sdb1");
    });

    it("opens a cell's tooltip from its bar, and reads it out without a tab stop", async () => {
      await show({});
      const cell = wrapper.find('[data-test="hosts-cell-disk-web-01"]');
      const trigger = cell.find('[role="progressbar"]').element.closest("[data-o-tooltip-trigger]");
      expect(trigger).not.toBeNull();
      expect(trigger!.textContent).toContain("45%");
      expect(cell.find(".sr-only").text()).toBe("/data on /dev/sdb1");
      expect(cell.find("[tabindex]").exists()).toBe(false);
    });

    it("explains the dash of an active host that sent nothing for 5 to 10 minutes", async () => {
      await show({ cpu: null, lastSeenUs: END - 7 * 60_000_000 });
      expect(wrapper.find('[data-test="hosts-cell-cpu-web-01"]').text()).toContain("—");
      expect(tipIn('[data-test="hosts-cell-cpu-web-01"]')).toMatch(/last 5 minutes/);
    });

    it("explains nothing for a host that is simply missing one value", async () => {
      await show({ cpu: null, lastSeenUs: END });
      expect(tipIn('[data-test="hosts-cell-cpu-web-01"]')).toBeUndefined();
    });
  });

  describe("status age", () => {
    const status = async (over: any) => {
      hostsListState.pagedRows.value = [makeRow(over)];
      wrapper = await mountPage();
      return wrapper.find('[data-test="hosts-status-web-01"]');
    };

    it("counts from the end of the time range, not from now", async () => {
      const cell = await status({ status: "INACTIVE", lastSeenUs: END - 2 * HOUR_US });
      expect(cell.text()).toBe("Inactive · 2h ago");
    });

    it("shows no age for an active host, or for one never dated", async () => {
      expect((await status({})).text()).toBe("Active");
      wrapper.unmount();
      expect((await status({ status: "INACTIVE", lastSeenUs: null })).text()).toBe("Inactive");
    });

    it("names the exact time and zone on hover", async () => {
      await status({ status: "INACTIVE", lastSeenUs: END - 2 * HOUR_US });
      const tip = wrapper.findComponent({ name: "HostStatusCell" }).findComponent({
        name: "OTooltip",
      });
      expect(tip.props("content")).toContain("2023-11-14 20:28:20 UTC");
    });
  });

  describe("utilization bars", () => {
    it.each([
      ["cpu", 95],
      ["memory", 75],
      ["disk", 45],
    ])("renders a bar alongside the %s number", async (column, value) => {
      wrapper = await mountPage();
      const cell = wrapper.find(`[data-test="hosts-cell-${column}-web-01"]`);
      const bar = cell.find('[role="progressbar"]');
      expect(bar.exists()).toBe(true);
      expect(bar.attributes("aria-valuenow")).toBe(String(value));
      // The bar is an addition, never a replacement — the digits stay readable and sortable.
      expect(cell.text()).toContain(`${value}%`);
    });

    it("keeps the numeric value in tabular numerals so columns line up", async () => {
      wrapper = await mountPage();
      const value = wrapper.find('[data-test="hosts-cell-cpu-web-01"] span.tabular-nums');
      expect(value.exists()).toBe(true);
      expect(value.text()).toBe("95%");
    });

    it("gives the bar the same threshold semantics as the number", async () => {
      wrapper = await mountPage();
      const hot = wrapper.findComponent({ name: "OProgressBar" });
      expect(hot.props("variant")).toBe("danger");

      const warnCell = wrapper.find('[data-test="hosts-cell-memory-web-01"]');
      expect(warnCell.findComponent({ name: "OProgressBar" }).props("variant")).toBe("warning");
      expect(warnCell.find("span.tabular-nums").classes()).toContain("text-warning");

      const coolCell = wrapper.find('[data-test="hosts-cell-cpu-web-02"]');
      expect(coolCell.findComponent({ name: "OProgressBar" }).props("variant")).toBe("default");
      expect(coolCell.find("span.tabular-nums").classes()).not.toContain("text-warning");
    });

    it("draws no bar for a null reading but still prints the em-dash", async () => {
      wrapper = await mountPage();
      const cell = wrapper.find('[data-test="hosts-cell-cpu-db-01"]');
      expect(cell.find('[role="progressbar"]').exists()).toBe(false);
      expect(cell.text()).toContain("—");
    });

    it("keeps the % columns sortable on their accessorKey through the custom cell", async () => {
      wrapper = await mountPage();
      const columns = wrapper.findComponent({ name: "OTable" }).props("columns") as any[];
      for (const [id, accessorKey] of [
        ["cpu", "cpu"],
        ["memory", "memoryPct"],
        ["disk", "disk"],
      ]) {
        const col = columns.find((c) => c.id === id);
        expect(col.sortable).toBe(true);
        expect(col.accessorKey).toBe(accessorKey);
        expect(col.meta.align).toBe("right");
      }
    });

    it("routes a sort on a bar column back through the field map", async () => {
      wrapper = await mountPage();
      wrapper
        .findComponent({ name: "OTable" })
        .vm.$emit("sort-change", { column: "memory", order: "asc" });
      await flushPromises();
      expect(hostsListState.sortBy.value).toBe("memoryPct");
      expect(hostsListState.sortDesc.value).toBe(false);
    });
  });

  describe("Host column identity", () => {
    // Nothing bound the column definition: flipping the accessor back to host_name
    // left the whole suite green while every row silently showed the pod name.
    it("reads the Host column from display_name, and renders that value", async () => {
      hostsListState.pagedRows.value = [
        makeRow({ host_name: "collector-a", display_name: "node-1" }),
      ];
      wrapper = await mountPage();
      await flushPromises();
      const columns = wrapper.findComponent({ name: "OTable" }).props("columns") as any[];
      const hostColumn = columns.find((c) => c.id === "host");
      expect(hostColumn.accessorKey).toBe("display_name");
      // The accessor and the painted cell must agree, so the sort key cannot drift from the label.
      expect(wrapper.find('[data-test="hosts-row-collector-a"]').text()).toBe("node-1");
    });

    it("sorts the Host column by the field it displays", async () => {
      wrapper = await mountPage();
      await wrapper
        .findComponent({ name: "OTable" })
        .vm.$emit("sort-change", { column: "host", order: "asc" });
      expect(hostsListState.sortBy.value).toBe("display_name");
    });

    it("shows the pod under the node name, led by the cluster when there are several", async () => {
      hostsListState.pagedRows.value = [
        makeRow({
          host_name: "pod-a",
          display_name: "node-1",
          kubernetes: true,
          cluster: "east",
        }),
      ];
      wrapper = await mountPage();
      const second = () => wrapper.find('[data-test="hosts-pod-pod-a"]').text();
      expect(second()).toBe("pod-a");
      hostsListState.multiCluster.value = true;
      await flushPromises();
      expect(second()).toBe("east · pod-a");
    });

    it("keeps the load bars of a live host when the Load 15m query failed", async () => {
      hostsListState.pagedRows.value = [makeRow({ load: null, loadPerCore: null })];
      hostsListState.trends.value = new Map([
        ["web-01", { perCore: false, points: [1.4], latest: 1.4, peak: 1.4, peakUs: 1 }],
      ]);
      hostsListState.trendState.value = "ready";
      hostsListState.loadedRange.value = { start: 0, end: 1_700_000_900_000_000 };
      wrapper = await mountPage();
      const load = () => wrapper.find('[data-test="hosts-load-value-web-01"]').text();
      expect(load()).toBe("—");
      hostsListState.loadFailed.value = true;
      await flushPromises();
      expect(load()).toBe("1.40");
      expect(wrapper.find('[data-test="hosts-load-trend-web-01-sparkline"]').exists()).toBe(true);
    });

    it("drops the badges below the name rather than cut the name", async () => {
      hostsListState.pagedRows.value = [makeRow({ cloud: "aws" })];
      wrapper = await mountPage();
      const badge = wrapper.find('[data-test="hosts-cloud-web-01"]').element;
      expect(badge.parentElement!.className).toContain("flex-wrap");
      const name = wrapper.find('[data-test="hosts-row-web-01"]');
      expect(badge.parentElement!.firstElementChild!.contains(name.element)).toBe(true);
      expect(name.classes()).toContain("whitespace-normal!");
    });

    describe("where the host runs", () => {
      const byTest = (id: string) => wrapper.find(`[data-test="${id}"]`);
      const render = async (over: Record<string, unknown>) => {
        hostsListState.pagedRows.value = [makeRow({ host_name: "h", ...over })];
        wrapper = await mountPage();
      };

      it("shows the cloud first, then Kubernetes, each with its logo", async () => {
        await render({ cloud: "aws", kubernetes: true });
        const [cloud, kubernetes] = [byTest("hosts-cloud-h"), byTest("hosts-kubernetes-h")];
        expect(cloud.text()).toBe("AWS");
        expect(kubernetes.text()).toBe("Kubernetes node");
        expect(
          cloud.element.compareDocumentPosition(kubernetes.element) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
        for (const badge of [cloud, kubernetes]) {
          expect(badge.find("svg").exists()).toBe(true);
          // The dark-theme plate, without which the AWS word cannot be read there.
          expect(badge.find(".bg-glyph-plate").attributes("aria-hidden")).toBe("true");
        }
      });

      it("shows a cloud it does not know as sent, without a logo", async () => {
        await render({ cloud: "acme" });
        expect(byTest("hosts-cloud-h").text()).toBe("acme");
        expect(byTest("hosts-cloud-h").find("svg").exists()).toBe(false);
        expect(byTest("hosts-kubernetes-h").exists()).toBe(false);
      });

      it("shows no badge without a cloud or Kubernetes, and says so on the second line", async () => {
        await render({});
        expect(byTest("hosts-cloud-h").exists()).toBe(false);
        expect(byTest("hosts-kubernetes-h").exists()).toBe(false);
        expect(byTest("hosts-pod-h").text()).toBe("Cloud not reported");
      });

      it.each([
        [{ machineSize: "t3.medium", region: "us-east-2" }, "t3.medium · us-east-2"],
        [{ region: "us-east-2" }, "us-east-2"],
      ])("shows size and region under a cloud machine: %j", async (over, line) => {
        await render({ cloud: "aws", ...over });
        expect(byTest("hosts-pod-h").text()).toBe(line);
      });

      it("adds no second line to a cloud machine that sent neither", async () => {
        await render({ cloud: "aws" });
        expect(byTest("hosts-pod-h").exists()).toBe(false);
      });

      it("keeps the pod under a Kubernetes node, whatever its cloud", async () => {
        const node = { kubernetes: true, display_name: "node-1", region: "us-east-2" };
        await render({ ...node, cloud: "aws" });
        expect(byTest("hosts-pod-h").text()).toBe("h");
        wrapper.unmount();
        await render(node);
        expect(byTest("hosts-pod-h").text()).toBe("h");
      });

      it.each([
        ["linux", "Linux"],
        ["windows", "Windows"],
        ["darwin", "macOS"],
        ["aix", "aix"],
        [null, "—"],
      ])("shows the OS %s as %s", async (os_type, shown) => {
        await render({ os_type });
        expect(byTest("hosts-os-h").text()).toBe(shown);
      });
    });
  });

  describe("drawer deep-link", () => {
    it("tracks a row click opening the drawer, without the host", async () => {
      wrapper = await mountPage();
      vi.mocked(analytics.track).mockClear();
      await wrapper.find('[data-test="hosts-row-web-01"]').trigger("click");
      expect(analytics.track).toHaveBeenCalledWith("infra_host_detail_opened", { view: "table" });
    });

    it("opens the host from a click anywhere on its row, with its machine id", async () => {
      const row = makeRow({ host_name: "pod-a", rowKey: "uid-1", k8s_node_uid: "uid-1" });
      hostsListState.rows.value = [row];
      wrapper = await mountPage();
      wrapper.findComponent({ name: "OTable" }).vm.$emit("row-click", row, new MouseEvent("click"));
      await flushPromises();
      expect(router.currentRoute.value.query).toMatchObject({ host: "pod-a", host_id: "uid-1" });
      wrapper.findComponent({ name: "HostDetailDrawer" }).vm.$emit("close");
      await flushPromises();
      expect(router.currentRoute.value.query).toEqual({});
    });

    it("opens the host once from its name and once from its row, in the real table", async () => {
      wrapper = await mountPage({}, { OTable: false });
      const opened = () =>
        vi
          .mocked(analytics.track)
          .mock.calls.filter(([event]) => event === "infra_host_detail_opened");
      await wrapper.find('[data-test="hosts-row-web-01"]').trigger("click");
      await flushPromises();
      expect(opened()).toHaveLength(1);
      expect(router.currentRoute.value.query.host).toBe("web-01");
      await wrapper.find('[data-test="hosts-cell-cpu-web-02"]').trigger("click");
      await flushPromises();
      expect(opened()).toHaveLength(2);
      expect(router.currentRoute.value.query.host).toBe("web-02");
    });

    it("opens a host without a machine id over one that had it", async () => {
      wrapper = await mountPage({ host: "pod-a", host_id: "uid-1" });
      await wrapper.find('[data-test="hosts-row-web-01"]').trigger("click");
      await flushPromises();
      expect(router.currentRoute.value.query).toEqual({ host: "web-01" });
    });

    it("opens the drawer from ?host= and clears the param on close", async () => {
      wrapper = await mountPage({ host: "web-01" });
      const drawer = wrapper.find('[data-test="host-drawer-stub"]');
      expect(drawer.exists()).toBe(true);
      expect(drawer.attributes("data-host")).toBe("web-01");
      // The row's os_type rides along so the drawer header can chip it (design 4.8).
      expect(drawer.attributes("data-os")).toBe("linux");
      wrapper.findComponent({ name: "HostDetailDrawer" }).vm.$emit("close");
      await flushPromises();
      expect(router.currentRoute.value.query.host).toBeUndefined();
      expect(wrapper.find('[data-test="host-drawer-stub"]').exists()).toBe(false);
    });

    it("passes the row's RAW µs last-seen through to the drawer, unchanged", async () => {
      // Stream-level doc_time_max is fleet-wide and would leave a dead host's
      // panels un-badged behind a row that says offline (curated-pages §5.3/§7.3).
      wrapper = await mountPage({ host: "web-01" });
      const drawer = wrapper.find('[data-test="host-drawer-stub"]');
      expect(drawer.attributes("data-last-seen-us")).toBe("1700000890000000");
    });
  });

  describe("drawer heading fallback", () => {
    it("passes the series key as the heading while the list has not loaded", async () => {
      hostsListState.rows.value = [];
      hostsListState.loadedRange.value = null;
      wrapper = await mountPage({ host: "ghost-01" });
      const drawer = wrapper.findComponent({ name: "HostDetailDrawer" });
      expect(drawer.props()).toMatchObject({ displayName: "ghost-01", state: "ready" });
    });

    const pod = (host_name: string, over: any = {}) => ({
      host_name,
      status: "ACTIVE",
      lastSeenUs: END,
      startUs: null,
      ownsSamples: true,
      ...over,
    });

    it("charts the older pod of an old link with that pod's own status", async () => {
      const old = pod("pod-old", { status: "INACTIVE", lastSeenUs: END - HOUR_US });
      hostsListState.rows.value = [
        makeRow({ host_name: "pod-new", hostNames: [pod("pod-new", { startUs: 5 }), old] }),
      ];
      wrapper = await mountPage({ host: "pod-old" });
      expect(wrapper.findComponent({ name: "HostDetailDrawer" }).props()).toMatchObject({
        hostName: "pod-old",
        status: "INACTIVE",
        lastSeenUs: END - HOUR_US,
        newerPod: "pod-new",
        podStartUs: null,
      });
    });

    it("charts the current pod when the link's pod is outside the range", async () => {
      hostsListState.rows.value = [
        makeRow({ host_name: "pod-new", rowKey: "uid-1", hostNames: [pod("pod-new")] }),
      ];
      wrapper = await mountPage({ host: "pod-gone", host_id: "uid-1" });
      expect(wrapper.findComponent({ name: "HostDetailDrawer" }).props()).toMatchObject({
        hostName: "pod-new",
        missingPod: "pod-gone",
      });
    });

    it("tells the drawer where the loaded list starts, not where the picker does", async () => {
      const start = END - 3 * HOUR_US;
      wrapper = await mountPage({ view: "dependencies", host: "web-01" });
      wrapper.findComponent({ name: "DateTime" }).vm.$emit("on:date-change", {
        startTime: END - 168 * HOUR_US,
        endTime: END,
        userChangedValue: true,
      });
      await flushPromises();
      expect(wrapper.findComponent({ name: "HostDetailDrawer" }).props()).toMatchObject({
        range: { from: END - 168 * HOUR_US, to: END },
        listedFromUs: start,
      });
    });

    it("says the host was not found, after one lookup", async () => {
      fetchStreamMock.mockImplementation((payload: any, handlers: any) =>
        handlers.complete(payload, { type: "end", partial: false }),
      );
      wrapper = await mountPage({ host: "ghost-01" });
      const drawer = wrapper.findComponent({ name: "HostDetailDrawer" });
      expect(drawer.props("state")).toBe("missing");
      expect(fetchStreamMock).toHaveBeenCalledTimes(1);
    });

    it("charts a host the lookup found outside the list, as Unknown and with a note", async () => {
      fetchStreamMock.mockImplementation((payload: any, handlers: any) => {
        handlers.data(payload, {
          type: "search_response_hits",
          content: { results: { hits: [{ host_name: "ghost-01", last_seen: 1 }] } },
        });
        handlers.complete(payload, { type: "end", partial: false });
      });
      wrapper = await mountPage({ host: "ghost-01" });
      expect(wrapper.findComponent({ name: "HostDetailDrawer" }).props()).toMatchObject({
        hostName: "ghost-01",
        status: "UNKNOWN",
        state: "ready",
        notice: "unlisted",
      });
    });

    it.each(["lastSeen", "capped", "partial"])(
      "does not say not found from a list whose %s banner is up",
      async (banner) => {
        fetchStreamMock.mockImplementation((payload: any, handlers: any) =>
          handlers.complete(payload, { type: "end", partial: false }),
        );
        hostsListState.banners.value = { ...hostsListState.banners.value, [banner]: true };
        wrapper = await mountPage({ host: "ghost-01" });
        expect(wrapper.findComponent({ name: "HostDetailDrawer" }).props()).toMatchObject({
          state: "ready",
          notice: "unchecked",
        });
      },
    );

    describe.each(["lastSeen", "capped", "partial"])("while the %s banner is up", (banner) => {
      it.each([
        ["host_id", { host: "pod-gone", host_id: "uid-1" }],
        ["the lookup", { host: "pod-gone" }],
      ])("charts the linked pod of a machine found by %s", async (_label, query) => {
        fetchStreamMock.mockImplementation((payload: any, handlers: any) => {
          handlers.data(payload, {
            type: "search_response_hits",
            content: { results: { hits: [{ k8s_node_uid: "uid-1", last_seen: 1 }] } },
          });
          handlers.complete(payload, { type: "end", partial: false });
        });
        hostsListState.rows.value = [
          makeRow({
            host_name: "pod-new",
            display_name: "node-a",
            kubernetes: true,
            rowKey: "uid-1",
            hostNames: [pod("pod-new")],
          }),
        ];
        hostsListState.banners.value = { ...hostsListState.banners.value, [banner]: true };
        wrapper = await mountPage(query);
        expect(wrapper.findComponent({ name: "HostDetailDrawer" }).props()).toMatchObject({
          hostName: "pod-gone",
          displayName: "node-a",
          row: { kubernetes: true },
          status: "UNKNOWN",
          notice: "pod-unchecked",
          missingPod: null,
        });
      });
    });

    it("still prefers the node name when the row IS loaded", async () => {
      hostsListState.rows.value = [makeRow({ host_name: "web-01", display_name: "ip-10-1-4-86" })];
      wrapper = await mountPage({ host: "web-01" });
      await flushPromises();
      expect(wrapper.find('[data-test="host-drawer-stub"]').attributes("data-display-name")).toBe(
        "ip-10-1-4-86",
      );
    });
  });

  describe("URL-carried state", () => {
    it("restores filter/facet/page/sort state from query params on mount", async () => {
      wrapper = await mountPage({
        name: "web",
        status: "ACTIVE",
        cloud: ["aws", "not-reported"],
        kubernetes: "no",
        os: ["linux", "windows"],
        page: "2",
        pageSize: "100",
        sort: "memoryPct",
        desc: "false",
      });
      expect(hostsListState.nameFilter.value).toBe("web");
      expect(hostsListState.statusFilter.value).toBe("ACTIVE");
      expect(hostsListState.cloudFilter.value).toEqual(["aws", "not-reported"]);
      expect(hostsListState.kubernetesFilter.value).toEqual(["no"]);
      expect(hostsListState.osFilter.value).toEqual(["linux", "windows"]);
      expect(hostsListState.page.value).toBe(2);
      expect(hostsListState.pageSize.value).toBe(100);
      expect(hostsListState.sortBy.value).toBe("memoryPct");
      expect(hostsListState.sortDesc.value).toBe(false);
    });

    it.each([
      ["kubernetes", ["yes"]],
      ["other", ["no"]],
      [
        ["kubernetes", "other"],
        ["yes", "no"],
      ],
    ])("opens an old link's kind %s and writes it as kubernetes", async (kind, picked) => {
      wrapper = await mountPage({ kind, os: "linux" });
      expect(hostsListState.kubernetesFilter.value).toEqual(picked);
      const { kubernetes, ...rest } = router.currentRoute.value.query;
      expect([kubernetes].flat()).toEqual(picked);
      expect([rest.os].flat()).toEqual(["linux"]);
      expect(rest).not.toHaveProperty("kind");
    });

    it("ignores a value the Kubernetes filter does not have, in old and new links", async () => {
      wrapper = await mountPage({ kind: "nonsense", kubernetes: "maybe" });
      expect(hostsListState.kubernetesFilter.value).toEqual([]);
    });

    it("rewrites an old link opened while the page is up", async () => {
      wrapper = await mountPage();
      await router.push({ query: { kind: "other" } });
      await flushPromises();
      expect(hostsListState.kubernetesFilter.value).toEqual(["no"]);
      expect(router.currentRoute.value.query).toEqual({ kubernetes: ["no"] });
    });

    it("keeps a pre-rename ?sort=host_name bookmark sorting the Host column", async () => {
      wrapper = await mountPage({ sort: "host_name", desc: "false" });
      expect(hostsListState.sortBy.value).toBe("display_name");
    });

    it("points the header arrow at the sort in effect, the user's or the list's own", async () => {
      hostsListState.activeSort.value = { by: "status", desc: false };
      wrapper = await mountPage();
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props("sortBy")).toBe("status");
      expect(table.props("sortOrder")).toBe("asc");
    });

    it.each(["lastSeen", "cores", "nonsense"])(
      "drops ?sort=%s back to the default, state included",
      async (sort) => {
        wrapper = await mountPage({ sort, desc: "false" });
        expect(hostsListState.sortBy.value).toBeNull();
        expect(hostsListState.sortDesc.value).toBe(true);
      },
    );

    it("turns the default CPU order around on the first click of its header", async () => {
      wrapper = await mountPage({}, { OTable: false });
      const header = wrapper.findAll("th").find((th) => th.text().includes("CPU"))!;
      const target = header.find('[data-test*="sort"]');
      await (target.exists() ? target : header).trigger("click");
      await flushPromises();
      expect(hostsListState.sortBy.value).toBe("cpu");
      expect(hostsListState.sortDesc.value).toBe(false);
      expect(router.currentRoute.value.query).toMatchObject({ sort: "cpu", desc: "false" });
    });

    it.each([
      [["ACTIVE", "INACTIVE"], ""],
      [["ACTIVE", "ACTIVE"], "ACTIVE"],
      ["nonsense", ""],
    ])("opens an old link's status %s as %j", async (status, expected) => {
      wrapper = await mountPage({ status });
      expect(hostsListState.statusFilter.value).toBe(expected);
    });

    it.each(["37", "abc", "-1"])("opens an invalid page size %s as 50", async (pageSize) => {
      wrapper = await mountPage({ pageSize });
      expect(hostsListState.pageSize.value).toBe(50);
    });

    it("hands a new page size to the list and keeps it in the URL", async () => {
      wrapper = await mountPage({ page: "3" });
      const table = wrapper.findComponent({ name: "OTable" });
      expect(table.props()).toMatchObject({ pageSize: 50, currentPage: 3 });
      table.vm.$emit("update:page-size", 100);
      expect(hostsListState.setPageSize).toHaveBeenCalledWith(100);
      hostsListState.pageSize.value = 100;
      hostsListState.page.value = 1;
      await flushPromises();
      expect(router.currentRoute.value.query).toEqual({ pageSize: "100" });
    });

    it("follows Back and Forward for every filter", async () => {
      wrapper = await mountPage();
      await router.push({
        query: { cloud: "aws", kubernetes: "no", os: ["linux", "windows"], pageSize: "20" },
      });
      await flushPromises();
      expect(hostsListState.cloudFilter.value).toEqual(["aws"]);
      expect(hostsListState.kubernetesFilter.value).toEqual(["no"]);
      expect(hostsListState.osFilter.value).toEqual(["linux", "windows"]);
      expect(hostsListState.pageSize.value).toBe(20);
      router.back();
      await flushPromises();
      await new Promise((r) => setTimeout(r, 0));
      await flushPromises();
      expect(hostsListState.cloudFilter.value).toEqual([]);
      expect(hostsListState.kubernetesFilter.value).toEqual([]);
      expect(hostsListState.osFilter.value).toEqual([]);
      expect(hostsListState.pageSize.value).toBe(50);
    });

    it("resets to page 1 (and clears ?page) when a filter changes", async () => {
      wrapper = await mountPage();
      hostsListState.page.value = 3;
      await flushPromises();
      expect(router.currentRoute.value.query.page).toBe("3");
      // A narrowed result set on a stale ?page would render a false-empty table.
      hostsListState.cloudFilter.value = ["aws"];
      await flushPromises();
      await flushPromises();
      expect(hostsListState.page.value).toBe(1);
      expect(router.currentRoute.value.query.page).toBeUndefined();
    });

    it("keeps a URL-restored page across the same-tick filter restore (remount)", async () => {
      wrapper = await mountPage({ name: "web", page: "3" });
      expect(hostsListState.page.value).toBe(3);
    });

    it("writes filter and sort changes back into the URL", async () => {
      wrapper = await mountPage();
      hostsListState.nameFilter.value = "db";
      hostsListState.sortBy.value = "disk";
      hostsListState.statusFilter.value = "INACTIVE";
      hostsListState.cloudFilter.value = ["aws"];
      hostsListState.kubernetesFilter.value = ["no"];
      hostsListState.osFilter.value = ["windows"];
      await flushPromises();
      expect(router.currentRoute.value.query).toMatchObject({
        status: "INACTIVE",
        cloud: ["aws"],
        kubernetes: ["no"],
      });
      expect(router.currentRoute.value.query.name).toBe("db");
      expect(router.currentRoute.value.query.sort).toBe("disk");
      expect([router.currentRoute.value.query.os].flat()).toContain("windows");
    });
  });

  describe("toolbar and empty match", () => {
    it("puts the filters in the table's toolbar, not in a side panel", async () => {
      wrapper = await mountPage();
      const toolbar = wrapper.findComponent({ name: "HostsToolbar" });
      expect(toolbar.element.closest('[data-test="hosts-table-stub"]')).not.toBeNull();
      expect(wrapper.find(".w-rail").exists()).toBe(false);
      toolbar.vm.$emit("update:os", ["linux"]);
      expect(hostsListState.osFilter.value).toEqual(["linux"]);
      toolbar.vm.$emit("clear");
      expect(hostsListState.clearFilters).toHaveBeenCalledTimes(1);
    });

    it("hides the Status chips while the live check is down", async () => {
      hostsListState.banners.value = {
        liveness: true,
        lastSeen: false,
        capped: false,
        partial: false,
      };
      wrapper = await mountPage();
      expect(wrapper.findComponent({ name: "HostsToolbar" }).props("hideStatus")).toBe(true);
    });

    it("offers Clear filters when nothing matches", async () => {
      hostsListState.pagedRows.value = [];
      hostsListState.filteredRows.value = [];
      hostsListState.filtered.value = true;
      wrapper = await mountPage();
      const empty = wrapper.findComponent({ name: "OEmptyState" });
      expect(empty.text()).toContain("No hosts match");
      await empty.find("button").trigger("click");
      expect(hostsListState.clearFilters).toHaveBeenCalledTimes(1);
    });

    describe("while names and clouds are still on their way", () => {
      const tableLoading = () => wrapper.findComponent({ name: "OTable" }).props("loading");
      beforeEach(() => {
        hostsListState.settling.value = true;
        hostsListState.filtered.value = true;
      });

      it("shows the table loading, not the empty state, when no row matches yet", async () => {
        wrapper = await mountPage({}, { OTable: false });
        const empty = () => wrapper.find('[data-test="hosts-empty-match"]').exists();
        const hosts = () => wrapper.findAll('[data-test^="hosts-row-"]').length;
        expect([tableLoading(), hosts(), empty()]).toEqual([false, 3, false]);
        hostsListState.pagedRows.value = [];
        hostsListState.filteredRows.value = [];
        await flushPromises();
        // The rows it showed before do not match, so they must not stay on screen.
        expect([tableLoading(), hosts(), empty()]).toEqual([true, 0, false]);
        hostsListState.settling.value = false;
        await flushPromises();
        expect([tableLoading(), empty()]).toEqual([false, true]);
      });

      it("tells the host panel until they land", async () => {
        wrapper = await mountPage({ host: "web-01" });
        const drawer = wrapper.findComponent({ name: "HostDetailDrawer" });
        expect(drawer.props("settling")).toBe(true);
        hostsListState.settling.value = false;
        await flushPromises();
        expect(drawer.props("settling")).toBe(false);
      });

      it("never holds an empty fleet in loading", async () => {
        hostsListState.pagedRows.value = [];
        hostsListState.fleetSize.value = 0;
        wrapper = await mountPage();
        expect(tableLoading()).toBe(false);
      });
    });

    it("blames the range, not the filters, when the fleet itself is empty", async () => {
      hostsListState.rows.value = [];
      hostsListState.pagedRows.value = [];
      hostsListState.fleetSize.value = 0;
      hostsListState.filtered.value = true;
      wrapper = await mountPage();
      expect(wrapper.find('[data-test="hosts-empty-match"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="hosts-empty-range"]').exists()).toBe(true);
    });

    it("offers no Clear filters when the range simply holds no host", async () => {
      hostsListState.pagedRows.value = [];
      wrapper = await mountPage();
      const empty = wrapper.findComponent({ name: "OEmptyState" });
      expect(empty.text()).toContain("No hosts in this time range");
      expect(empty.find("button").exists()).toBe(false);
    });
  });

  describe("refresh triggers", () => {
    it("refetches when the time picker changes", async () => {
      wrapper = await mountPage();
      hostsListState.refresh.mockClear();
      wrapper
        .findComponent({ name: "DateTime" })
        .vm.$emit("on:date-change", { startTime: 111, endTime: 222 });
      await flushPromises();
      expect(hostsListState.refresh).toHaveBeenCalled();
    });

    it("does NOT fetch on the picker's mount replay (userChangedValue === false)", async () => {
      wrapper = await mountPage();
      hostsListState.refresh.mockClear();
      vi.mocked(analytics.track).mockClear();
      // DateTime.vue contract: the mount emit is stamped programmatic — "do not fetch".
      wrapper
        .findComponent({ name: "DateTime" })
        .vm.$emit("on:date-change", { startTime: 111, endTime: 222, userChangedValue: false });
      await flushPromises();
      expect(hostsListState.refresh).not.toHaveBeenCalled();
      expect(analytics.track).not.toHaveBeenCalledWith(
        "infra_time_range_changed",
        expect.anything(),
      );
    });

    it("tracks a genuine time pick", async () => {
      wrapper = await mountPage();
      vi.mocked(analytics.track).mockClear();
      wrapper
        .findComponent({ name: "DateTime" })
        .vm.$emit("on:date-change", { startTime: 1, endTime: 2, valueType: "absolute" });
      await flushPromises();
      expect(analytics.track).toHaveBeenCalledWith("infra_time_range_changed", {
        page: "hosts",
        type: "absolute",
      });
    });

    it("does NOT fan out on a date change while the org is undetected", async () => {
      workloadStates.value = { ...workloadStates.value, hosts: "undetected" };
      wrapper = await mountPage();
      hostsListState.refresh.mockClear();
      wrapper
        .findComponent({ name: "DateTime" })
        .vm.$emit("on:date-change", { startTime: 111, endTime: 222, userChangedValue: true });
      await flushPromises();
      expect(hostsListState.refresh).not.toHaveBeenCalled();
    });

    it("re-runs the fan-out from the manual Refresh trigger", async () => {
      wrapper = await mountPage();
      hostsListState.refresh.mockClear();
      await wrapper.find('[data-test="hosts-refresh"]').trigger("click");
      await flushPromises();
      expect(hostsListState.refresh).toHaveBeenCalledTimes(1);
    });

    it("re-anchors a relative range through the picker instead of replaying the mount window", async () => {
      // The picker defaults to a RELATIVE 3h. Refreshing an hour later must ask
      // the picker for "3h from now" — a captured absolute window would leave a
      // host that died since reading ACTIVE, with last-seen frozen.
      wrapper = await mountPage();
      hostsListState.refresh.mockClear();
      await wrapper.find('[data-test="hosts-refresh"]').trigger("click");
      await flushPromises();
      expect(dateTimeRefreshSpy).toHaveBeenCalledTimes(1);
    });

    it("still does not fan out on Refresh while the org is undetected", async () => {
      // The re-anchor fallback must not become a second way past the detection gate.
      dateTimeRefreshSpy.mockImplementation(() => {
        wrapper
          .findComponent({ name: "DateTime" })
          .vm.$emit("on:date-change", { startTime: 900, endTime: 1000, userChangedValue: false });
      });
      workloadStates.value = { ...workloadStates.value, hosts: "undetected" };
      wrapper = await mountPage();
      hostsListState.refresh.mockClear();
      await wrapper.find('[data-test="hosts-refresh"]').trigger("click");
      await flushPromises();
      expect(hostsListState.refresh).not.toHaveBeenCalled();
    });

    it("fetches the window the re-anchored picker reports, not the one captured at mount", async () => {
      // Refresh must fan out with the window the picker recomputes at click
      // time. A page that re-queries its captured absolute window never sees a
      // host that died since mount, and freezes last-seen.
      const advanced = { startTime: 900, endTime: 1000 };
      dateTimeRefreshSpy.mockImplementation(() => {
        wrapper
          .findComponent({ name: "DateTime" })
          .vm.$emit("on:date-change", { ...advanced, userChangedValue: false });
      });
      wrapper = await mountPage();
      hostsListState.refresh.mockClear();
      await wrapper.find('[data-test="hosts-refresh"]').trigger("click");
      await flushPromises();
      expect(hostsListState.refresh).toHaveBeenLastCalledWith(
        expect.objectContaining({ start: 900, end: 1000 }),
      );
    });
  });

  describe("org switching", () => {
    it("clears ?host= and filter/facet/page params, resets state and refetches", async () => {
      wrapper = await mountPage({
        host: "web-01",
        host_id: "uid-1",
        name: "web",
        status: "ACTIVE",
        cloud: "aws",
        kubernetes: "yes",
        kind: "other",
        os: "linux",
        page: "2",
        pageSize: "100",
        sort: "disk",
        desc: "true",
      });
      hostsListState.refresh.mockClear();
      store.state.selectedOrganization = { identifier: "other-org" };
      await flushPromises();
      expect(router.currentRoute.value.query).toEqual({});
      expect(hostsListState.nameFilter.value).toBe("");
      expect(hostsListState.cloudFilter.value).toEqual([]);
      expect(hostsListState.kubernetesFilter.value).toEqual([]);
      expect(hostsListState.sortBy.value).toBeNull();
      expect(hostsListState.pageSize.value).toBe(50);
      // The old org's hosts and requests go before the new ones are asked for.
      expect(hostsListState.reset).toHaveBeenCalledTimes(1);
      expect(hostsListState.refresh).toHaveBeenCalled();
    });

    it("loads the list once when the new org has hosts and the old one had none", async () => {
      workloadStates.value = { hosts: "undetected" };
      wrapper = await mountPage();
      hostsListState.refresh.mockClear();
      detectionRefresh.mockImplementationOnce(async () => {
        workloadStates.value = { hosts: "detected" };
        await nextTick();
      });
      store.state.selectedOrganization = { identifier: "other-org" };
      await flushPromises();
      expect(hostsListState.refresh).toHaveBeenCalledTimes(1);
    });

    it("takes the old org's hosts off the real table while the new org loads", async () => {
      wrapper = await mountPage({}, { OTable: false });
      const hosts = () => wrapper.findAll('[data-test^="hosts-row-"]');
      expect(hosts()).toHaveLength(3);
      hostsListState.reset.mockImplementationOnce(() => {
        hostsListState.rows.value = [];
        hostsListState.filteredRows.value = [];
        hostsListState.pagedRows.value = [];
        hostsListState.loadedRange.value = null;
      });
      hostsListState.refresh.mockClear();
      hostsListState.refresh.mockReturnValueOnce(new Promise(() => {}));
      store.state.selectedOrganization = { identifier: "other-org" };
      await flushPromises();
      expect(hostsListState.refresh).toHaveBeenCalledTimes(1);
      expect(hosts()).toHaveLength(0);
    });
  });

  describe("failure surfaces", () => {
    it("shows ONE page-level error with a Retry that re-runs the fan-out when everything failed", async () => {
      hostsListState.pageError.value = "all seven calls failed";
      wrapper = await mountPage();
      const errorSurface = wrapper.find('[data-test="hosts-page-error"]');
      expect(errorSurface.exists()).toBe(true);
      hostsListState.refresh.mockClear();
      await errorSurface.find('[data-test="hosts-retry"]').trigger("click");
      expect(hostsListState.refresh).toHaveBeenCalled();
    });

    it("renders the de-jargonized liveness banner with its own Retry", async () => {
      hostsListState.banners.value = {
        liveness: true,
        lastSeen: false,
        capped: false,
        partial: false,
      };
      wrapper = await mountPage();
      const banner = wrapper.find('[data-test="hosts-liveness-banner"]');
      expect(banner.exists()).toBe(true);
      expect(banner.text()).toContain("Couldn't determine which hosts are currently reporting");
      hostsListState.refresh.mockClear();
      await banner.find('[data-test="hosts-retry"]').trigger("click");
      expect(hostsListState.refresh).toHaveBeenCalled();
    });

    it("renders the last-seen banner when the SQL side failed", async () => {
      hostsListState.banners.value = {
        liveness: false,
        lastSeen: true,
        capped: false,
        partial: false,
      };
      wrapper = await mountPage();
      const banner = wrapper.find('[data-test="hosts-lastseen-banner"]');
      expect(banner.exists()).toBe(true);
      expect(banner.text()).toContain("Inactive hosts and last-seen are unavailable");
    });

    it("says when the list may be cut", async () => {
      hostsListState.banners.value = {
        liveness: false,
        lastSeen: false,
        capped: true,
        partial: false,
      };
      wrapper = await mountPage();
      expect(wrapper.find('[data-test="hosts-capped-banner"]').text()).toContain("10,000");
      expect(wrapper.find('[data-test="hosts-capped-banner"]').text()).not.toMatch(/more than|pod/);
    });

    it("says when the server read only part of the range", async () => {
      hostsListState.banners.value = { ...hostsListState.banners.value, partial: true };
      wrapper = await mountPage();
      expect(wrapper.find('[data-test="hosts-partial-banner"]').text()).toContain(
        "inactive hosts may be missing",
      );
    });

    it("keeps the banners off the page's edges", async () => {
      hostsListState.banners.value = {
        liveness: true,
        lastSeen: true,
        capped: true,
        partial: false,
      };
      wrapper = await mountPage();
      const banners = wrapper.findAllComponents({ name: "OBanner" });
      expect(banners).toHaveLength(3);
      for (const banner of banners)
        expect(banner.element.parentElement!.className).toContain("px-page-edge");
    });

    it("keeps loading while a refresh that replaced another still runs", async () => {
      wrapper = await mountPage();
      const settle: Array<() => void> = [];
      hostsListState.refresh.mockImplementation(() => new Promise((r) => settle.push(() => r(0))));
      const loading = () => wrapper.findComponent({ name: "OTable" }).props("loading");
      const pick = () =>
        wrapper
          .findComponent({ name: "DateTime" })
          .vm.$emit("on:date-change", { startTime: 1, endTime: 2 });
      pick();
      pick();
      settle[0]();
      await flushPromises();
      expect(loading()).toBe(true);
      settle[1]();
      await flushPromises();
      expect(loading()).toBe(false);
      hostsListState.refresh.mockResolvedValue(undefined);
    });
  });

  describe("Dependencies view", () => {
    const deps = () => wrapper.findComponent({ name: "HostsDependenciesView" });

    it("puts the table's filter back with the URL on Back across the tabs", async () => {
      wrapper = await mountPage({ name: "a" });
      expect(hostsListState.nameFilter.value).toBe("a");
      const tabs = wrapper.findComponent({ name: "OTabs" });
      tabs.vm.$emit("change", "dependencies");
      await flushPromises();
      tabs.vm.$emit("change", "table");
      await flushPromises();
      hostsListState.nameFilter.value = "b";
      await flushPromises();
      expect(router.currentRoute.value.query.name).toBe("b");
      for (let i = 0; i < 2; i++) {
        router.back();
        await flushPromises();
        await new Promise((r) => setTimeout(r, 0));
        await flushPromises();
      }
      expect(router.currentRoute.value.query).toMatchObject({ name: "a" });
      expect(router.currentRoute.value.query.view).toBeUndefined();
      expect(hostsListState.nameFilter.value).toBe("a");
    });

    it("keeps the map's low-traffic switch in the URL", async () => {
      wrapper = await mountPage({ view: "dependencies" });
      expect(deps().props("lowTraffic")).toBe(false);
      deps().vm.$emit("update:lowTraffic", true);
      await flushPromises();
      expect(router.currentRoute.value.query).toMatchObject({
        view: "dependencies",
        lowTraffic: "true",
      });
      expect(deps().props("lowTraffic")).toBe(true);
      deps().vm.$emit("update:lowTraffic", false);
      await flushPromises();
      expect(router.currentRoute.value.query.lowTraffic).toBeUndefined();
    });

    it("drops the low-traffic switch on leaving the map", async () => {
      wrapper = await mountPage({ view: "dependencies", lowTraffic: "true" });
      wrapper.findComponent({ name: "OTabs" }).vm.$emit("change", "table");
      await flushPromises();
      expect(router.currentRoute.value.query.lowTraffic).toBeUndefined();
    });

    it("spins the page's Refresh while the map reloads", async () => {
      wrapper = await mountPage({ view: "dependencies" });
      const refresh = () =>
        wrapper
          .findAllComponents({ name: "OButton" })
          .find((b) => b.attributes("data-test") === "hosts-refresh")!;
      deps().vm.$emit("loading", true);
      await flushPromises();
      expect(refresh().props("loading")).toBe(true);
      deps().vm.$emit("loading", false);
      await flushPromises();
      expect(refresh().props("loading")).toBe(false);
    });

    it("swaps the table for the dependency map from ?view=dependencies", async () => {
      wrapper = await mountPage({ view: "dependencies" });
      expect(wrapper.find('[data-test="hosts-table-stub"]').exists()).toBe(false);
      expect(deps().props("orgId")).toBe("test-org");
      expect(deps().props("range")).toMatchObject({ relative: true });
      expect(deps().props("knownHosts")).toEqual(["web-01", "web-02", "db-01"]);
    });

    it("writes the chosen view into the URL and drops it for the table", async () => {
      wrapper = await mountPage({ name: "web" });
      const tabs = wrapper.findComponent({ name: "OTabs" });
      tabs.vm.$emit("change", "dependencies");
      await flushPromises();
      expect(router.currentRoute.value.query).toMatchObject({ view: "dependencies", name: "web" });
      expect(deps().exists()).toBe(true);
      tabs.vm.$emit("change", "table");
      await flushPromises();
      expect(router.currentRoute.value.query.view).toBeUndefined();
      expect(wrapper.find('[data-test="hosts-table-stub"]').exists()).toBe(true);
      // Each switch is a history entry, so Back returns to the map.
      router.back();
      await flushPromises();
      await new Promise((r) => setTimeout(r, 0));
      expect(router.currentRoute.value.query.view).toBe("dependencies");
    });

    it("marks each view's container as a tab panel named like its tab", async () => {
      wrapper = await mountPage();
      const panel = () => wrapper.find('[role="tabpanel"]');
      const tabLabels = wrapper.findAll('[role="tab"]').map((tab) => tab.text());
      expect(tabLabels).toEqual(["Table", "Dependencies"]);
      expect(panel().attributes("aria-label")).toBe("Table");
      expect(panel().find('[data-test="hosts-table-stub"]').exists()).toBe(true);
      hostsListState.pageError.value = "boom";
      await flushPromises();
      expect(panel().attributes()).toMatchObject({
        "aria-label": "Table",
        "data-test": "hosts-page-error",
      });
      await router.replace({ query: { view: "dependencies" } });
      await flushPromises();
      expect(wrapper.findAll('[role="tabpanel"]')).toHaveLength(1);
      expect(panel().attributes()).toMatchObject({
        "aria-label": "Dependencies",
        "data-test": "hosts-deps-stub",
      });
    });

    it("offers no view tabs before hosts are detected", async () => {
      workloadStates.value = { ...workloadStates.value, hosts: "undetected" };
      wrapper = await mountPage({ view: "dependencies" });
      expect(wrapper.findComponent({ name: "OTabs" }).exists()).toBe(false);
      expect(deps().exists()).toBe(false);
    });

    it("reloads the map on a time change and on Refresh, not on the picker's mount replay", async () => {
      wrapper = await mountPage({ view: "dependencies" });
      const picker = wrapper.findComponent({ name: "DateTime" });
      picker.vm.$emit("on:date-change", { startTime: 1, endTime: 2, userChangedValue: false });
      await flushPromises();
      expect(deps().props("refreshNonce")).toBe(0);
      picker.vm.$emit("on:date-change", { startTime: 3, endTime: 4, valueType: "absolute" });
      await flushPromises();
      expect(deps().props("refreshNonce")).toBe(1);
      expect(deps().props("range")).toEqual({ start: 3, end: 4, relative: false });
      deps().vm.$emit("refresh");
      await flushPromises();
      expect(deps().props("refreshNonce")).toBe(2);
    });

    it("reloads only the map on its tab, and the table when switched back", async () => {
      wrapper = await mountPage({ view: "dependencies" });
      // Opening on the map still loads the list once, for the drawer and the host names.
      expect(hostsListState.refresh).toHaveBeenCalledTimes(1);
      expect(deps().props("knownHosts")).toEqual(["web-01", "web-02", "db-01"]);
      hostsListState.refresh.mockClear();
      const picker = wrapper.findComponent({ name: "DateTime" });
      picker.vm.$emit("on:date-change", { startTime: 3, endTime: 4, valueType: "absolute" });
      await flushPromises();
      deps().vm.$emit("refresh");
      await flushPromises();
      expect(deps().props("refreshNonce")).toBe(2);
      expect(hostsListState.refresh).not.toHaveBeenCalled();
      wrapper.findComponent({ name: "OTabs" }).vm.$emit("change", "table");
      await flushPromises();
      expect(hostsListState.refresh).toHaveBeenCalledTimes(1);
      expect(hostsListState.refresh).toHaveBeenCalledWith({ orgId: "test-org", start: 3, end: 4 });
      wrapper.findComponent({ name: "OTabs" }).vm.$emit("change", "dependencies");
      await flushPromises();
      wrapper.findComponent({ name: "OTabs" }).vm.$emit("change", "table");
      await flushPromises();
      expect(hostsListState.refresh).toHaveBeenCalledTimes(1);
    });

    it("tells the map every pod of a machine, and opens it by an older one", async () => {
      const hostNames = [makeRow({ host_name: "pod-new" }), makeRow({ host_name: "pod-old" })].map(
        (row) => row.hostNames[0],
      );
      hostsListState.rows.value = [
        makeRow({ host_name: "pod-new", rowKey: "uid-1", k8s_node_uid: "uid-1", hostNames }),
      ];
      wrapper = await mountPage({ view: "dependencies" });
      expect(deps().props("knownHosts")).toEqual(["pod-new", "pod-old"]);
      deps().vm.$emit("open", "pod-old");
      await flushPromises();
      expect(router.currentRoute.value.query).toMatchObject({ host: "pod-old", host_id: "uid-1" });
    });

    it("charts a host only the map knows, without looking it up", async () => {
      wrapper = await mountPage({ view: "dependencies" });
      deps().vm.$emit("open", "net-only");
      await flushPromises();
      expect(wrapper.findComponent({ name: "HostDetailDrawer" }).props()).toMatchObject({
        hostName: "net-only",
        status: "UNKNOWN",
        state: "ready",
        notice: null,
      });
      expect(fetchStreamMock).not.toHaveBeenCalled();
    });

    it("opens a host's drawer from the map", async () => {
      wrapper = await mountPage({ view: "dependencies" });
      deps().vm.$emit("open", "web-01");
      await flushPromises();
      expect(router.currentRoute.value.query).toMatchObject({
        view: "dependencies",
        host: "web-01",
      });
      expect(wrapper.find('[data-test="host-drawer-stub"]').attributes("data-host")).toBe("web-01");
    });
  });
});
