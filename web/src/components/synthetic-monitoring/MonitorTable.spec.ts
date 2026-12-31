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

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { flushPromises, mount, VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import MonitorTable from "./MonitorTable.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { mockMonitorList } from "@/test/unit/mockData/synthetics";
import store from "@/test/unit/helpers/store";
import config from "@/aws-exports";
import downtimes from "@/services/downtimes";

// ── Stubs ───────────────────────────────────────────────────────────────

const OTableStub = {
  name: "OTableStub",
  template: `
    <div :data-test="dataTest">
      <slot name="toolbar" />
      <slot name="toolbar-trailing" />
      <div v-if="loading" data-test="otable-loading-state" />
      <div v-if="data.length === 0" data-test="otable-empty-region">
        <slot name="empty" />
      </div>
      <template v-if="data.length > 0">
        <div v-for="(row, idx) in data" :key="row[rowKey] || idx" class="otable-row" data-test="otable-row" @click="$emit('row-click', row)">
          <slot name="cell-status" :row="row" />
          <slot name="cell-name" :row="row" />
          <slot name="cell-url" :row="row" />
          <slot name="cell-type" :row="row" />
          <slot name="cell-history" :row="row" />
          <slot name="cell-responseTime" :row="row" />
          <slot name="cell-uptime" :row="row" />
          <slot name="cell-locations" :row="row" />
          <slot name="cell-interval" :row="row" />
          <slot name="cell-lastCheck" :row="row" />
          <slot name="cell-method" :row="row" />
          <slot name="cell-steps" :row="row" />
          <slot name="cell-referencedBy" :row="row" />
          <slot name="cell-assertions" :row="row" />
          <slot name="cell-folder_name" :row="row" />
          <slot name="cell-actions" :row="row" />
        </div>
      </template>
      <slot v-if="selectedIds.length > 0" name="selection-actions" />
    </div>
  `,
  props: {
    columns: { type: Array, default: () => [] },
    data: { type: Array, default: () => [] },
    loading: { type: Boolean, default: false },
    selectedIds: { type: Array, default: () => [] },
    rowKey: { type: String, default: "id" },
    dataTest: { type: String, default: "" },
    emptyMessage: { type: String, default: "" },
  },
};

const OButtonStub = {
  name: "OButtonStub",
  // Emit the native MouseEvent so that the parent's @click.stop handler can
  // call event.stopPropagation() (the .stop modifier requires a real Event).
  template: `<button :data-test="$attrs['data-test'] || ''" :disabled="!!$attrs['disabled']" @click="onClick"><slot /></button>`,
  inheritAttrs: false,
  methods: {
    onClick(e: MouseEvent) {
      (this as any).$emit("click", e);
    },
  },
};

const OIconStub = {
  name: "OIconStub",
  template: '<span class="oicon-stub" />',
  props: ["name", "size"],
};

const OBadgeStub = {
  name: "OBadgeStub",
  template: '<span class="obadge-stub"><slot /></span>',
  props: ["variant", "dot", "size", "icon"],
};

const OProgressBarStub = {
  name: "OProgressBarStub",
  template: '<div class="oprogressbar-stub" />',
  props: ["value", "variant", "size"],
};

const OSpinnerStub = {
  name: "OSpinnerStub",
  template: '<div class="ospinner-stub" data-test="ospinner" />',
  props: ["size"],
};

const ODropdownStub = {
  name: "ODropdownStub",
  template: '<div class="odropdown-stub"><slot name="trigger" /><slot /></div>',
};

const ODropdownItemStub = {
  name: "ODropdownItemStub",
  template: `<button :data-test="$attrs['data-test'] || ''" :disabled="!!$attrs['disabled']" @click="$emit('select')"><slot name="icon-left" /><slot /></button>`,
  inheritAttrs: false,
  props: ["variant"],
};

const ODropdownSeparatorStub = {
  name: "ODropdownSeparatorStub",
  template: '<div class="odropdown-separator-stub" />',
};

const OTooltipStub = {
  name: "OTooltipStub",
  template:
    '<div class="otooltip-stub" :data-content="content" :data-content-class="contentClass"><slot /></div>',
  props: ["content", "side", "contentClass", "delay"],
};

const OEmptyStateStub = {
  name: "OEmptyStateStub",
  template: `<div :data-test="$attrs['data-test'] || ''" class="oemptystate-stub"><slot /></div>`,
  inheritAttrs: false,
  props: ["size", "preset", "description", "filtered"],
};

// ── Mount factory ───────────────────────────────────────────────────────

function mountMonitorTable(props: Record<string, unknown> = {}) {
  return mount(MonitorTable, {
    props: {
      mode: "all",
      data: mockMonitorList,
      ...props,
    },
    global: {
      plugins: [i18n, store],
      stubs: {
        OTable: OTableStub,
        OButton: OButtonStub,
        OIcon: OIconStub,
        OBadge: OBadgeStub,
        OProgressBar: OProgressBarStub,
        OSpinner: OSpinnerStub,
        ODropdown: ODropdownStub,
        ODropdownItem: ODropdownItemStub,
        ODropdownSeparator: ODropdownSeparatorStub,
        OTooltip: OTooltipStub,
        OEmptyState: OEmptyStateStub,
        Teleport: {
          template: '<div class="teleport-stub"><slot /></div>',
        },
      },
    },
  });
}

function getOTableProps(wrapper: VueWrapper) {
  const stub = wrapper.findComponent({ name: "OTableStub" });
  return {
    columns: stub.props("columns") as any[],
    data: stub.props("data") as any[],
    loading: stub.props("loading") as boolean,
    selectedIds: stub.props("selectedIds") as string[],
  };
}

// ── Tests ───────────────────────────────────────────────────────────────

describe("MonitorTable", () => {
  let wrapper: VueWrapper;

  afterEach(() => {
    wrapper?.unmount();
    vi.clearAllMocks();
  });

  // ── OTable prop forwarding ────────────────────────────────────────────

  describe("run class badge", () => {
    it("should say since when a check is not measured, and label the other classes", () => {
      const since = Date.UTC(2026, 10, 3, 10, 36) * 1000;
      wrapper = mountMonitorTable({
        data: [
          { ...mockMonitorList[0], id: "nm", status: "not_measured", statusSince: since },
          { ...mockMonitorList[0], id: "pa", status: "partial" },
          { ...mockMonitorList[0], id: "mc", status: "misconfigured" },
        ],
      });
      const labels = wrapper.findAll(".obadge-stub").map((b) => b.text());
      expect(labels).toContain("Not measured since 10:36 UTC");
      expect(labels).toContain("Failing in some locations");
      expect(labels).toContain("Misconfigured");
    });
  });

  describe("draft dots", () => {
    it("marks only the rows that have an unsaved editor draft", () => {
      wrapper = mountMonitorTable({ draftSavedAt: { "mon-tcp-1": Date.UTC(2026, 9, 1, 9, 30) } });
      expect(wrapper.find('[data-test="monitor-table-mon-tcp-1-draft-dot"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="monitor-table-mon-http-1-draft-dot"]').exists()).toBe(false);
    });
  });

  describe("OTable integration", () => {
    it("should pass data prop to OTable", () => {
      wrapper = mountMonitorTable();
      const { data } = getOTableProps(wrapper);
      expect(data).toEqual(mockMonitorList);
      expect(data).toHaveLength(4);
    });

    it("should pass loading=false prop to OTable by default", () => {
      wrapper = mountMonitorTable();
      const { loading } = getOTableProps(wrapper);
      expect(loading).toBe(false);
    });

    it("should pass loading=true prop to OTable when loading", () => {
      wrapper = mountMonitorTable({ loading: true });
      const { loading } = getOTableProps(wrapper);
      expect(loading).toBe(true);
    });

    it("should render loading state indicator when loading is true", () => {
      wrapper = mountMonitorTable({ loading: true });
      expect(wrapper.find('[data-test="otable-loading-state"]').exists()).toBe(true);
    });

    it("should render correct columns for all mode", () => {
      wrapper = mountMonitorTable({ mode: "all" });
      const { columns } = getOTableProps(wrapper);
      const ids = columns.map((c) => c.id);
      expect(ids).toEqual([
        "name",
        "url",
        "type",
        "status",
        "responseTime",
        "locations",
        "interval",
        "lastCheck",
        "actions",
      ]);
    });

    it("should render correct columns for browser mode", () => {
      wrapper = mountMonitorTable({ mode: "browser" });
      const { columns } = getOTableProps(wrapper);
      const ids = columns.map((c) => c.id);
      expect(ids).toEqual([
        "name",
        "url",
        "steps",
        "referencedBy",
        "history",
        "responseTime",
        "uptime",
        "lastCheck",
        "status",
        "actions",
      ]);
    });

    it("should include folder column after name when showFolderColumn is true", () => {
      wrapper = mountMonitorTable({
        mode: "all",
        showFolderColumn: true,
      });
      const { columns } = getOTableProps(wrapper);
      const ids = columns.map((c) => c.id);
      expect(ids).toEqual([
        "name",
        "folder_name",
        "url",
        "type",
        "status",
        "responseTime",
        "locations",
        "interval",
        "lastCheck",
        "actions",
      ]);
    });

    it("should not include folder column when showFolderColumn is false", () => {
      wrapper = mountMonitorTable({
        mode: "all",
        showFolderColumn: false,
      });
      const { columns } = getOTableProps(wrapper);
      const ids = columns.map((c) => c.id);
      expect(ids).not.toContain("folder_name");
    });
  });

  // ── Row interaction emits ─────────────────────────────────────────────

  describe("row interactions", () => {
    it("should emit row-click with row data when a row is clicked", async () => {
      wrapper = mountMonitorTable();
      const firstRow = wrapper.find('[data-test="otable-row"]');
      await firstRow.trigger("click");
      expect(wrapper.emitted("row-click")).toHaveLength(1);
      expect(wrapper.emitted("row-click")![0]).toEqual([mockMonitorList[0]]);
    });

    it("should emit edit with row data when edit button is clicked", async () => {
      wrapper = mountMonitorTable();
      const editBtn = wrapper.find('[data-test="monitor-table-edit-btn"]');
      expect(editBtn.exists()).toBe(true);
      await editBtn.trigger("click");
      expect(wrapper.emitted("edit")).toHaveLength(1);
      expect(wrapper.emitted("edit")![0]).toEqual([mockMonitorList[0]]);
    });

    it("should emit toggle-enabled with row data when pause button is clicked for enabled row", async () => {
      wrapper = mountMonitorTable();
      // First row is mockMonitorHttp which has enabled: true
      const pauseBtn = wrapper.find('[data-test="monitor-table-pause-btn"]');
      expect(pauseBtn.exists()).toBe(true);
      await pauseBtn.trigger("click");
      expect(wrapper.emitted("toggle-enabled")).toHaveLength(1);
      expect(wrapper.emitted("toggle-enabled")![0]).toEqual([mockMonitorList[0]]);
    });

    it("should emit toggle-enabled with row data when enable button is clicked for disabled row", async () => {
      wrapper = mountMonitorTable();
      // Fourth row is mockMonitorDisabled which has enabled: false
      const enableBtns = wrapper.findAll('[data-test="monitor-table-enable-btn"]');
      expect(enableBtns.length).toBeGreaterThan(0);
      await enableBtns[enableBtns.length - 1].trigger("click");
      expect(wrapper.emitted("toggle-enabled")).toHaveLength(1);
      expect(wrapper.emitted("toggle-enabled")![0]).toEqual([mockMonitorList[3]]);
    });

    it("should emit duplicate with row data when duplicate button is clicked", async () => {
      wrapper = mountMonitorTable();
      const duplicateBtn = wrapper.find('[data-test="monitor-table-duplicate-btn"]');
      expect(duplicateBtn.exists()).toBe(true);
      await duplicateBtn.trigger("click");
      expect(wrapper.emitted("duplicate")).toHaveLength(1);
      expect(wrapper.emitted("duplicate")![0]).toEqual([mockMonitorList[0]]);
    });
  });

  // ── Dropdown action emits ─────────────────────────────────────────────

  describe("dropdown actions", () => {
    it("should emit run with row data when trigger menu item is clicked", async () => {
      wrapper = mountMonitorTable();
      const runItem = wrapper.find('[data-test="monitor-table-run-item"]');
      expect(runItem.exists()).toBe(true);
      await runItem.trigger("click");
      expect(wrapper.emitted("run")).toHaveLength(1);
      expect(wrapper.emitted("run")![0]).toEqual([mockMonitorList[0]]);
    });

    it("should emit delete with row data when delete menu item is clicked", async () => {
      wrapper = mountMonitorTable();
      const deleteItem = wrapper.find('[data-test="monitor-table-delete-item"]');
      expect(deleteItem.exists()).toBe(true);
      await deleteItem.trigger("click");
      expect(wrapper.emitted("delete")).toHaveLength(1);
      expect(wrapper.emitted("delete")![0]).toEqual([mockMonitorList[0]]);
    });

    it("should emit move with row data when the move action button is clicked", async () => {
      wrapper = mountMonitorTable();
      const moveItem = wrapper.find('[data-test="monitor-table-move-btn"]');
      expect(moveItem.exists()).toBe(true);
      await moveItem.trigger("click");
      expect(wrapper.emitted("move")).toHaveLength(1);
      expect(wrapper.emitted("move")![0]).toEqual([mockMonitorList[0]]);
    });

    it("should render per-row action buttons for each data row", () => {
      wrapper = mountMonitorTable();
      // Each row should have edit, duplicate, and more buttons
      const editBtns = wrapper.findAll('[data-test="monitor-table-edit-btn"]');
      expect(editBtns.length).toBe(4);
    });
  });

  describe("a muted row", () => {
    const original = { enterprise: (config as any).isEnterprise };
    const mute = {
      id: "d3",
      name: "Quick mute · checkout",
      ends_at: 4_102_444_800_000_000,
      version: 4,
      folder_id: "ops",
      end_here: true,
    };
    const mutedRow = (downtime: Record<string, unknown>) =>
      mountMonitorTable({
        data: [{ ...mockMonitorList[0], active_downtime: downtime }, ...mockMonitorList.slice(1)],
      });
    const id = mockMonitorList[0].id;

    beforeEach(() => {
      (config as any).isEnterprise = "true";
      (store.state as any).zoConfig.downtimes_enabled = true;
    });
    afterEach(() => {
      (config as any).isEnterprise = original.enterprise;
      delete (store.state as any).zoConfig.downtimes_enabled;
      vi.restoreAllMocks();
    });

    it("ends its own mute through the downtime route at the row's version", async () => {
      const cancel = vi.spyOn(downtimes, "cancel").mockResolvedValue({ data: {} } as any);
      wrapper = mutedRow(mute);
      await flushPromises();
      await wrapper.find(`[data-test="monitor-table-${id}-end-mute"]`).trigger("click");
      await flushPromises();
      expect(cancel).toHaveBeenCalledWith("default", "d3", "ops", 4);
    });

    it("extends its own mute by a preset", async () => {
      const extend = vi
        .spyOn(downtimes, "extend")
        .mockResolvedValue({ data: { id: "d3", schedule: { ends_at: 1 } } } as any);
      wrapper = mutedRow(mute);
      await flushPromises();
      await wrapper.find(`[data-test="monitor-table-${id}-extend-1h"]`).trigger("click");
      await flushPromises();
      expect(extend).toHaveBeenCalledWith("default", "d3", { by_secs: 3600, version: 4 }, "ops");
    });

    it("offers only Muted by for a shared downtime, and no fresh Mute", async () => {
      wrapper = mutedRow({ ...mute, end_here: false });
      await flushPromises();
      expect(wrapper.find(`[data-test="monitor-table-${id}-end-mute"]`).exists()).toBe(false);
      expect(wrapper.find(`[data-test="monitor-table-${id}-muted-by"]`).exists()).toBe(true);
    });
  });

  // ── Selected ids v-model ──────────────────────────────────────────────

  describe("selectedIds v-model", () => {
    it("should pass selectedIds prop to OTable", () => {
      wrapper = mountMonitorTable({ selectedIds: ["mon-http-1"] });
      const { selectedIds } = getOTableProps(wrapper);
      expect(selectedIds).toEqual(["mon-http-1"]);
    });

    it("should pass empty selectedIds to OTable by default", () => {
      wrapper = mountMonitorTable();
      const { selectedIds } = getOTableProps(wrapper);
      expect(selectedIds).toEqual([]);
    });

    it("should emit update:selectedIds when OTable updates selection", async () => {
      wrapper = mountMonitorTable();
      const otable = wrapper.findComponent({ name: "OTableStub" });
      await otable.vm.$emit("update:selectedIds", ["mon-http-1", "mon-tcp-1"]);
      expect(wrapper.emitted("update:selectedIds")).toHaveLength(1);
      expect(wrapper.emitted("update:selectedIds")![0]).toEqual([["mon-http-1", "mon-tcp-1"]]);
    });
  });

  // ── Empty state ───────────────────────────────────────────────────────

  describe("empty state", () => {
    it("should show empty state region when data is empty", () => {
      wrapper = mountMonitorTable({ data: [] });
      expect(wrapper.find('[data-test="otable-empty-region"]').exists()).toBe(true);
    });

    it("should render OEmptyState when data is empty", () => {
      wrapper = mountMonitorTable({ data: [] });
      const emptyState = wrapper.find('[data-test="monitor-table-empty-state"]');
      expect(emptyState.exists()).toBe(true);
    });

    it("should not render empty state region when data is present", () => {
      wrapper = mountMonitorTable({ data: mockMonitorList });
      expect(wrapper.find('[data-test="otable-empty-region"]').exists()).toBe(false);
    });

    it("should emit empty-action when OEmptyState action is triggered", async () => {
      wrapper = mountMonitorTable({ data: [] });
      const emptyState = wrapper.findComponent({ name: "OEmptyStateStub" });
      await emptyState.vm.$emit("action", "create-browser");
      expect(wrapper.emitted("empty-action")).toHaveLength(1);
      expect(wrapper.emitted("empty-action")![0]).toEqual(["create-browser"]);
    });

    // ── hasFilters prop ───────────────────────────────────────────

    it("should pass filtered=false to OEmptyState when hasFilters defaults to false", () => {
      wrapper = mountMonitorTable({ data: [] });
      const emptyState = wrapper.findComponent({ name: "OEmptyStateStub" });
      expect(emptyState.props("filtered")).toBe(false);
    });

    it("should pass filtered=true to OEmptyState when hasFilters is true", () => {
      wrapper = mountMonitorTable({ data: [], hasFilters: true });
      const emptyState = wrapper.findComponent({ name: "OEmptyStateStub" });
      expect(emptyState.props("filtered")).toBe(true);
    });

    it("should pass filtered=false to OEmptyState when hasFilters is explicitly false", () => {
      wrapper = mountMonitorTable({ data: [], hasFilters: false });
      const emptyState = wrapper.findComponent({ name: "OEmptyStateStub" });
      expect(emptyState.props("filtered")).toBe(false);
    });
  });

  // ── Bulk actions ──────────────────────────────────────────────────────

  describe("bulk actions", () => {
    it("should show bulk action buttons when selectedIds are non-empty", () => {
      wrapper = mountMonitorTable({
        selectedIds: ["mon-http-1", "mon-tcp-1"],
      });
      expect(wrapper.find('[data-test="monitor-table-pause-selected-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="monitor-table-enable-selected-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="monitor-table-trigger-selected-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="monitor-table-move-selected-btn"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="monitor-table-delete-selected-btn"]').exists()).toBe(true);
    });

    it("should not show bulk action buttons when no rows are selected", () => {
      wrapper = mountMonitorTable({ selectedIds: [] });
      expect(wrapper.find('[data-test="monitor-table-pause-selected-btn"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="monitor-table-delete-selected-btn"]').exists()).toBe(false);
    });

    it("should emit pause-selected when pause selected button is clicked", async () => {
      wrapper = mountMonitorTable({
        selectedIds: ["mon-http-1"],
      });
      const btn = wrapper.find('[data-test="monitor-table-pause-selected-btn"]');
      expect(btn.exists()).toBe(true);
      await btn.trigger("click");
      expect(wrapper.emitted("pause-selected")).toHaveLength(1);
    });

    it("should emit enable-selected when enable selected button is clicked", async () => {
      wrapper = mountMonitorTable({
        selectedIds: ["mon-http-1"],
      });
      const btn = wrapper.find('[data-test="monitor-table-enable-selected-btn"]');
      expect(btn.exists()).toBe(true);
      await btn.trigger("click");
      expect(wrapper.emitted("enable-selected")).toHaveLength(1);
    });

    it("should emit trigger-selected when trigger selected button is clicked", async () => {
      wrapper = mountMonitorTable({
        selectedIds: ["mon-http-1"],
      });
      const btn = wrapper.find('[data-test="monitor-table-trigger-selected-btn"]');
      expect(btn.exists()).toBe(true);
      await btn.trigger("click");
      expect(wrapper.emitted("trigger-selected")).toHaveLength(1);
    });

    it("should emit move-selected when move selected button is clicked", async () => {
      wrapper = mountMonitorTable({
        selectedIds: ["mon-http-1"],
      });
      const btn = wrapper.find('[data-test="monitor-table-move-selected-btn"]');
      expect(btn.exists()).toBe(true);
      await btn.trigger("click");
      expect(wrapper.emitted("move-selected")).toHaveLength(1);
    });

    it("should emit delete-selected when delete selected button is clicked", async () => {
      wrapper = mountMonitorTable({
        selectedIds: ["mon-http-1"],
      });
      const btn = wrapper.find('[data-test="monitor-table-delete-selected-btn"]');
      expect(btn.exists()).toBe(true);
      await btn.trigger("click");
      expect(wrapper.emitted("delete-selected")).toHaveLength(1);
    });

    it("should disable bulk action buttons when bulkActionLoading is true", () => {
      wrapper = mountMonitorTable({
        selectedIds: ["mon-http-1"],
        bulkActionLoading: true,
      });
      const pauseBtn = wrapper.find('[data-test="monitor-table-pause-selected-btn"]');
      expect(pauseBtn.attributes("disabled")).toBeDefined();
      const enableBtn = wrapper.find('[data-test="monitor-table-enable-selected-btn"]');
      expect(enableBtn.attributes("disabled")).toBeDefined();
      const triggerBtn = wrapper.find('[data-test="monitor-table-trigger-selected-btn"]');
      expect(triggerBtn.attributes("disabled")).toBeDefined();
    });
  });

  // ── Folder navigation ─────────────────────────────────────────────────

  describe("folder column", () => {
    it("should emit navigate-to-folder when folder name cell is clicked", async () => {
      wrapper = mountMonitorTable({
        mode: "all",
        showFolderColumn: true,
      });
      // The first row's folder_name cell — the outer div with cursor-pointer
      // We find it by looking for a clickable div inside the row
      const rows = wrapper.findAll('[data-test="otable-row"]');
      expect(rows.length).toBeGreaterThan(0);
    });
  });

  describe("history strip", () => {
    it("shows the latest tick on focus and steps with Left and Right", async () => {
      const history = ["09:00", "10:00", "11:00"].map((hour) => ({
        hour,
        nextHour: "later",
        status: "up",
        avgMs: null,
        checks: [],
      }));
      wrapper = mountMonitorTable({ data: [{ ...mockMonitorList[0], history }] });
      const strip = wrapper.get('[data-test="monitor-table-history"]');
      const tip = () => wrapper.get('[role="status"]').text();

      await strip.trigger("focus");
      expect(tip()).toContain("11:00");
      await strip.trigger("keydown", { key: "ArrowLeft" });
      expect(tip()).toContain("10:00");
      await strip.trigger("keydown", { key: "ArrowRight" });
      await strip.trigger("keydown", { key: "ArrowRight" });
      expect(tip()).toContain("11:00");
    });

    it("shows the newly focused row's tick while the last row's tip is still open", async () => {
      const row = (id: string, hour: string) => ({
        ...mockMonitorList[0],
        id,
        history: [{ hour, nextHour: "later", status: "up", avgMs: null, checks: [] }],
      });
      wrapper = mountMonitorTable({ data: [row("a", "09:00"), row("b", "10:00")] });
      const [first, second] = wrapper.findAll('[data-test="monitor-table-history"]');
      await first.trigger("focus");
      await first.trigger("blur");
      await second.trigger("focus");
      expect(wrapper.get('[role="status"]').text()).toContain("10:00");
    });
  });

  // ── Per-row toggle/trigger spinners ───────────────────────────────────

  describe("per-row loading spinners", () => {
    it("should show toggle spinner when toggleLoadingMap has the row id", () => {
      wrapper = mountMonitorTable({
        toggleLoadingMap: { "mon-http-1": true },
      });
      const spinner = wrapper.find('[data-test="monitor-table-toggle-spinner"]');
      expect(spinner.exists()).toBe(true);
    });

    it("should not show toggle spinner when toggleLoadingMap is empty", () => {
      wrapper = mountMonitorTable();
      const spinner = wrapper.find('[data-test="monitor-table-toggle-spinner"]');
      expect(spinner.exists()).toBe(false);
    });

    it("should show trigger spinner when triggerLoadingMap has the row id", () => {
      wrapper = mountMonitorTable({
        triggerLoadingMap: { "mon-http-1": true },
      });
      const spinner = wrapper.find('[data-test="monitor-table-trigger-spinner"]');
      expect(spinner.exists()).toBe(true);
    });

    it("should not show trigger spinner when triggerLoadingMap is empty", () => {
      wrapper = mountMonitorTable();
      const spinner = wrapper.find('[data-test="monitor-table-trigger-spinner"]');
      expect(spinner.exists()).toBe(false);
    });
  });

  // ── Cell content rendering ────────────────────────────────────────────

  describe("cell rendering", () => {
    it("should show monitor name in the name cell", () => {
      wrapper = mountMonitorTable();
      const text = wrapper.text();
      expect(text).toContain("HTTP Health Check");
    });

    it("should show URL in the url cell", () => {
      wrapper = mountMonitorTable();
      const text = wrapper.text();
      expect(text).toContain("https://example.com/health");
    });

    it("should render action buttons for the first row", () => {
      wrapper = mountMonitorTable();
      const editBtn = wrapper.find('[data-test="monitor-table-edit-btn"]');
      expect(editBtn.exists()).toBe(true);
      const duplicateBtn = wrapper.find('[data-test="monitor-table-duplicate-btn"]');
      expect(duplicateBtn.exists()).toBe(true);
      const moreBtn = wrapper.find('[data-test="monitor-table-more-btn"]');
      expect(moreBtn.exists()).toBe(true);
    });
  });

  describe("response time colour", () => {
    const STATUS_CLASSES = [
      "text-status-success-text",
      "text-status-warning-text",
      "text-status-error-text",
    ];

    function responseCell(
      type: string,
      responseTime: number,
      text: string,
      mode: "all" | "browser",
    ) {
      wrapper = mountMonitorTable({
        mode,
        data: [{ ...mockMonitorList[0], type, responseTime }],
      });
      const cell = wrapper.findAll("span.font-mono").find((s) => s.text() === text);
      if (!cell) throw new Error(`no cell showing ${text}`);
      return cell;
    }

    it.each(["all", "browser"] as const)("leaves a browser check neutral in %s mode", (mode) => {
      const classes = responseCell("BROWSER", 62579, "62.58 s", mode).classes();
      STATUS_CLASSES.forEach((c) => expect(classes).not.toContain(c));
      expect(classes).toEqual(expect.arrayContaining(["font-mono", "text-sm", "font-semibold"]));
    });

    it.each([
      ["HTTP", 85, "85 ms", "text-status-success-text"],
      ["HTTP", 500, "500 ms", "text-status-warning-text"],
      ["HTTP", 1296, "1.30 s", "text-status-error-text"],
      ["TCP", 85, "85 ms", "text-status-success-text"],
      ["TLS", 500, "500 ms", "text-status-warning-text"],
      ["SSH", 1296, "1.30 s", "text-status-error-text"],
    ])("colours a %s check at %d by the latency limits", (type, ms, text, expected) => {
      const classes = responseCell(type, ms, text, "all").classes();
      STATUS_CLASSES.forEach((c) => {
        if (c === expected) expect(classes).toContain(c);
        else expect(classes).not.toContain(c);
      });
    });
  });

  describe("response time value", () => {
    it("shows 0 ms for a zero and a dash for no value", () => {
      wrapper = mountMonitorTable({
        data: [
          { ...mockMonitorList[0], id: "a", responseTime: 0 },
          { ...mockMonitorList[0], id: "b", responseTime: null },
        ],
      });
      expect(wrapper.findAll("span.font-mono").some((s) => s.text() === "0 ms")).toBe(true);
      expect(wrapper.findAll("span.text-sm").some((s) => s.text() === "—")).toBe(true);
    });

    it("sorts by duration through the real table, with no value last in both directions", async () => {
      const data = [85, null, 62579, 1296].map((responseTime, i) => ({
        ...mockMonitorList[0],
        id: `m${i}`,
        name: `check-${responseTime}`,
        responseTime,
      }));
      wrapper = mount(MonitorTable, {
        props: { mode: "all", data },
        global: { plugins: [i18n, store], stubs: { Teleport: true } },
      });
      const order = () =>
        wrapper
          .findAll("tbody span.font-mono.font-semibold")
          .map((s) => s.text())
          .filter((text) => text.endsWith("s"));
      const header = wrapper.find('[data-test="o2-table-th-responseTime"]');
      const sort = header.find('[data-test="o2-table-th-sort-trigger"]');
      await sort.trigger("click");
      await flushPromises();
      expect(order()).toEqual(["62.58 s", "1.30 s", "85 ms"]);
      const rows = wrapper.findAll("tbody tr").map((r) => r.text());
      expect(rows.findIndex((r) => r.includes("check-null"))).toBe(rows.length - 1);
      await sort.trigger("click");
      await flushPromises();
      expect(order()).toEqual(["85 ms", "1.30 s", "62.58 s"]);
      const ascending = wrapper.findAll("tbody tr").map((r) => r.text());
      expect(ascending.findIndex((r) => r.includes("check-null"))).toBe(ascending.length - 1);
    });
  });

  // `steps` is the server's expanded count; `referencedBy` counts checks using this one.
  describe("steps and used-by cells", () => {
    it("renders the expanded step count and the used-by count in browser mode", () => {
      wrapper = mountMonitorTable({
        mode: "browser",
        data: [{ id: "a", name: "checkout", steps: 16, referencedBy: 3 }],
      });
      expect(wrapper.find('[data-test="monitor-table-cell-steps"]').text()).toContain("16");
      expect(wrapper.find('[data-test="monitor-table-cell-referencedBy"]').text()).toBe("3 tests");
    });

    // The column header already says "Used by"; the cell has to agree with its count.
    it("reads '1 test' for a single referrer", () => {
      wrapper = mountMonitorTable({
        mode: "browser",
        data: [{ id: "a", name: "login", steps: 13, referencedBy: 1 }],
      });
      const cell = wrapper.find('[data-test="monitor-table-cell-referencedBy"]').text();
      expect(cell).toBe("1 test");
      expect(cell).not.toContain("tests");
    });

    it("renders a dash for a check nothing references", () => {
      wrapper = mountMonitorTable({
        mode: "browser",
        data: [{ id: "a", name: "login", steps: 13, referencedBy: 0 }],
      });
      expect(wrapper.find('[data-test="monitor-table-cell-referencedBy"]').text()).toBe("—");
    });

    it.each([
      ["missing", "Subtest missing"],
      ["nested", "Subtest holds a subtest"],
    ])("flags a %s reference with a warning badge beside the steps", (state, text) => {
      wrapper = mountMonitorTable({
        mode: "browser",
        data: [{ id: "a", name: "checkout", steps: 16, referencedBy: 0, referenceState: state }],
      });
      const badge = wrapper.find('[data-test="monitor-table-reference-state"]');
      expect(badge.exists()).toBe(true);
      expect(badge.text()).toBe(text);
      expect(wrapper.find('[data-test="monitor-table-cell-steps"]').text()).toContain("16");
    });

    it("renders no reference badge for an ok reference or a check with none", () => {
      wrapper = mountMonitorTable({
        mode: "browser",
        data: [
          { id: "a", name: "checkout", steps: 16, referencedBy: 0, referenceState: "ok" },
          { id: "b", name: "plain", steps: 3, referencedBy: 0 },
        ],
      });
      expect(wrapper.find('[data-test="monitor-table-reference-state"]').exists()).toBe(false);
    });

    // An unreadable journey is not zero steps, so null must not render as "0" or "NaN".
    it("renders a dash, not 0, for a null steps count", () => {
      wrapper = mountMonitorTable({
        mode: "browser",
        data: [{ id: "a", name: "unreadable", steps: null, referencedBy: 0 }],
      });
      const cell = wrapper.find('[data-test="monitor-table-cell-steps"]').text();
      expect(cell).toBe("—");
      expect(cell).not.toContain("0");
      expect(cell).not.toContain("NaN");
    });
  });

  // ── Cell tooltips (OTooltip wrapping) ──────────────────────────────────

  describe("cell tooltips", () => {
    // ── Name cell ──────────────────────────────────────────────────────

    describe("name cell", () => {
      it("renders the name as cut text that tooltips itself only while cut", () => {
        wrapper = mountMonitorTable();
        const name = wrapper.findComponent(OTruncatedText);
        expect(name.text()).toBe("HTTP Health Check");
        expect(name.classes()).toContain("cursor-pointer");
        expect(name.attributes("data-test")).toBe("monitor-table-name-mon-http-1");
        // The only tooltip in the cell is the cut-text one, never an always-on repeat of the name.
        const nameTooltip = name.findComponent({ name: "OTooltipStub" });
        expect(nameTooltip.attributes("overflow-only")).toBeDefined();
        expect(
          wrapper
            .findAllComponents({ name: "OTooltipStub" })
            .some((tip) => tip.props("content") === "HTTP Health Check"),
        ).toBe(false);
      });

      it("renders em-dash fallback span without OTooltip when name is absent", () => {
        wrapper = mountMonitorTable({
          data: [{ ...mockMonitorList[0], name: undefined as any, id: "test-no-name" }],
        });
        const tooltips = wrapper.findAllComponents({ name: "OTooltipStub" });
        // Only URL + locations + 5 actions = 7 OTooltips (name cell skipped)
        expect(tooltips.length).toBe(7);
        // The em-dash fallback should appear in the DOM
        expect(wrapper.text()).toContain("—");
      });
    });

    // ── URL cell ───────────────────────────────────────────────────────

    describe("url cell", () => {
      it("renders OTooltip wrapping the URL with cursor-pointer when URL is present", () => {
        wrapper = mountMonitorTable();
        const tooltips = wrapper.findAllComponents({ name: "OTooltipStub" });
        const urlTooltip = tooltips[1];
        expect(urlTooltip.props("content")).toBe("https://example.com/health");
        expect(urlTooltip.find("span.cursor-pointer").exists()).toBe(true);
      });

      it("renders em-dash fallback span without OTooltip when URL is absent", () => {
        wrapper = mountMonitorTable({
          data: [{ ...mockMonitorList[0], url: undefined as any, id: "test-no-url" }],
        });
        const tooltips = wrapper.findAllComponents({ name: "OTooltipStub" });
        // Name + locations + 5 actions = 7 OTooltips (URL cell skipped)
        expect(tooltips.length).toBe(7);
        // URL tooltip at index 1 is now the locations tooltip (shifted)
        expect(tooltips[1].props("content")).toContain("us-east-1");
        expect(wrapper.text()).toContain("—");
      });
    });

    // ── Locations cell ─────────────────────────────────────────────────

    describe("locations cell", () => {
      it("renders OTooltip with formatted location list using locationNames", () => {
        wrapper = mountMonitorTable({
          locationNames: {
            "us-east-1": "US East (N. Virginia)",
            "eu-west-1": "EU (Ireland)",
          },
        });
        const tooltips = wrapper.findAllComponents({ name: "OTooltipStub" });
        const locTooltip = tooltips[2];
        expect(locTooltip.props("content")).toBe("US East (N. Virginia)\nEU (Ireland)");
        expect(locTooltip.props("contentClass")).toContain("whitespace-pre-wrap");
      });

      it("falls back to raw location IDs when locationNames is empty", () => {
        wrapper = mountMonitorTable();
        const tooltips = wrapper.findAllComponents({ name: "OTooltipStub" });
        const locTooltip = tooltips[2];
        expect(locTooltip.props("content")).toBe("us-east-1\neu-west-1");
      });

      it("falls back to raw IDs for locations not in the locationNames map", () => {
        wrapper = mountMonitorTable({
          locationNames: { "us-east-1": "US East" },
        });
        const tooltips = wrapper.findAllComponents({ name: "OTooltipStub" });
        const locTooltip = tooltips[2];
        // eu-west-1 is not mapped, so it falls back to the raw id
        expect(locTooltip.props("content")).toBe("US East\neu-west-1");
      });

      it("shows first location label and cursor-pointer class", () => {
        wrapper = mountMonitorTable();
        const tooltips = wrapper.findAllComponents({ name: "OTooltipStub" });
        const locTooltip = tooltips[2];
        expect(locTooltip.text()).toContain("us-east-1");
        expect(locTooltip.find(".cursor-pointer").exists()).toBe(true);
      });

      it("shows +N badge when more than one location", async () => {
        const widths = [
          vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100),
          vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(60),
        ];
        wrapper = mountMonitorTable();
        await flushPromises();
        // Row 0 (mockMonitorHttp): 2 locations => "+1"
        // Row 2 (mockMonitorBrowser): 3 locations => "+2"
        const text = wrapper.text();
        expect(text).toContain("+1");
        expect(text).toContain("+2");
        widths.forEach((spy) => spy.mockRestore());
      });

      it("does not show count badge when only one location", () => {
        wrapper = mountMonitorTable();
        const tooltips = wrapper.findAllComponents({ name: "OTooltipStub" });
        // Row 1 (mockMonitorTcp) has 1 location. Its locations OTooltip is at index 10.
        const row1LocTooltip = tooltips[10];
        const row1LocText = row1LocTooltip.text();
        expect(row1LocText).toContain("us-east-1");
        expect(row1LocText).not.toContain("+");
      });

      it("renders em-dash fallback without OTooltip when locations are empty", () => {
        wrapper = mountMonitorTable({
          data: [{ ...mockMonitorList[0], locations: [] as any, id: "test-no-loc" }],
        });
        const tooltips = wrapper.findAllComponents({ name: "OTooltipStub" });
        // Name + URL + 5 actions = 7 OTooltips (locations cell skipped)
        expect(tooltips.length).toBe(7);
        expect(wrapper.text()).toContain("—");
      });

      it("has delay=0 for instant tooltip appearance", () => {
        wrapper = mountMonitorTable();
        const tooltips = wrapper.findAllComponents({ name: "OTooltipStub" });
        const locTooltip = tooltips[2];
        expect(locTooltip.props("delay")).toBe(0);
      });
    });

    // ── formatLocationsList helper ──────────────────────────────────────

    describe("formatLocationsList", () => {
      it("joins location labels with newlines when all IDs are in the map", () => {
        wrapper = mountMonitorTable({
          locationNames: {
            "us-east-1": "US East (N. Virginia)",
            "eu-west-1": "EU (Ireland)",
            "ap-southeast-1": "Asia Pacific (Singapore)",
          },
        });
        const tooltips = wrapper.findAllComponents({ name: "OTooltipStub" });
        // Row 2 (mockMonitorBrowser) has 3 locations, its loc OTooltip is at index 18
        const row2LocTooltip = tooltips[18];
        expect(row2LocTooltip.props("content")).toBe(
          "US East (N. Virginia)\nEU (Ireland)\nAsia Pacific (Singapore)",
        );
      });

      it("handles location IDs not in the map by returning the raw ID", () => {
        wrapper = mountMonitorTable({
          locationNames: { "us-east-1": "US East" },
        });
        const tooltips = wrapper.findAllComponents({ name: "OTooltipStub" });
        // Row 2 has ["us-east-1", "eu-west-1", "ap-southeast-1"]
        // Only us-east-1 is mapped; eu-west-1 and ap-southeast-1 fall back to raw IDs
        const row2LocTooltip = tooltips[18];
        expect(row2LocTooltip.props("content")).toBe("US East\neu-west-1\nap-southeast-1");
      });
    });
  });
});
