// Copyright 2026 OpenObserve Inc.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import store from "@/test/unit/helpers/store";
import DowntimeList from "./DowntimeList.vue";
import OTable from "@/lib/core/Table/OTable.vue";
import downtimes, { type DowntimeListItem } from "@/services/downtimes";
import { queryClient } from "@/composables/query/queryClient";
import {
  readEditorDraft,
  writeEditorDraft,
  type EditorDraftScope,
} from "@/utils/drafts/editorDraftStore";

// The route guard opens this page only with downtimes on.
const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  return {
    default: () => ({
      isMobile: computed(() => viewport.mobile),
      isTablet: computed(() => false),
      isDesktop: computed(() => !viewport.mobile),
      mdUp: computed(() => !viewport.mobile),
      lgUp: computed(() => !viewport.mobile),
    }),
  };
});
vi.mock("@/composables/downtimes/useDowntimesEnabled", async () => {
  const { computed } = await import("vue");
  return { useDowntimesEnabled: () => computed(() => true) };
});

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", () => ({ useToast: () => ({ toast }) }));

vi.mock("@/services/downtimes", () => ({
  default: {
    list: vi.fn(),
    get: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    cancel: vi.fn(),
    extend: vi.fn(),
    remove: vi.fn(),
    move: vi.fn(),
    preview: vi.fn(),
    resources: vi.fn(),
  },
}));

vi.mock("@/utils/commons", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getFoldersListByType: vi.fn(() => Promise.resolve([])),
}));

vi.mock("@/services/common", async (importOriginal) => {
  const actual = await importOriginal<{ default: Record<string, unknown> }>();
  return {
    ...actual,
    default: {
      ...actual.default,
      list_Folders: vi.fn(() => Promise.resolve({ data: { list: [] } })),
    },
  };
});

const HOUR = 3_600_000_000;
const NOW = Date.now() * 1000;

const row = (
  id: string,
  status: DowntimeListItem["status"],
  over: Partial<DowntimeListItem> = {},
) =>
  ({
    id,
    org: "default",
    folder_id: "default",
    name: `${id} window`,
    targets: [{ module: "alerts", folders: { kind: "all" } }],
    schedule: {
      repeat: "none",
      starts_at: NOW - HOUR,
      ends_at: NOW + HOUR,
      timezone: "UTC",
      duration_secs: 7200,
      weekdays: [],
    },
    show_banner: false,
    created_by: "lin@example.com",
    created_at: 0,
    updated_by: "lin@example.com",
    updated_at: 0,
    status,
    current_window: status === "active" ? { start: NOW - HOUR, end: NOW + HOUR } : null,
    next_window: null,
    matched_alerts: 1,
    matched_anomalies: 0,
    matched_synthetics: 0,
    matched_slos: 0,
    ...over,
  }) as DowntimeListItem;

const ROWS = [
  row("ended", "ended"),
  row("early", "ended_early", { cancelled_at: NOW - HOUR / 2 }),
  row("cancelled", "cancelled", { cancelled_at: NOW - 2 * HOUR }),
  row("scheduled", "scheduled", { next_window: { start: NOW + 2 * HOUR, end: NOW + 3 * HOUR } }),
  row("active", "active"),
];

const mountList = async (stubs: Record<string, unknown> = {}) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/downtimes", name: "downtimes", component: DowntimeList },
      { path: "/downtimes/add", name: "addDowntime", component: { template: "<div />" } },
      { path: "/downtimes/:id/edit", name: "editDowntime", component: { template: "<div />" } },
      { path: "/downtimes/:id", name: "downtimeDetail", component: { template: "<div />" } },
    ],
  });
  await router.push({ name: "downtimes", query: { org_identifier: "default", folder: "default" } });
  await router.isReady();
  const wrapper = mount(DowntimeList, {
    global: { plugins: [store, router], stubs },
    attachTo: document.body,
  });
  // The rows land a variable number of ticks after mount, so wait for every one of them.
  await vi.waitFor(
    () => {
      expect(wrapper.findAll('[data-test^="downtime-list-"][data-test$="-actions"]')).toHaveLength(
        ROWS.length,
      );
    },
    { timeout: 3000 },
  );
  return wrapper;
};

const cell = (wrapper: ReturnType<typeof mount>, id: string) =>
  wrapper.get(`[data-test="downtime-list-${id}-actions"]`);

const dialog = () => document.body.querySelector<HTMLElement>('[data-test="confirm-dialog"]');

