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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import store from "@/test/unit/helpers/store";
import SearchService from "@/services/search";
import analytics from "@/services/product_analytics";
import { toast } from "@/lib/feedback/Toast/useToast";
import ConfirmDialog from "@/components/ConfirmDialog.vue";
import RunningQueries from "./RunningQueries.vue";
import RunningQueriesList from "./RunningQueriesList.vue";
import SummaryList from "./SummaryList.vue";
import RunningQueriesFilters from "./RunningQueriesFilters.vue";
import RunningQueriesRefresh from "./RunningQueriesRefresh.vue";
import RunningQueryDetails from "./RunningQueryDetails.vue";

const shortcuts = vi.hoisted(() => new Map<string, () => unknown>());
vi.mock("@/lib/vue-shortcut-manager", () => ({
  useShortcuts: (list: { id: string; handler: () => unknown }[]) =>
    list.forEach(({ id, handler }) => shortcuts.set(id, handler)),
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, toast: vi.fn(() => vi.fn()) };
});

vi.mock("@/services/search", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      get_running_queries: vi.fn(),
      cancel_running_queries: vi.fn(),
    },
  });
});

const nowUs = () => Date.now() * 1000;

const status = (traceId: string, orgId: string, userId: string, overrides: object = {}) => ({
  trace_id: traceId,
  org_id: orgId,
  user_id: userId,
  status: "processing",
  search_type: "ui",
  work_group: "short",
  stream_type: "logs",
  created_at: nowUs() - 10_000_000,
  started_at: nowUs() - 10_000_000,
  query: { sql: `SELECT '${traceId}'`, start_time: nowUs() - 3_600_000_000, end_time: nowUs() },
  scan_stats: { files: 1, records: 2, original_size: 3, compressed_size: 1 },
  ...overrides,
});

const DrawerStub = {
  name: "ODrawer",
  props: ["open", "title", "size"],
  emits: ["update:open"],
  template:
    '<div v-if="open" data-test="drawer-stub"><slot name="header-left" /><slot name="header-right" /><slot /></div>',
};

const TableStub = {
  props: ["rows", "now", "loading", "forbidden", "error", "filtered", "selectedIds"],
  template: '<div><slot name="toolbar" /><slot name="toolbar-trailing" /></div>',
};

