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

import SecurityCaseHandoffDialog from "./SecurityCaseHandoffDialog.vue";
import { handsOff } from "./SecurityCaseHandoffDialog.schema";

let wrapper: VueWrapper | null = null;

const assignees = [
  { email: "dana@acme.io", first_name: "Dana", last_name: "" },
  { email: "lee@acme.io", first_name: "Lee", last_name: "" },
];
const teams = [{ id: "cloud", name: "Cloud", members: [] }];

const mountDialog = (
  current: { assigned_to?: string | null; team?: string | null },
  preset: string | null = null,
) => {
  const handOff = vi.fn().mockResolvedValue(true);
  wrapper = mount(SecurityCaseHandoffDialog, {
    props: { open: true, current, preset, assignees, teams, handOff },
  });
  return { w: wrapper, handOff };
};

const submit = async (w: VueWrapper) => {
  await w.find("form").trigger("submit");
  await flushPromises();
};

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("SecurityCaseHandoffDialog", () => {
  it("needs a note to hand a case from one analyst to another", async () => {
    const { w, handOff } = mountDialog({ assigned_to: "dana@acme.io" }, "lee@acme.io");
    await submit(w);
    await vi.waitFor(() => expect(w.text()).toContain("Add a note for the next owner"));
    expect(handOff).not.toHaveBeenCalled();

    await w.find('[data-test="security-case-handoff-note-field"]').setValue("Shift change");
    await submit(w);
    await vi.waitFor(() => expect(handOff).toHaveBeenCalled());
    expect(handOff).toHaveBeenCalledWith({ assigned_to: "lee@acme.io", note: "Shift change" });
    expect(w.emitted("update:open")?.at(-1)).toEqual([false]);
  });

  it("refuses a handoff that changes nothing", async () => {
    const { w, handOff } = mountDialog({ assigned_to: "dana@acme.io", team: "cloud" });
    await submit(w);
    await vi.waitFor(() => expect(w.text()).toContain("Pick another analyst or team"));
    expect(handOff).not.toHaveBeenCalled();
  });

  it("treats only a move between two owners as a handoff", () => {
    expect(handsOff("dana@acme.io", "lee@acme.io")).toBe(true);
    expect(handsOff("dana@acme.io", "DANA@acme.io")).toBe(false);
    expect(handsOff(null, "lee@acme.io")).toBe(false);
    expect(handsOff("dana@acme.io", "")).toBe(false);
  });
});