describe("DowntimeList row actions", () => {
  beforeEach(() => {
    queryClient.clear();
    vi.mocked(downtimes.list).mockResolvedValue({
      data: {
        items: ROWS,
        total: ROWS.length,
        counts: { active: 1, scheduled: 1, recurring: 0, ended: 1, cancelled: 1, ended_early: 1 },
      },
    } as any);
    vi.mocked(downtimes.cancel)
      .mockReset()
      .mockResolvedValue({ data: {} } as any);
    store.state.selectedOrganization = {
      ...store.state.selectedOrganization,
      identifier: "default",
    };
  });

  it("keeps five action slots on every row, leaving a finished row's Extend and End now empty", async () => {
    const wrapper = await mountList();
    for (const r of ROWS) {
      const slots = cell(wrapper, r.id).element.children;
      expect(slots.length, r.id).toBe(5);
    }
    expect(
      cell(wrapper, "active").find('[data-test="downtime-list-active-extend"]').attributes(),
    ).not.toHaveProperty("disabled");
    expect(
      cell(wrapper, "active").get('[data-test="downtime-list-active-end-now"]').attributes(),
    ).not.toHaveProperty("disabled");
    expect(cell(wrapper, "ended").find('[data-test="downtime-list-ended-extend"]').exists()).toBe(
      false,
    );
    expect(cell(wrapper, "ended").find('[data-test="downtime-list-ended-end-now"]').exists()).toBe(
      false,
    );
    expect(
      cell(wrapper, "scheduled").find('[data-test="downtime-list-scheduled-cancel"]').exists(),
    ).toBe(true);
    wrapper.unmount();
  });

  it("hides Edit on finished rows and keeps Duplicate", async () => {
    const wrapper = await mountList();
    for (const id of ["ended", "early", "cancelled"]) {
      expect(wrapper.find(`[data-test="downtime-list-${id}-edit"]`).exists(), id).toBe(false);
      expect(wrapper.find(`[data-test="downtime-list-${id}-duplicate"]`).exists(), id).toBe(true);
    }
    for (const id of ["active", "scheduled"]) {
      expect(wrapper.find(`[data-test="downtime-list-${id}-edit"]`).exists(), id).toBe(true);
    }
    wrapper.unmount();
  });

  it("asks before ending a downtime now, and Keep running leaves it", async () => {
    const wrapper = await mountList();
    await wrapper.get('[data-test="downtime-list-active-end-now"]').trigger("click");
    await flushPromises();
    expect(dialog()?.textContent).toContain("End this downtime now?");
    expect(dialog()?.textContent).toContain("Keep running");
    dialog()!.querySelector<HTMLButtonElement>('[data-test="o-dialog-secondary-btn"]')!.click();
    await flushPromises();
    expect(downtimes.cancel).not.toHaveBeenCalled();

    await wrapper.get('[data-test="downtime-list-active-end-now"]').trigger("click");
    await flushPromises();
    const ok = dialog()!.querySelector<HTMLButtonElement>('[data-test="o-dialog-primary-btn"]')!;
    expect(ok.textContent).toContain("End now");
    ok.click();
    await flushPromises();
    expect(downtimes.cancel).toHaveBeenCalledWith("default", "active", "default", undefined);
    wrapper.unmount();
  });

  describe("recurring rows", () => {
    const weekly = {
      repeat: "weekly" as const,
      starts_at: NOW - 10 * 24 * HOUR,
      ends_at: null,
      timezone: "UTC",
      start_time_local: "02:00",
      duration_secs: 3600,
      weekdays: [1],
    };
    const withRecurring = () =>
      ROWS.map((r) => (r.id === "active" || r.id === "scheduled" ? { ...r, schedule: weekly } : r));

    beforeEach(() => {
      vi.mocked(downtimes.list).mockResolvedValue({
        data: {
          items: withRecurring(),
          total: ROWS.length,
          counts: { active: 1, scheduled: 1, recurring: 2, ended: 1, cancelled: 1, ended_early: 1 },
        },
      } as any);
    });

    const confirmProps = (wrapper: ReturnType<typeof mount>, title: string) =>
      wrapper
        .findAllComponents({ name: "ConfirmDialog" })
        .find((c) => c.props("modelValue") && String(c.props("title")) === title)!;

    it("says End now stops every future window, focused on Keep running", async () => {
      const wrapper = await mountList();
      await wrapper.get('[data-test="downtime-list-active-end-now"]').trigger("click");
      await flushPromises();
      expect(dialog()?.textContent).toContain(
        "This downtime repeats. Ending it now also stops every future window and its extensions.",
      );
      const ok = dialog()!.querySelector<HTMLButtonElement>('[data-test="o-dialog-primary-btn"]')!;
      expect(ok.textContent).toContain("End now and stop future windows");
      const props = confirmProps(wrapper, "End this downtime now?");
      expect(props.props("okVariant")).toBe("destructive");
      expect(props.props("focusCancel")).toBe(true);
      wrapper.unmount();
    });

    it("says Cancel of a scheduled series stops every future window", async () => {
      const wrapper = await mountList();
      await wrapper.get('[data-test="downtime-list-scheduled-cancel"]').trigger("click");
      await flushPromises();
      expect(dialog()?.textContent).toContain(
        "This downtime repeats. Cancelling it stops every future window.",
      );
      wrapper.unmount();
    });

    it("adds the recurring note to a bulk cancel only when a selected row repeats", async () => {
      const wrapper = await mountList();
      wrapper.findComponent(OTable).vm.$emit("update:selectedIds", ["active", "scheduled"]);
      await flushPromises();
      await wrapper.get('[data-test="downtime-list-bulk-cancel"]').trigger("click");
      await flushPromises();
      expect(dialog()?.textContent).toContain("At least one selected downtime repeats.");
      wrapper.unmount();
    });
  });

  it("keeps the one-time End now and bulk cancel text", async () => {
    const wrapper = await mountList();
    await wrapper.get('[data-test="downtime-list-active-end-now"]').trigger("click");
    await flushPromises();
    expect(dialog()?.textContent).toContain("Notifications resume at once.");
    expect(dialog()?.textContent).not.toContain("This downtime repeats.");
    dialog()!.querySelector<HTMLButtonElement>('[data-test="o-dialog-secondary-btn"]')!.click();
    await flushPromises();
    wrapper.findComponent(OTable).vm.$emit("update:selectedIds", ["active", "scheduled"]);
    await flushPromises();
    await wrapper.get('[data-test="downtime-list-bulk-cancel"]').trigger("click");
    await flushPromises();
    expect(dialog()?.textContent).not.toContain("At least one selected downtime repeats.");
    wrapper.unmount();
  });

  describe("errors and the bulk result", () => {
    const refused = (message: string) => ({ response: { status: 409, data: { message } } });

    it("shows the server reason when End now fails", async () => {
      toast.mockClear();
      vi.mocked(downtimes.cancel).mockRejectedValueOnce(refused("Downtime already ended"));
      const wrapper = await mountList();
      await wrapper.get('[data-test="downtime-list-active-end-now"]').trigger("click");
      await flushPromises();
      dialog()!.querySelector<HTMLButtonElement>('[data-test="o-dialog-primary-btn"]')!.click();
      await flushPromises();
      expect(toast).toHaveBeenCalledWith({ variant: "error", message: "Downtime already ended" });
      wrapper.unmount();
    });

    const bulk = async (wrapper: ReturnType<typeof mount>) => {
      wrapper.findComponent(OTable).vm.$emit("update:selectedIds", ["active", "scheduled"]);
      await flushPromises();
      await wrapper.get('[data-test="downtime-list-bulk-cancel"]').trigger("click");
      await flushPromises();
      dialog()!.querySelector<HTMLButtonElement>('[data-test="o-dialog-primary-btn"]')!.click();
      await flushPromises();
    };

    it("cancels the rest after one failure, names the counts and the reason, and keeps only the failed row", async () => {
      toast.mockClear();
      vi.mocked(downtimes.cancel).mockImplementation(((_org: string, id: string) =>
        id === "scheduled"
          ? Promise.reject(refused("You may not cancel this downtime"))
          : Promise.resolve({ data: {} })) as any);
      const wrapper = await mountList();
      await bulk(wrapper);
      expect(downtimes.cancel).toHaveBeenCalledTimes(2);
      expect(toast).toHaveBeenCalledWith({
        variant: "error",
        message: "1 cancelled, 1 failed: You may not cancel this downtime",
      });
      const selected = wrapper.findComponent(OTable).props("selectedIds");
      expect(selected).toEqual(["scheduled"]);
      wrapper.unmount();
    });

    it("reports every failure and keeps every failed row selected", async () => {
      toast.mockClear();
      vi.mocked(downtimes.cancel).mockRejectedValue({ response: { status: 500 } });
      const wrapper = await mountList();
      await bulk(wrapper);
      expect(toast).toHaveBeenCalledWith({ variant: "error", message: "0 cancelled, 2 failed." });
      expect([...wrapper.findComponent(OTable).props("selectedIds")].sort()).toEqual([
        "active",
        "scheduled",
      ]);
      wrapper.unmount();
    });

    it("says how many were cancelled and clears the selection when all succeed", async () => {
      toast.mockClear();
      const wrapper = await mountList();
      await bulk(wrapper);
      expect(toast).toHaveBeenCalledWith({ variant: "success", message: "2 downtimes cancelled" });
      expect(wrapper.findComponent(OTable).props("selectedIds")).toEqual([]);
      wrapper.unmount();
    });

    it("shows a loading bulk button and blocks a second run while the batch runs", async () => {
      let release: () => void = () => {};
      vi.mocked(downtimes.cancel).mockImplementation(
        () => new Promise((resolve) => (release = () => resolve({ data: {} } as any))) as any,
      );
      const wrapper = await mountList();
      await bulk(wrapper);
      const button = wrapper.get('[data-test="downtime-list-bulk-cancel"]');
      expect(button.attributes("disabled")).toBeDefined();
      release();
      await flushPromises();
      wrapper.unmount();
    });

    it("shows the server reason when Delete fails", async () => {
      toast.mockClear();
      vi.mocked(downtimes.remove).mockRejectedValueOnce(
        refused("This downtime corrected SLO data, so it stays for history and cannot be deleted."),
      );
      const wrapper = await mountList({
        ODropdown: { template: "<div><slot name='trigger' /><slot /></div>" },
        ODropdownItem: {
          emits: ["select"],
          template: "<button @click='$emit(\"select\")'><slot /></button>",
        },
      });
      await wrapper.get('[data-test="downtime-list-ended-delete"]').trigger("click");
      await flushPromises();
      dialog()!.querySelector<HTMLButtonElement>('[data-test="o-dialog-primary-btn"]')!.click();
      await flushPromises();
      expect(toast).toHaveBeenCalledWith({
        variant: "error",
        message: "This downtime corrected SLO data, so it stays for history and cannot be deleted.",
      });
      wrapper.unmount();
    });
  });

  it("names the downtime in the delete confirm and makes it destructive", async () => {
    const wrapper = await mountList({
      ODropdown: { template: "<div><slot name='trigger' /><slot /></div>" },
      ODropdownItem: {
        emits: ["select"],
        template: "<button @click='$emit(\"select\")'><slot /></button>",
      },
    });
    await wrapper.get('[data-test="downtime-list-ended-delete"]').trigger("click");
    await flushPromises();
    const confirm = wrapper
      .findAllComponents({ name: "ConfirmDialog" })
      .find((c) => c.props("messageKeypath") === "alerts.downtimes.confirmDelete.message");
    expect(confirm!.props("modelValue")).toBe(true);
    expect(confirm!.props("messageName")).toBe("ended window");
    expect(confirm!.props("okVariant")).toBe("destructive");
    expect(String(confirm!.props("okLabel"))).toBe("Delete downtime");
    expect(String(confirm!.props("cancelLabel"))).toBe("Keep");
    wrapper.unmount();
  });

  it("shows the Ended early chip and its own stat tile", async () => {
    const wrapper = await mountList();
    expect(
      wrapper.get('[data-test="downtime-list-early-name"]').element.closest("tr")?.textContent,
    ).toContain("Ended early");
    const tile = wrapper.get('[data-test="downtime-summary-ended-early"]');
    expect(tile.text()).toContain("1");
    wrapper.unmount();
  });

  it("orders rows by status, then start, then id", async () => {
    const wrapper = await mountList();
    const order = [
      ...wrapper.element.querySelectorAll('[data-test^="downtime-list-"][data-test$="-actions"]'),
    ].map((el) =>
      el.getAttribute("data-test")!.replace("downtime-list-", "").replace("-actions", ""),
    );
    expect(order).toEqual(["active", "scheduled", "ended", "early", "cancelled"]);
    wrapper.unmount();
  });
});