describe("RunningQueries", () => {
  let wrapper: ReturnType<typeof mount>;

  const mountPage = async () => {
    wrapper = mount(RunningQueries, {
      global: {
        plugins: [store],
        stubs: {
          OPageLayout: { template: "<div><slot /></div>" },
          RunningQueriesList: TableStub,
          SummaryList: TableStub,
          RunningQueriesFilters: true,
          RunningQueriesRefresh: true,
          ConfirmDialog: true,
          RunningQueryDetails: true,
          ODrawer: DrawerStub,
        },
      },
    });
    await flushPromises();
  };

  const list = () => wrapper.findComponent(RunningQueriesList as any);
  const summary = () => wrapper.findComponent(SummaryList as any);
  const dialog = () => wrapper.findComponent(ConfirmDialog);

  const confirm = async () => {
    dialog().vm.$emit("update:ok");
    await flushPromises();
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(SearchService.get_running_queries).mockResolvedValue({
      data: {
        status: [
          status("t-new", "org-a", "a@x.com"),
          status("t-old", "org-b", "b@x.com", {
            created_at: nowUs() - 400_000_000,
            search_type: "dashboards",
            search_event_context: { folder_name: "Infra", dashboard_name: "K8s" },
          }),
          status("t-queued", "org-a", "a@x.com", {
            status: "waiting",
            started_at: 0,
            search_type: "alerts",
          }),
        ],
      },
    } as any);
    vi.mocked(SearchService.cancel_running_queries).mockResolvedValue({ data: [] } as any);
    await mountPage();
  });

  afterEach(() => {
    wrapper.unmount();
  });

  it("reads running queries from the meta org and lists the longest-running first", () => {
    expect(SearchService.get_running_queries).toHaveBeenCalledWith("default");

    const rows = list().props("rows") as any[];
    expect(rows.map((r) => r.trace_id)).toEqual(["t-old", "t-new", "t-queued"]);
    expect(rows[0].source_detail).toBe("Infra / K8s");
  });

  it("offers each running source with its count and narrows to the picked ones", async () => {
    const filters = wrapper.findComponent(RunningQueriesFilters);
    expect(filters.props("sources")).toEqual([]);
    expect(filters.props("sourceCounts")).toEqual({ ui: 1, dashboards: 1, alerts: 1 });

    filters.vm.$emit("update:sources", ["alerts", "dashboards"]);
    await flushPromises();

    expect((list().props("rows") as any[]).map((r) => r.trace_id)).toEqual(["t-old", "t-queued"]);
    expect(list().props("filtered")).toBe(true);
  });

  it("counts the state chips over the searched rows", async () => {
    const filters = wrapper.findComponent(RunningQueriesFilters);
    expect(filters.props("counts")).toEqual({ total: 3, processing: 2, waiting: 1 });

    filters.vm.$emit("update:states", ["waiting"]);
    await flushPromises();

    expect((list().props("rows") as any[]).map((r) => r.trace_id)).toEqual(["t-queued"]);
  });

  it("narrows by the picked exec duration or query range, and clears them with the other filters", async () => {
    const filters = wrapper.findComponent(RunningQueriesFilters);
    filters.vm.$emit("update:minExec", 300);
    await flushPromises();

    expect((list().props("rows") as any[]).map((r) => r.trace_id)).toEqual(["t-old"]);
    expect(filters.props("counts")).toEqual({ total: 1, processing: 1, waiting: 0 });
    expect(list().props("filtered")).toBe(true);
    expect(summary().props("rows")).toHaveLength(1);

    filters.vm.$emit("update:minRange", 86_400);
    await flushPromises();
    expect(list().props("rows")).toEqual([]);

    filters.vm.$emit("update:field", "query_range");
    list().vm.$emit("clear:filters");
    await flushPromises();
    expect(filters.props("minExec")).toBeNull();
    expect(filters.props("minRange")).toBeNull();
    expect(filters.props("field")).toBe("all");
    expect(list().props("rows")).toHaveLength(3);
  });

  it("brings the search box back for the focus shortcut and drops the hidden threshold", async () => {
    const filters = wrapper.findComponent(RunningQueriesFilters);
    filters.vm.$emit("update:field", "exec_duration");
    filters.vm.$emit("update:minExec", 300);
    await flushPromises();

    await shortcuts.get("runningQueriesFocusSearch")?.();
    expect(filters.props("field")).toBe("all");
    expect(filters.props("minExec")).toBeNull();
    expect(list().props("rows")).toHaveLength(3);
  });

  it("groups by user and opens a query from a user's expanded row", async () => {
    wrapper.findComponent(RunningQueriesFilters).vm.$emit("update:view", "summary");
    await flushPromises();

    const groups = summary().props("rows") as any[];
    expect(groups.map((g) => [g.user_id, g.queries.map((q: any) => q.trace_id)])).toEqual([
      ["b@x.com", ["t-old"]],
      ["a@x.com", ["t-new", "t-queued"]],
    ]);

    summary().vm.$emit("open", groups[1].queries[1]);
    await flushPromises();

    expect(wrapper.findComponent(RunningQueriesFilters).props("view")).toBe("summary");
    expect(wrapper.findComponent(RunningQueryDetails).props("query")).toMatchObject({
      trace_id: "t-queued",
    });
  });

  it("cancels one query from a user's expanded row", async () => {
    wrapper.findComponent(RunningQueriesFilters).vm.$emit("update:view", "summary");
    await flushPromises();
    const group = (summary().props("rows") as any[]).find((g) => g.user_id === "a@x.com");

    summary().vm.$emit("cancel:query", group.queries[0]);
    await confirm();

    expect(SearchService.cancel_running_queries).toHaveBeenCalledWith("default", [
      { trace_id: "t-new", org_id: "org-a" },
    ]);
  });

  it("cancels only the chosen row's org-scoped pair", async () => {
    const row = (list().props("rows") as any[]).find((r) => r.trace_id === "t-new");
    list().vm.$emit("cancel", row);
    await flushPromises();
    expect(dialog().props("modelValue")).toBe(true);

    await confirm();

    expect(SearchService.cancel_running_queries).toHaveBeenCalledWith("default", [
      { trace_id: "t-new", org_id: "org-a" },
    ]);
    expect(analytics.track).toHaveBeenCalledWith("query_management_queries_cancelled", {
      count: 1,
      view: "all",
    });
  });

  it("cancels every query of a user across orgs from the by-user view", async () => {
    wrapper.findComponent(RunningQueriesFilters).vm.$emit("update:view", "summary");
    await flushPromises();
    const group = (summary().props("rows") as any[]).find((g) => g.user_id === "a@x.com");

    summary().vm.$emit("cancel", group);
    await confirm();

    expect(SearchService.cancel_running_queries).toHaveBeenCalledWith("default", [
      { trace_id: "t-new", org_id: "org-a" },
      { trace_id: "t-queued", org_id: "org-a" },
    ]);
  });

  it("cancels the selected rows in bulk", async () => {
    list().vm.$emit("update:selectedIds", ["org-b/t-old", "org-a/t-queued"]);
    await flushPromises();

    list().vm.$emit("cancel:selected");
    await confirm();

    expect(SearchService.cancel_running_queries).toHaveBeenCalledWith("default", [
      { trace_id: "t-old", org_id: "org-b" },
      { trace_id: "t-queued", org_id: "org-a" },
    ]);
    expect(list().props("selectedIds")).toEqual([]);
  });

  it("keeps the bulk selection when one row is cancelled on its own", async () => {
    list().vm.$emit("update:selectedIds", ["org-b/t-old"]);
    await flushPromises();

    const row = (list().props("rows") as any[]).find((r) => r.trace_id === "t-new");
    list().vm.$emit("cancel", row);
    await confirm();

    expect(list().props("selectedIds")).toEqual(["org-b/t-old"]);
  });

  it("warns when the server could not stop some of the queries", async () => {
    vi.mocked(SearchService.cancel_running_queries).mockResolvedValue({
      data: [
        { trace_id: "t-old", is_success: true },
        { trace_id: "t-queued", is_success: false },
      ],
    } as any);
    list().vm.$emit("update:selectedIds", ["org-b/t-old", "org-a/t-queued"]);
    await flushPromises();

    list().vm.$emit("cancel:selected");
    await confirm();

    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "warning" }));
    expect(analytics.track).toHaveBeenCalledWith("query_management_queries_cancelled", {
      count: 1,
      view: "all",
    });
  });

  it("drops selected rows that the filters hide, so a bulk cancel skips them", async () => {
    list().vm.$emit("update:selectedIds", ["org-b/t-old", "org-a/t-queued"]);
    await flushPromises();
    wrapper.findComponent(RunningQueriesFilters).vm.$emit("update:states", ["waiting"]);
    await flushPromises();

    expect(list().props("selectedIds")).toEqual(["org-a/t-queued"]);
    list().vm.$emit("cancel:selected");
    await confirm();

    expect(SearchService.cancel_running_queries).toHaveBeenCalledWith("default", [
      { trace_id: "t-queued", org_id: "org-a" },
    ]);
  });

  it("drops selected queries and users once their queries finish", async () => {
    list().vm.$emit("update:selectedIds", ["org-b/t-old", "org-a/t-new"]);
    summary().vm.$emit("update:selectedIds", ["b@x.com", "a@x.com"]);
    await flushPromises();
    vi.mocked(SearchService.get_running_queries).mockResolvedValue({
      data: { status: [status("t-new", "org-a", "a@x.com")] },
    } as any);

    wrapper.findComponent(RunningQueriesRefresh).vm.$emit("refresh");
    await flushPromises();

    expect(list().props("selectedIds")).toEqual(["org-a/t-new"]);
    expect(summary().props("selectedIds")).toEqual(["a@x.com"]);
  });

  it("says a single query could not be cancelled without counting", async () => {
    vi.mocked(SearchService.cancel_running_queries).mockResolvedValue({
      data: [{ trace_id: "t-new", is_success: false }],
    } as any);
    const row = (list().props("rows") as any[]).find((r) => r.trace_id === "t-new");

    list().vm.$emit("cancel", row);
    await confirm();

    expect(toast).toHaveBeenCalledWith({ variant: "error", message: "Failed to cancel query" });
  });

  it("sends nothing when the dialog is dismissed", async () => {
    list().vm.$emit("cancel", (list().props("rows") as any[])[0]);
    dialog().vm.$emit("update:cancel");
    await flushPromises();

    expect(SearchService.cancel_running_queries).not.toHaveBeenCalled();
  });

  it("says so when a cancel fails", async () => {
    vi.mocked(SearchService.cancel_running_queries).mockRejectedValue({
      response: { data: { message: "node unreachable" } },
    });
    list().vm.$emit("cancel", (list().props("rows") as any[])[0]);
    await confirm();

    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "error", message: "node unreachable" }),
    );
  });

  it("opens a query's details and marks it finished once it leaves the list", async () => {
    const row = (list().props("rows") as any[])[0];
    list().vm.$emit("open", row);
    await flushPromises();

    expect(wrapper.findComponent(RunningQueryDetails).props("query")).toMatchObject({
      trace_id: "t-old",
    });
    expect(wrapper.find('[data-test="running-queries-details-cancel-btn"]').exists()).toBe(true);

    const seenAt = wrapper.findComponent(RunningQueryDetails).props("now");
    vi.mocked(SearchService.get_running_queries).mockResolvedValue({ data: { status: [] } } as any);
    vi.spyOn(Date, "now").mockReturnValue(seenAt + 60_000);
    wrapper.findComponent(RunningQueriesRefresh).vm.$emit("refresh");
    await flushPromises();

    expect(wrapper.findComponent(RunningQueryDetails).exists()).toBe(true);
    expect(wrapper.find('[data-test="running-queries-details-cancel-btn"]').exists()).toBe(false);
    expect(wrapper.findComponent({ name: "OTag" }).props("value")).toBe("ended");
    expect(wrapper.findComponent(RunningQueryDetails).props("now")).toBe(seenAt);
    vi.restoreAllMocks();
  });

  it("holds a finished query at the last fetch that listed it, even an unchanged one", async () => {
    const first = list().props("now");
    list().vm.$emit("open", (list().props("rows") as any[])[0]);
    await flushPromises();
    const unchanged = (await SearchService.get_running_queries("default")).data;

    vi.mocked(SearchService.get_running_queries).mockResolvedValue({ data: unchanged } as any);
    vi.spyOn(Date, "now").mockReturnValue(first + 30_000);
    wrapper.findComponent(RunningQueriesRefresh).vm.$emit("refresh");
    await flushPromises();

    vi.mocked(SearchService.get_running_queries).mockResolvedValue({ data: { status: [] } } as any);
    vi.spyOn(Date, "now").mockReturnValue(first + 60_000);
    wrapper.findComponent(RunningQueriesRefresh).vm.$emit("refresh");
    await flushPromises();

    expect(wrapper.findComponent(RunningQueryDetails).props("now")).toBe(first + 30_000);
    vi.restoreAllMocks();
  });

  it("measures durations at the last fetch, so they hold still between refreshes", async () => {
    const fetchedAt = list().props("now");
    vi.spyOn(Date, "now").mockReturnValue(fetchedAt + 60_000);
    expect(list().props("now")).toBe(fetchedAt);

    wrapper.findComponent(RunningQueriesRefresh).vm.$emit("refresh");
    await flushPromises();
    expect(list().props("now")).toBe(fetchedAt + 60_000);
    vi.restoreAllMocks();
  });

  it("tracks no cancel and keeps the selection's view when every cancel fails", async () => {
    vi.mocked(SearchService.cancel_running_queries).mockResolvedValue({
      data: [
        { trace_id: "t-old", is_success: false },
        { trace_id: "t-queued", is_success: false },
      ],
    } as any);
    list().vm.$emit("update:selectedIds", ["org-b/t-old", "org-a/t-queued"]);
    summary().vm.$emit("update:selectedIds", ["a@x.com"]);
    await flushPromises();

    list().vm.$emit("cancel:selected");
    await flushPromises();
    dialog().vm.$emit("update:ok");
    wrapper.findComponent(RunningQueriesFilters).vm.$emit("update:view", "summary");
    await flushPromises();

    expect(analytics.track).not.toHaveBeenCalledWith(
      "query_management_queries_cancelled",
      expect.anything(),
    );
    expect(list().props("selectedIds")).toEqual([]);
    expect(summary().props("selectedIds")).toEqual(["a@x.com"]);
  });

  it("confirms a cancel from the details drawer inside the drawer, above it", async () => {
    list().vm.$emit("open", (list().props("rows") as any[])[0]);
    await flushPromises();

    await wrapper.find('[data-test="running-queries-details-cancel-btn"]').trigger("click");
    await flushPromises();

    const drawer = wrapper.findComponent(DrawerStub);
    const pageDialog = wrapper.findAllComponents(ConfirmDialog).at(-1)!;
    expect(pageDialog.props("modelValue")).toBe(false);
    expect(drawer.findComponent(ConfirmDialog).props("modelValue")).toBe(true);

    drawer.findComponent(ConfirmDialog).vm.$emit("update:ok");
    await flushPromises();
    expect(SearchService.cancel_running_queries).toHaveBeenCalledWith("default", [
      { trace_id: "t-old", org_id: "org-b" },
    ]);
  });

  it("shows the no-access state on a 403", async () => {
    wrapper.unmount();
    vi.mocked(SearchService.get_running_queries).mockRejectedValue({ response: { status: 403 } });
    await mountPage();

    expect(list().props("forbidden")).toBe(true);
    expect(list().props("error")).toBeNull();
  });
});
