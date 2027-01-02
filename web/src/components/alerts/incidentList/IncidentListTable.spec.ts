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

import { mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import IncidentListTable from "./IncidentListTable.vue";
import { incidentColumns } from "./incidentListColumns";

const screen = vi.hoisted(() => ({ phone: false }));
vi.mock("@/composables/useBreakpoint", async () => {
  const { computed } = await import("vue");
  return { default: () => ({ isMobile: computed(() => screen.phone) }) };
});

const OTableStub = {
  name: "OTable",
  inheritAttrs: false,
  props: ["data", "columns", "showHeader", "virtualScroll", "persistColumns", "tableId"],
  emits: ["row-click"],
  template: `<div>
    <slot name="toolbar" />
    <div v-for="row in data" :key="row.id" @click="$emit('row-click', row)">
      <div v-for="c in columns" :key="c.id" :data-test="'col-' + c.id">
        <slot :name="'cell-' + c.id" :row="row" />
      </div>
    </div>
  </div>`,
};
const columns = incidentColumns(i18n.global.t as any, {
  view: "resolved",
  panelOpen: false,
  calibration: false,
  autoResolve: false,
});
const ids = columns.map((c) => c.id);
const onRowClick = vi.fn();

const render = () =>
  mount(IncidentListTable, {
    props: { columns, data: [{ id: "i1" }] as any },
    attrs: { tableId: "t", onRowClick },
    slots: {
      toolbar: () => "toolbar",
      ...Object.fromEntries(
        ids.map((id) => [`cell-${id}`, ({ row }: any) => `${id} of ${row.id}`]),
      ),
    },
    global: { plugins: [i18n], stubs: { OTable: OTableStub } },
  });

describe("IncidentListTable", () => {
  beforeEach(() => {
    screen.phone = false;
    onRowClick.mockClear();
  });

  it("is the plain table on a wide screen", () => {
    const w = render();
    const table = w.getComponent(OTableStub);
    expect(table.props()).toMatchObject({
      columns,
      showHeader: true,
      virtualScroll: true,
      persistColumns: true,
      tableId: "t",
    });
    expect(w.text()).toContain("toolbar");
    expect(w.find('[data-test="incident-card"]').exists()).toBe(false);
    expect(w.get('[data-test="col-owner"]').text()).toBe("owner of i1");
  });

  it("puts every column of a row in one named card on a phone, and keeps the actions", async () => {
    screen.phone = true;
    const w = render();
    const table = w.getComponent(OTableStub);
    expect(table.props("columns").map((c: { id: string }) => c.id)).toEqual(["card"]);
    expect(table.props()).toMatchObject({ showHeader: false, persistColumns: false });
    const card = w.get('[data-test="incident-card"]');
    expect(card.text()).toContain("actions of i1");
    expect(card.text()).toContain("title of i1");
    const facts = columns.filter((c) => c.id !== "title" && c.id !== "actions");
    expect(card.findAll("dt").map((dt) => dt.text())).toEqual(facts.map((c) => c.header));
    expect(card.findAll("dd").map((dd) => dd.text())).toEqual(facts.map((c) => `${c.id} of i1`));
    await card.trigger("click");
    expect(onRowClick).toHaveBeenCalledWith({ id: "i1" });
  });
});
