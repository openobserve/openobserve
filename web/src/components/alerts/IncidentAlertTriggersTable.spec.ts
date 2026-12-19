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

import { describe, it, expect, afterEach, vi } from "vitest";
import { mount, flushPromises, VueWrapper } from "@vue/test-utils";
import { nextTick } from "vue";
import { createStore } from "vuex";
import IncidentAlertTriggersTable from "./IncidentAlertTriggersTable.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import { relativeTimeText } from "@/lib/core/Table/cells/relativeTime";
import incidentsService from "@/services/incidents";

vi.mock("@/services/incidents", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getExternalAlertPayload: vi.fn(),
    },
  });
});

// ---------------------------------------------------------------------------
// Helpers & factories
// ---------------------------------------------------------------------------

function makeAlert(overrides: Record<string, any> = {}) {
  return {
    incident_id: "incident-1",
    alert_id: "alert-1",
    alert_name: "High CPU Alert",
    alert_fired_at: 1700000000000000,
    correlation_reason: "service_discovery",
    created_at: 1700000000000000,
    ...overrides,
  };
}

function makeAlerts(count = 3, overrides: Record<string, any> = {}) {
  return Array.from({ length: count }, (_, i) =>
    makeAlert({
      alert_id: `alert-${i + 1}`,
      alert_name: `Alert ${i + 1}`,
      created_at: 1700000000000000 + i,
      ...overrides,
    }),
  );
}

