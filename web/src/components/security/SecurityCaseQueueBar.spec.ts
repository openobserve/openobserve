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

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

vi.mock("@/lib/overlay/Dialog/ODialog.vue", () => ({
  default: {
    name: "ODialog",
    props: ["open", "title"],
    template: `<div v-if="open" class="o-dialog-stub"><h2>{{ title }}</h2><slot /></div>`,
  },
}));
vi.mock("@/lib/overlay/Dropdown/ODropdown.vue", () => ({
  default: { name: "ODropdown", template: `<div><slot name="trigger" /><slot /></div>` },
}));
vi.mock("@/lib/overlay/Dropdown/ODropdownGroup.vue", () => ({
  default: { name: "ODropdownGroup", props: ["label"], template: `<div><slot /></div>` },
}));
vi.mock("@/lib/overlay/Dropdown/ODropdownSeparator.vue", () => ({
  default: { name: "ODropdownSeparator", template: `<hr />` },
}));
vi.mock("@/lib/overlay/Dropdown/ODropdownItem.vue", () => ({
  default: {
    name: "ODropdownItem",
    emits: ["select"],
    template: `<button type="button" @click="$emit('select', $event)"><slot /></button>`,
  },
}));

import SecurityCaseQueueBar from "./SecurityCaseQueueBar.vue";
import type { QueueView } from "@/services/securityCases";

let wrapper: VueWrapper | null = null;

const view = (id: string, over: Partial<QueueView> = {}): QueueView => ({
  id,
  name: id,
  owner: "",
  shared: true,
  builtin: false,
  filters: { status: [], priority: [], team: [], sla: [] },
  updated_at: 0,
  ...over,
});
const views = [
  view("builtin:my_open", { builtin: true }),
  view("builtin:breaching", { builtin: true }),
  view("own-1", { name: "Night shift", owner: "lee@acme.io", shared: false }),
  view("shared-1", { name: "Cloud P1", owner: "dana@acme.io" }),
];

const mountBar = (props: Record<string, unknown> = {}) => {
  const saveView = vi.fn().mockResolvedValue(true);
  wrapper = mount(SecurityCaseQueueBar, {
    props: {
      views,
      teams: [{ id: "cloud", name: "Cloud", members: [] }],
      team: [],
      sla: [],
      sort: "activity",
      activeId: null,
      user: "lee@acme.io",
      canSave: true,
      canAdmin: false,
      saveView,
      ...props,
    },
  });
  return { w: wrapper, saveView };
};

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("SecurityCaseQueueBar", () => {
  it("lists the built-in views by their translated names and applies one", async () => {
    const { w } = mountBar();
    const breaching = w.find('[data-test="security-case-queue-view-builtin:breaching"]');
    expect(breaching.text()).toBe("Breaching SLA");
    expect(w.find('[data-test="security-case-queue-view-own-1"]').text()).toBe("Night shift");
    await breaching.trigger("click");
    expect((w.emitted("apply")?.[0]?.[0] as QueueView).id).toBe("builtin:breaching");
  });

  it("names the active view on its trigger and offers to delete only an editable one", () => {
    const { w } = mountBar({ activeId: "own-1" });
    expect(w.find('[data-test="security-case-queue-views"]').text()).toBe("Night shift");
    expect(w.find('[data-test="security-case-queue-view-delete"]').exists()).toBe(true);
    wrapper?.unmount();
    const other = mountBar({ activeId: "shared-1" });
    expect(other.w.find('[data-test="security-case-queue-view-delete"]').exists()).toBe(false);
  });

  it("saves the filters on screen under a name", async () => {
    const { w, saveView } = mountBar();
    await w.find('[data-test="security-case-queue-view-save"]').trigger("click");
    await flushPromises();
    await w.find('[data-test="security-case-queue-view-name-field"]').setValue("Morning queue");
    await w.find("form").trigger("submit");
    await flushPromises();
    await vi.waitFor(() => expect(saveView).toHaveBeenCalled());
    expect(saveView).toHaveBeenCalledWith({ name: "Morning queue", shared: false });
  });

  it("offers my teams, no team and each team in the team filter", () => {
    const { w } = mountBar();
    const select = w.findAllComponents({ name: "OSelect" })[0];
    expect((select.props("options") as { value: string }[]).map((o) => o.value)).toEqual([
      "mine",
      "none",
      "cloud",
    ]);
  });
});