describe("DowntimeList below md", () => {
  afterEach(() => {
    viewport.mobile = false;
  });

  it("narrows Name to 150 and keeps Status at 195", async () => {
    viewport.mobile = true;
    queryClient.clear();
    vi.mocked(downtimes.list).mockResolvedValue({ data: { items: ROWS, total: 5 } } as never);
    const wrapper = await mountList();
    const columns = wrapper.findComponent(OTable).props("columns") as {
      id: string;
      size?: number;
    }[];
    expect(columns.find((c) => c.id === "name")?.size).toBe(150);
    expect(columns.find((c) => c.id === "status")?.size).toBe(195);
    wrapper.unmount();
  });
});

describe("DowntimeList drafts", () => {
  const scope = (entityId: string | null): EditorDraftScope => ({
    kind: "downtime",
    org: "default",
    entityId,
    userEmail: "example@gmail.com",
  });

  beforeEach(() => {
    viewport.mobile = false;
    queryClient.clear();
    localStorage.clear();
    writeEditorDraft(scope(null), { data: {} });
    writeEditorDraft(scope("scheduled"), { data: {} });
    vi.mocked(downtimes.list).mockResolvedValue({
      data: {
        items: ROWS,
        total: ROWS.length,
        counts: { active: 1, scheduled: 1, recurring: 0, ended: 1, cancelled: 1, ended_early: 1 },
      },
    } as never);
    vi.mocked(downtimes.remove)
      .mockReset()
      .mockResolvedValue({ data: {} } as never);
  });

  it("marks the New button and the drafted row only", async () => {
    const wrapper = await mountList();
    const add = wrapper.get('[data-test="downtime-list-add-btn"]');
    expect(add.find('[data-test="downtime-list-add-draft-dot"]').exists()).toBe(true);
    expect(add.attributes("aria-label")).toContain("unsaved draft");
    expect(wrapper.find('[data-test="downtime-list-scheduled-draft-dot"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="downtime-list-active-draft-dot"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it("marks the Duplicate action of a downtime whose duplicate has a kept draft", async () => {
    writeEditorDraft({ ...scope(null), variant: "clone:ended" }, { data: {} });
    const wrapper = await mountList();
    const duplicate = wrapper.get('[data-test="downtime-list-ended-duplicate"]');
    expect(duplicate.find('[data-test="downtime-list-ended-duplicate-draft-dot"]').exists()).toBe(
      true,
    );
    expect(duplicate.attributes("aria-label")).toContain("unsaved draft");
    expect(wrapper.find('[data-test="downtime-list-active-duplicate-draft-dot"]').exists()).toBe(
      false,
    );
    wrapper.unmount();
  });

  it("names the draft on the desktop row menu only where its dot and Duplicate item show", async () => {
    writeEditorDraft({ ...scope(null), variant: "clone:ended" }, { data: {} });
    const wrapper = await mountList();
    const more = wrapper.get('[data-test="downtime-list-ended-more"]');
    expect(more.attributes("aria-label")).toBe("More actions");
    wrapper.unmount();
  });

  it("marks the row menu and its Duplicate item for a kept duplicate draft", async () => {
    viewport.mobile = true;
    writeEditorDraft({ ...scope(null), variant: "clone:ended" }, { data: {} });
    const wrapper = await mountList();
    const more = wrapper.get('[data-test="downtime-list-ended-more"]');
    expect(more.find('[data-test="downtime-list-ended-more-draft-dot"]').exists()).toBe(true);
    expect(more.attributes("aria-label")).toMatch(/^More actions · unsaved draft · .*\d/);
    expect(wrapper.find('[data-test="downtime-list-active-more-draft-dot"]').exists()).toBe(false);

    await more.trigger("keydown", { key: "Enter" });
    await flushPromises();
    const item = document.body.querySelector('[data-test="downtime-list-ended-duplicate-menu"]');
    expect(
      item?.querySelector('[data-test="downtime-list-ended-duplicate-menu-draft-dot"]'),
    ).not.toBeNull();
    wrapper.unmount();
  });

  it("drops a deleted downtime's draft", async () => {
    const wrapper = await mountList();
    const scheduled = ROWS.find((r) => r.id === "scheduled")!;
    (wrapper.vm as unknown as { askDelete: (row: DowntimeListItem) => void }).askDelete(scheduled);
    await flushPromises();
    dialog()!.querySelector<HTMLButtonElement>('[data-test="o-dialog-primary-btn"]')!.click();
    await flushPromises();

    expect(downtimes.remove).toHaveBeenCalled();
    expect(readEditorDraft(scope("scheduled"))).toBeNull();
    expect(readEditorDraft(scope(null))).not.toBeNull();
    wrapper.unmount();
  });
});