// No local i18n: setupTests.ts installs the real en-US messages globally.
function mountComp(props: Record<string, any> = {}, timezone?: string) {
  const store = createStore({
    state: { selectedOrganization: { identifier: "myorg" }, timezone },
  });
  return mount(IncidentAlertTriggersTable, {
    props: {
      triggers: makeAlerts(3),
      isDarkMode: false,
      ...props,
    },
    global: {
      plugins: [store],
      stubs: {
        OTable: {
          template: `
            <div data-test="triggers-qtable">
              <template v-if="data && data.length === 0">
                <slot name="empty" />
              </template>
              <table v-else>
                <button data-test="stub-next-page" @click="page++; $emit('pagination-change', { page: page + 1, size: 20 })" />
                <thead><tr><th>Alert Name</th><th>Source</th><th>Labels</th><th>Fired At</th><th>Reason</th><th>Actions</th></tr></thead>
                <tbody>
                  <tr v-for="(row, idx) in data.slice(page * 20, page * 20 + 20)" :key="idx" @click="$emit('row-click', row)">
                    <td><slot :name="'cell-alert_name'" :row="row" /></td>
                    <td><slot :name="'cell-detected_source'" :row="row" /></td>
                    <td><slot :name="'cell-labels'" :row="row" /></td>
                    <td><slot :name="'cell-alert_fired_at'" :row="row" /></td>
                    <td><slot :name="'cell-correlation_reason'" :row="row" /></td>
                    <td><slot :name="'cell-actions'" :row="row" /></td>
                  </tr>
                </tbody>
              </table>
            </div>
          `,
          props: ["data", "columns", "rowKey", "rowClass", "pagination", "pageSize"],
          emits: ["row-click", "pagination-change"],
          data: () => ({ page: 0 }),
        },
        OBadge: {
          template: '<span data-test="correlation-reason-badge"><slot /></span>',
          props: ["variant"],
        },
        OTooltip: {
          template: '<span data-test="o-tooltip" :data-content="content" />',
          props: ["content"],
        },
        ODialog: {
          template: `<div data-test="trigger-payload-dialog"><slot v-if="open" /></div>`,
          props: ["open"],
          emits: ["update:open"],
        },
      },
    },
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("IncidentAlertTriggersTable", () => {
  let wrapper: VueWrapper;

  afterEach(() => wrapper?.unmount());

  describe("renders with minimum props", () => {
    it("renders the root container", () => {
      wrapper = mountComp();
      expect(wrapper.find('[data-test="alert-triggers-table"]').exists()).toBe(true);
    });

    it("renders the OTable stub", () => {
      wrapper = mountComp();
      expect(wrapper.find('[data-test="triggers-qtable"]').exists()).toBe(true);
    });
  });

  describe("empty state", () => {
    it("shows empty message when triggers is empty", () => {
      wrapper = mountComp({ triggers: [] });
      expect(wrapper.find('[data-test="no-triggers-message"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="no-triggers-message"]').text()).toContain(
        "No triggers loaded",
      );
    });

    it("does not show empty message when triggers are present", () => {
      wrapper = mountComp({ triggers: makeAlerts(2) });
      expect(wrapper.find('[data-test="no-triggers-message"]').exists()).toBe(false);
    });
  });

  describe("alert name column", () => {
    it("renders alert name text for each row", () => {
      wrapper = mountComp({ triggers: makeAlerts(2) });
      const names = wrapper.findAll('[data-test="alert-name-text"]');
      expect(names.length).toBe(2);
      expect(names[0].text()).toBe("Alert 1");
      expect(names[1].text()).toBe("Alert 2");
    });

    it("renders alert name for a single trigger", () => {
      wrapper = mountComp({ triggers: [makeAlert({ alert_name: "My Alert" })] });
      expect(wrapper.find('[data-test="alert-name-text"]').text()).toBe("My Alert");
    });
  });

  describe("timestamp column", () => {
    it.each([
      ["a firing", 1700000000000000, false],
      ["zero", 0, true],
      ["null", null, true],
    ])("renders Fired At as the list's time cell in the picked zone: %s", (_c, firedAt, empty) => {
      wrapper = mountComp(
        { triggers: [makeAlert({ alert_fired_at: firedAt })] },
        "America/New_York",
      );
      const cell = wrapper.findComponent(OTimeCell);
      expect(cell.props()).toMatchObject({ timezone: "America/New_York", mode: "relative" });
      expect(wrapper.find('[data-test="fired-at-timestamp"]').text() === "—").toBe(empty);
    });

    it("keeps the Fired At age current while the table stays open", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-11-17T12:00:00Z"));
        const firedMs = Date.now() - 2 * 60_000;
        wrapper = mountComp({ triggers: [makeAlert({ alert_fired_at: firedMs * 1000 })] });
        vi.advanceTimersByTime(10 * 60_000);
        await nextTick();
        expect(wrapper.find('[data-test="fired-at-timestamp"]').text()).toBe(
          relativeTimeText(firedMs, Date.now()),
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("correlation reason badge", () => {
    it("shows Service Discovery label for service_discovery reason", () => {
      wrapper = mountComp({ triggers: [makeAlert({ correlation_reason: "service_discovery" })] });
      expect(wrapper.find('[data-test="correlation-reason-badge"]').text()).toBe(
        "Service Discovery",
      );
    });

    it("shows Primary Match label for primary_match reason", () => {
      wrapper = mountComp({ triggers: [makeAlert({ correlation_reason: "primary_match" })] });
      expect(wrapper.find('[data-test="correlation-reason-badge"]').text()).toContain(
        "Primary Match",
      );
    });

    it("shows Secondary Match label for secondary_match reason", () => {
      wrapper = mountComp({ triggers: [makeAlert({ correlation_reason: "secondary_match" })] });
      expect(wrapper.find('[data-test="correlation-reason-badge"]').text()).toContain(
        "Secondary Match",
      );
    });

    it("shows Alert ID label for alert_id reason", () => {
      wrapper = mountComp({ triggers: [makeAlert({ correlation_reason: "alert_id" })] });
      expect(wrapper.find('[data-test="correlation-reason-badge"]').text()).toContain("Alert ID");
    });

    it("humanises an unknown correlation reason", () => {
      wrapper = mountComp({ triggers: [makeAlert({ correlation_reason: "unknown_reason" })] });
      expect(wrapper.find('[data-test="correlation-reason-badge"]').text()).toBe("Unknown Reason");
    });
  });

  describe("row identity and selection", () => {
    it("keys rows by alert and firing, so one evaluation's firings stay distinct", () => {
      wrapper = mountComp({
        triggers: [makeAlert({ alert_id: "a" }), makeAlert({ alert_id: "b" })],
      });
      const vm = wrapper.vm as any;
      const ids = vm.triggers.map(vm.rowId);
      expect(new Set(ids).size).toBe(2);
    });

    it("highlights only the selected firing, not every firing of its alert", () => {
      wrapper = mountComp({ selectedRowId: "alert-2:200" });
      const rowClass = (wrapper.vm as any).selectedRowClass;
      expect(rowClass(makeAlert({ alert_id: "alert-2", created_at: 200 }))).toContain(
        "bg-table-row-selected-bg",
      );
      expect(rowClass(makeAlert({ alert_id: "alert-2", created_at: 100 }))).toBe("");
      expect(rowClass(makeAlert({ alert_id: "alert-1", created_at: 200 }))).toBe("");
    });
  });

  describe("row click handling", () => {
    it("emits row-click with the alert id and fire time on row click", async () => {
      wrapper = mountComp({ triggers: makeAlerts(2) });
      const rows = wrapper.findAll("tbody tr");
      await rows[0].trigger("click");
      await flushPromises();
      expect(wrapper.emitted("row-click")).toBeTruthy();
      expect(wrapper.emitted("row-click")?.[0]).toEqual([
        "alert-1",
        1700000000000000,
        "alert-1:1700000000000000",
      ]);
    });

    it("emits the alert id for the second row", async () => {
      wrapper = mountComp({ triggers: makeAlerts(3) });
      const rows = wrapper.findAll("tbody tr");
      await rows[1].trigger("click");
      await flushPromises();
      expect(wrapper.emitted("row-click")?.[0]).toEqual([
        "alert-2",
        1700000000000000,
        "alert-2:1700000000000001",
      ]);
    });

    it("handles multiple row clicks and accumulates emissions", async () => {
      wrapper = mountComp({ triggers: makeAlerts(3) });
      const rows = wrapper.findAll("tbody tr");
      await rows[0].trigger("click");
      await rows[2].trigger("click");
      await flushPromises();
      expect(wrapper.emitted("row-click")?.length).toBe(2);
      expect(wrapper.emitted("row-click")?.[0]?.[0]).toBe("alert-1");
      expect(wrapper.emitted("row-click")?.[1]?.[0]).toBe("alert-3");
    });
  });

  describe("isDarkMode prop branches", () => {
    it("renders without error in dark mode", () => {
      wrapper = mountComp({ isDarkMode: true, triggers: [] });
      expect(wrapper.find('[data-test="no-triggers-message"]').exists()).toBe(true);
    });

    it("renders without error in light mode", () => {
      wrapper = mountComp({ isDarkMode: false, triggers: [] });
      expect(wrapper.find('[data-test="no-triggers-message"]').exists()).toBe(true);
    });
  });

  describe("edge cases", () => {
    it("handles very long alert names", () => {
      const longName = "X".repeat(300);
      wrapper = mountComp({ triggers: [makeAlert({ alert_name: longName })] });
      expect(wrapper.find('[data-test="alert-name-text"]').text()).toBe(longName);
    });

    it("handles special characters in alert names", () => {
      const name = `Alert <script>alert('x')</script>`;
      wrapper = mountComp({ triggers: [makeAlert({ alert_name: name })] });
      expect(wrapper.find('[data-test="alert-name-text"]').text()).toBe(name);
    });
  });

  describe("external source detail (source_url/labels/detected_source)", () => {
    it("shows a source badge for external triggers", () => {
      wrapper = mountComp({
        triggers: [makeAlert({ alert_kind: "external", detected_source: "grafana" })],
      });
      expect(wrapper.find('[data-test="trigger-source-badge"]').text()).toBe("grafana");
    });

    it("shows a dash for internal triggers with no detected_source", () => {
      wrapper = mountComp({ triggers: [makeAlert({ alert_kind: "internal" })] });
      expect(wrapper.find('[data-test="trigger-source-badge"]').exists()).toBe(false);
    });

    it("an AutoObserve trigger names its source", () => {
      wrapper = mountComp({
        triggers: [
          makeAlert({ alert_kind: "autoobserve", created_at: 1 }),
          makeAlert({ alert_kind: "internal", created_at: 2 }),
          makeAlert({ alert_kind: "external", detected_source: "grafana", created_at: 3 }),
        ],
      });
      const cells = wrapper.findAll("tbody tr").map((row) => row.findAll("td")[1]);
      expect(cells[0].find('[data-test="trigger-source-autoobserve"]').text()).toBe("AutoObserve");
      expect(cells[1].text()).toBe("—");
      expect(cells[2].find('[data-test="trigger-source-badge"]').text()).toBe("grafana");
      expect(cells[0].find('[data-test="trigger-source-badge"]').exists()).toBe(false);
    });

    it("renders every label of a row as a chip, sorted by key", () => {
      wrapper = mountComp({
        triggers: [
          makeAlert({
            alert_kind: "external",
            labels: { service: "checkout-api", region: "us-east", pod: "api-1", zone: "a" },
          }),
          makeAlert({ alert_kind: "external", labels: { env: "prod" } }),
        ],
      });
      const chips = wrapper.findAll('[data-test="trigger-label-chip"]');
      expect(chips.map((c) => c.text())).toEqual([
        "pod: api-1",
        "region: us-east",
        "service: checkout-api",
        "zone: a",
        "env: prod",
      ]);
    });

    it("fits the labels of rows a page change brings in", async () => {
      const spies = [
        vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(220),
        vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100),
      ];
      try {
        const labels = { a: "1", b: "2", c: "3", d: "4" };
        wrapper = mountComp({ triggers: makeAlerts(25, { alert_kind: "external", labels }) });
        await flushPromises();
        expect(wrapper.findAll('[data-test="trigger-label-more"]')).toHaveLength(20);
        await wrapper.find('[data-test="stub-next-page"]').trigger("click");
        await flushPromises();
        expect(wrapper.findAll('[data-test="trigger-label-more"]')).toHaveLength(5);
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
    });

    it("shows a dash when a trigger has no labels", () => {
      wrapper = mountComp({ triggers: [makeAlert({ alert_kind: "external", labels: null })] });
      expect(wrapper.findAll('[data-test="trigger-label-chip"]').length).toBe(0);
    });
  });

  describe("view raw payload", () => {
    it("shows the payload button only for external-kind triggers", () => {
      wrapper = mountComp({
        triggers: [
          makeAlert({ alert_id: "ext-1", alert_kind: "external" }),
          makeAlert({ alert_id: "int-1", alert_kind: "internal" }),
        ],
      });
      expect(wrapper.findAll('[data-test="trigger-view-payload-btn"]').length).toBe(1);
    });

    it("expands nested objects and arrays and keeps raw JSON behind Show raw", async () => {
      const payload = { status: "firing", alerts: [{ labels: { service: "checkout" } }] };
      vi.mocked(incidentsService.getExternalAlertPayload, { partial: true }).mockResolvedValue({
        data: {
          id: "ext-1",
          detected_source: "webhook",
          source_url: "https://example.com/alert/1",
          first_seen_at: 1,
          last_seen_at: 2,
          last_payload: payload,
        },
      });
      wrapper = mountComp({
        triggers: [makeAlert({ alert_id: "ext-1", alert_kind: "external" })],
      });
      await wrapper.find('[data-test="trigger-view-payload-btn"]').trigger("click");
      await flushPromises();
      await vi.dynamicImportSettled();
      await nextTick();

      expect(incidentsService.getExternalAlertPayload).toHaveBeenCalledWith("myorg", "ext-1");
      const viewer = wrapper.get('[data-test="incident-payload-viewer"]');
      expect(viewer.get('[data-payload-key="status"] code').text()).toBe('"firing"');
      expect(viewer.text()).not.toContain("checkout");
      expect(wrapper.find('[data-test="trigger-payload-json"]').exists()).toBe(false);

      const alerts = viewer.get('[data-payload-key="alerts"]');
      await alerts.get("button").trigger("click");
      const first = alerts.get('[data-payload-key="0"]');
      await first.get("button").trigger("click");
      await first.get('[data-payload-key="labels"] button').trigger("click");
      expect(first.get('[data-payload-key="service"] code').text()).toBe('"checkout"');

      const showRaw = viewer.get('[data-test="incident-payload-show-raw"] button');
      expect(showRaw.text()).toBe("Show raw JSON");
      await showRaw.trigger("click");
      expect(wrapper.get('[data-test="trigger-payload-json"]').text()).toBe(
        JSON.stringify(payload, null, 2),
      );
    });

    it("shows an error message when the payload fetch fails", async () => {
      (incidentsService.getExternalAlertPayload as any).mockRejectedValue(new Error("boom"));
      wrapper = mountComp({
        triggers: [makeAlert({ alert_id: "ext-1", alert_kind: "external" })],
      });
      await wrapper.find('[data-test="trigger-view-payload-btn"]').trigger("click");
      await flushPromises();

      expect(wrapper.text()).toContain("Failed to load the raw payload for this alert");
    });
  });
});

describe("IncidentAlertTriggersTable per-page options", () => {
  it("drops the empty Source, Labels and action columns, uses the page's clock and shows only a known reason", async () => {
    const w = mountComp({
      triggers: makeAlerts(2, { correlation_reason: "alert_id" }),
      hideEmptyColumns: true,
      formatTime: () => "4:45 PM",
      reasonLabel: (row: { alert_id: string }) =>
        row.alert_id === "alert-1" ? "Grouped by AutoObserve" : null,
    });
    await flushPromises();
    expect((w.vm as any).columns.map((c: { id: string }) => c.id)).not.toContain("labels");
    expect((w.vm as any).columns.map((c: { id: string }) => c.id)).not.toContain("detected_source");
    expect((w.vm as any).columns.map((c: { id: string }) => c.id)).not.toContain("actions");
    expect(w.findAll('[data-test="fired-at-timestamp"]').map((c) => c.text())).toEqual([
      "4:45 PM",
      "4:45 PM",
    ]);
    const labels = w.findAll('[data-test="correlation-reason-label"]');
    expect(labels.map((l) => l.text())).toEqual(["Grouped by AutoObserve"]);
    expect(w.find('[data-test="correlation-reason-badge"]').exists()).toBe(false);
  });

  it("keeps a column a row fills, and every column by default", async () => {
    const filled = mountComp({
      triggers: [
        makeAlert({
          labels: { env: "prod" },
          alert_kind: "external",
          detected_source: "external-source",
        }),
      ],
      hideEmptyColumns: true,
    });
    const ids = (filled.vm as any).columns.map((c: { id: string }) => c.id);
    expect(ids).toContain("labels");
    expect(ids).toContain("actions");
    expect(ids).toContain("detected_source");
    const plain = mountComp();
    expect((plain.vm as any).columns.map((c: { id: string }) => c.id)).toContain("labels");
    const incident = mountComp({ showCorrelationReason: false });
    const incidentIds = (incident.vm as any).columns.map((c: { id: string }) => c.id);
    expect(incidentIds).toEqual([
      "alert_name",
      "detected_source",
      "labels",
      "alert_fired_at",
      "actions",
    ]);
  });
});

describe("IncidentAlertTriggersTable with the real table", () => {
  const mountReal = (triggers: ReturnType<typeof makeAlerts>) =>
    mount(IncidentAlertTriggersTable, {
      props: { triggers, isDarkMode: false, tableId: "triggers-real-spec" },
      global: {
        plugins: [createStore({ state: { selectedOrganization: { identifier: "myorg" } } })],
      },
      attachTo: document.body,
    });
  const shownNames = (wrapper: VueWrapper) =>
    wrapper.findAll('[data-test="alert-name-text"]').map((cell) => cell.text());

  it("keeps the page, sort and selection when a poll hands it equal new rows", async () => {
    const wrapper = mountReal(makeAlerts(25));
    await flushPromises();
    await wrapper.find('[data-test="o2-table-next-page-btn"]').trigger("click");
    await flushPromises();
    const pageTwo = shownNames(wrapper);
    expect(pageTwo).toHaveLength(5);
    await wrapper.setProps({ selectedRowId: "alert-23:1700000000000022" });

    await wrapper.setProps({ triggers: makeAlerts(25) });
    await flushPromises();

    expect(shownNames(wrapper)).toEqual(pageTwo);
    expect(wrapper.find(".\\!bg-table-row-selected-bg").text()).toContain("Alert 23");
    wrapper.unmount();
  });
});
