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

import OnCallTeamForm from "@/components/oncall/OnCallTeamForm.vue";
import i18n from "@/locales";
import { queryClient } from "@/composables/query/queryClient";
import { MICROS_PER_DAY, MICROS_PER_WEEK } from "@/ts/interfaces/oncall";
import oncallService from "@/services/oncall";
import store from "@/test/unit/helpers/store";
import usersService from "@/services/users";
import { formatInZone, memberAt } from "@/utils/oncall";
import { axiosReply } from "@/test/unit/helpers/mockService";

vi.mock("@/services/oncall", () => ({
  default: {
    createTeam: vi.fn(),
    updateTeam: vi.fn(),
    getSchedule: vi.fn(),
    setSchedule: vi.fn(),
  },
}));
vi.mock("@/services/users", () => ({ default: { orgUsers: vi.fn() } }));

const oncall = vi.mocked(oncallService);
const users = vi.mocked(usersService);

const ORG_USERS = [{ email: "ana@o2.ai" }, { email: "bob@o2.ai" }];

const stubs = {
  ODrawer: {
    name: "ODrawer",
    props: ["open", "primaryButtonLabel", "primaryButtonDisabled"],
    template: "<div v-if='open'><slot /></div>",
  },
};

function render(team: unknown = null) {
  return mount(OnCallTeamForm, {
    props: { open: true, team: team as any },
    global: { plugins: [i18n, store], stubs },
  });
}

/// Drives the real OForm rather than poking the component: the fields bind by
/// `name=`, so setting values any other way would test a path the drawer does
/// not have.
function setValues(wrapper: any, values: Record<string, unknown>) {
  const form = wrapper.findComponent({ name: "OForm" }).vm.form;
  for (const [key, value] of Object.entries(values)) form.setFieldValue(key, value);
}

/// Submits through the form itself. jsdom will not dispatch a native submit
/// from inside the stubbed drawer — the real Save button lives in the drawer
/// footer and is linked only by `form-id` — so triggering the element would
/// test the stub rather than the handler.
function submit(wrapper: any) {
  return wrapper.findComponent({ name: "OForm" }).vm.form.handleSubmit();
}

describe("OnCallTeamForm", () => {
  beforeEach(() => {
    // The week before the fixtures' 17 Aug handover, since the form anchors on the shift containing now.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2026, 7, 15));
    vi.clearAllMocks();
    users.orgUsers.mockResolvedValue({ data: { data: ORG_USERS } } as any);
    oncall.createTeam.mockResolvedValue({ data: { id: "team_new" } } as any);
    oncall.getSchedule.mockResolvedValue({ data: null } as any);
    oncall.setSchedule.mockResolvedValue({ data: {} } as any);
  });
  afterEach(() => vi.useRealTimers());

  // E2: the rotation editor's handover phrases stay out of the standalone shift-length labels.
  it("labels the shift lengths on their own, without the handover phrases", async () => {
    const wrapper = render();
    await flushPromises();
    setValues(wrapper, { members: ["ana@o2.ai"] });
    await flushPromises();
    const shift = wrapper
      .findAllComponents({ name: "OFormSelect" })
      .find((select: any) => select.props("name") === "shift_micros")!;
    expect((shift.props("options") as any[]).map((o) => o.label)).toEqual([
      "8 hours",
      "12 hours",
      "Daily",
      "Weekly",
      "Every 2 weeks",
    ]);
  });

  /// The design asks for one form (architecture/02 §4): a team that cannot page
  /// anybody is not a created team, and it used to take three more screens.
  it("creates the team with its members in one call, then its rotation", async () => {
    const wrapper = render();
    await flushPromises();

    setValues(wrapper, {
      name: "Payments",
      members: ["ana@o2.ai", "bob@o2.ai"],
      first_handover_date: "2026-08-17",
      first_handover_time: "10:00",
    });
    await submit(wrapper);
    await flushPromises();

    expect(oncall.createTeam).toHaveBeenCalledOnce();
    expect((oncall.createTeam.mock.calls[0][0] as any).data.members).toEqual([
      "ana@o2.ai",
      "bob@o2.ai",
    ]);

    const schedule = oncall.setSchedule.mock.calls[0][0] as any;
    expect(schedule.team_id).toBe("team_new");
    // Selection order IS the paging order, so it must survive verbatim. The
    // roster lives on the shift RULE now — a rotation is a named position and
    // has no roster of its own.
    const [primary] = schedule.data.rotations;
    expect(primary.shift_rules[0].members).toEqual(["ana@o2.ai", "bob@o2.ai"]);
    expect(primary.shift_rules[0].anchor_micros).toBe(
      Date.parse("2026-08-17T10:00") * 1000 - MICROS_PER_WEEK,
    );
    // A rotation is a position; a rule is who holds it and when. Naming both
    // "Secondary" put one word on two concepts and was a real defect.
    expect(primary.shift_rules[0].name).toBe("Base");
    expect(primary.name).toBe("Primary");
  });

  // C3: the first member picked holds the shift that ends at the first handover; the second takes over there.
  it.each([
    ["written by the form", null],
    [
      "staffed by the server",
      {
        timezone: "UTC",
        rotations: ["rot_primary", "rot_secondary"].map((id) => ({
          id,
          name: id,
          shift_rules: [
            {
              name: "Base",
              members: ["ana@o2.ai", "bob@o2.ai", "cy@o2.ai"],
              shift_micros: 1,
              anchor_micros: 1,
            },
          ],
        })),
      },
    ],
  ])("puts the first member on call until the first handover (%s)", async (_, data) => {
    oncall.getSchedule.mockResolvedValue({ data } as any);
    const wrapper = render();
    await flushPromises();
    setValues(wrapper, {
      name: "Payments",
      timezone: "UTC",
      members: ["ana@o2.ai", "bob@o2.ai", "cy@o2.ai"],
      first_handover_date: "2026-08-17",
      first_handover_time: "10:00",
    });
    await submit(wrapper);
    await flushPromises();

    const [primary, secondary] = (oncall.setSchedule.mock.calls[0][0] as any).data.rotations;
    const handover = Date.UTC(2026, 7, 17, 10, 0) * 1000;
    const holder = (rotation: any, at: number) => memberAt(rotation.shift_rules[0], at, "UTC");
    expect(holder(primary, handover - 1)).toBe("ana@o2.ai");
    expect(holder(secondary, handover - 1)).toBe("bob@o2.ai");
    expect(holder(primary, handover)).toBe("bob@o2.ai");
    expect(holder(secondary, handover)).toBe("cy@o2.ai");
  });

  // C3/F1/F5: wherever the first handover sits, the first member is on now, until the next real handover.
  // Daily shifts, first handover Monday 17 Aug 10:00 UTC; now is a Tuesday before it or a Thursday after it.
  describe.each([
    ["more than one shift away", Date.UTC(2026, 7, 11, 15, 0), Date.UTC(2026, 7, 12, 10, 0)],
    ["already past", Date.UTC(2026, 7, 20, 15, 0), Date.UTC(2026, 7, 21, 10, 0)],
  ])("when the first handover is %s", (_, NOW, nextHandoverMs) => {
    const NEXT_HANDOVER = nextHandoverMs * 1000;
    const values = {
      name: "Payments",
      timezone: "UTC",
      members: ["ana@o2.ai", "bob@o2.ai", "cy@o2.ai"],
      shift_micros: MICROS_PER_DAY,
      first_handover_date: "2026-08-17",
      first_handover_time: "10:00",
    };

    beforeEach(() => vi.setSystemTime(NOW));

    it("anchors on the shift that contains now", async () => {
      const wrapper = render();
      await flushPromises();
      setValues(wrapper, values);
      await submit(wrapper);
      await flushPromises();

      const [primary, secondary] = (oncall.setSchedule.mock.calls[0][0] as any).data.rotations;
      const holder = (rotation: any, at: number) => memberAt(rotation.shift_rules[0], at, "UTC");
      expect(primary.shift_rules[0].anchor_micros).toBeLessThanOrEqual(NOW * 1000);
      expect(holder(primary, NOW * 1000)).toBe("ana@o2.ai");
      expect(holder(secondary, NOW * 1000)).toBe("bob@o2.ai");
      expect(holder(primary, NEXT_HANDOVER - 1)).toBe("ana@o2.ai");
      expect(holder(primary, NEXT_HANDOVER)).toBe("bob@o2.ai");
    });

    it("previews now until the next real handover", async () => {
      const wrapper = render();
      await flushPromises();
      setValues(wrapper, values);
      await flushPromises();

      const first = wrapper.findAll('[data-test="oncall-rotation-preview"] li')[0];
      const next = formatInZone(NEXT_HANDOVER, "UTC", { dateStyle: "medium", timeStyle: "short" });
      expect(first.text()).toContain(`Now – ${next}`);
      expect(first.text()).toContain("ana@o2.ai");
    });
  });

  // C3: the preview opens on the shift running now, which ends at the first handover.
  it("previews the current shift as now until the first handover", async () => {
    const wrapper = render();
    await flushPromises();
    setValues(wrapper, {
      timezone: "UTC",
      members: ["ana@o2.ai", "bob@o2.ai"],
      first_handover_date: "2026-08-17",
      first_handover_time: "10:00",
    });
    await flushPromises();

    const rows = wrapper.findAll('[data-test="oncall-rotation-preview"] li');
    const handover = formatInZone(Date.UTC(2026, 7, 17, 10, 0) * 1000, "UTC", {
      dateStyle: "medium",
      timeStyle: "short",
    });
    expect(rows[0].text()).toContain(`Now – ${handover}`);
    expect(rows[0].text()).toContain("ana@o2.ai");
    expect(rows[1].text()).toContain(handover);
    expect(rows[1].text()).toContain("bob@o2.ai");
  });

  /// The date/time fields hold a WALL clock, meaningless without a zone. It
  /// must resolve in the team's chosen timezone, not whatever zone the
  /// browser running the form happens to be in.
  it("resolves the first handover in the team's chosen timezone, not the browser's", async () => {
    const wrapper = render();
    await flushPromises();

    setValues(wrapper, {
      name: "Payments",
      timezone: "America/New_York",
      members: ["ana@o2.ai"],
      first_handover_date: "2026-08-17",
      first_handover_time: "10:00",
    });
    await submit(wrapper);
    await flushPromises();

    const { rotations } = (oncall.setSchedule.mock.calls[0][0] as any).data;
    // 10:00 America/New_York on 2026-08-10 (EDT, UTC-4), a shift before the handover, is 14:00 UTC.
    expect(rotations[0].shift_rules[0].anchor_micros).toBe(Date.UTC(2026, 7, 10, 14, 0) * 1000);
  });

  /// Adding members auto-staffs the team, and this PUT is a full replace: the
  /// hand-built rotation used to delete the second one the server had written,
  /// so a team created here had one position where the same team created by
  /// curl had two. Every staffed rotation must come back, with only shift and
  /// anchor changed to what the form asked for.
  it("keeps the rotations the server staffed instead of replacing them", async () => {
    oncall.getSchedule.mockResolvedValue({
      data: {
        timezone: "UTC",
        rotations: [
          {
            id: "rot_primary",
            name: "Primary",
            shift_rules: [
              {
                name: "Primary",
                members: ["ana@o2.ai", "bob@o2.ai"],
                shift_micros: 1,
                anchor_micros: 1,
              },
            ],
          },
          {
            id: "rot_secondary",
            name: "Secondary",
            shift_rules: [
              {
                name: "Secondary",
                members: ["ana@o2.ai", "bob@o2.ai"],
                shift_micros: 1,
                anchor_micros: 7,
              },
            ],
          },
        ],
      },
    } as any);

    const wrapper = render();
    await flushPromises();
    setValues(wrapper, {
      name: "Payments",
      members: ["ana@o2.ai", "bob@o2.ai"],
      first_handover_date: "2026-08-17",
      first_handover_time: "10:00",
    });
    await submit(wrapper);
    await flushPromises();

    const { rotations } = (oncall.setSchedule.mock.calls[0][0] as any).data;
    expect(rotations.map((r: any) => r.id)).toEqual(["rot_primary", "rot_secondary"]);

    /// **Each rotation keeps its own offset from the form's anchor.** The
    /// second one sits a shift behind, which is the entire mechanism: while the
    /// roster holds two or more people the two can never resolve to the same
    /// person. Stamping the first anchor over every rotation collapsed them
    /// onto one instant, which is the opposite of what a second position is
    /// for.
    const anchor = Date.parse("2026-08-17T10:00") * 1000;
    expect(rotations[0].shift_rules[0].anchor_micros).toBe(anchor - MICROS_PER_WEEK);
    expect(rotations[1].shift_rules[0].anchor_micros).toBe(anchor - 2 * MICROS_PER_WEEK);
  });

  /// A Secondary is one shift earlier on the team's clock: a clock change moves the instant, not the wall time.
  it.each([
    ["written by the form", null],
    [
      "staffed by the server",
      {
        timezone: "UTC",
        rotations: ["rot_primary", "rot_secondary"].map((id) => ({
          id,
          name: id,
          shift_rules: [{ name: "Base", members: [], shift_micros: 1, anchor_micros: 1 }],
        })),
      },
    ],
  ])("anchors the Secondary across a clock change in the team's zone (%s)", async (_, data) => {
    vi.setSystemTime(Date.UTC(2026, 9, 22));
    oncall.getSchedule.mockResolvedValue({ data } as any);
    const wrapper = render();
    await flushPromises();
    setValues(wrapper, {
      name: "Payments",
      timezone: "Europe/London",
      members: ["ana@o2.ai", "bob@o2.ai"],
      first_handover_date: "2026-10-26",
      first_handover_time: "09:00",
    });
    await submit(wrapper);
    await flushPromises();

    const { rotations } = (oncall.setSchedule.mock.calls[0][0] as any).data;
    // The handover is Monday 26 Oct 09:00 GMT; the two Mondays before are 09:00 BST: the clocks went back in between.
    expect(rotations[0].shift_rules[0].anchor_micros).toBe(Date.UTC(2026, 9, 19, 8, 0) * 1000);
    expect(rotations[1].shift_rules[0].anchor_micros).toBe(Date.UTC(2026, 9, 12, 8, 0) * 1000);
  });

  /// The checkbox has to be able to say no. The backend staffs a second
  /// rotation by default, so leaving it in place when the box is clear would
  /// make the control read as a choice the form quietly overrules.
  it("removes the second rotation when the box is cleared", async () => {
    oncall.getSchedule.mockResolvedValue({
      data: {
        timezone: "UTC",
        rotations: [
          { id: "rot_primary", name: "Primary", shift_rules: [] },
          { id: "rot_secondary", name: "Secondary", shift_rules: [] },
        ],
      },
    } as any);

    const wrapper = render();
    await flushPromises();
    setValues(wrapper, {
      name: "Payments",
      members: ["ana@o2.ai", "bob@o2.ai"],
      first_handover_date: "2026-08-17",
      first_handover_time: "10:00",
      create_secondary: false,
    });
    await submit(wrapper);
    await flushPromises();

    const { rotations } = (oncall.setSchedule.mock.calls[0][0] as any).data;
    expect(rotations.map((r: any) => r.id)).toEqual(["rot_primary"]);
  });

  /// `source: "default"` means "the backend staffed this and no human has
  /// touched it", and it drives the team screen's offer to customise. By the
  /// time this PUT is sent a human has chosen a timezone, a cadence and a first
  /// handover, so carrying the marker back would make the product offer to
  /// customise a schedule somebody just customised.
  it("clears the default-staffing marker once the form has set the cadence", async () => {
    oncall.getSchedule.mockResolvedValue({
      data: {
        timezone: "UTC",
        rotations: [
          {
            id: "rot_primary",
            name: "Primary",
            shift_rules: [
              {
                name: "Primary",
                members: ["ana@o2.ai"],
                shift_micros: 1,
                anchor_micros: 1,
              },
            ],
            source: "default",
          },
        ],
      },
    } as any);

    const wrapper = render();
    await flushPromises();
    setValues(wrapper, {
      name: "Payments",
      members: ["ana@o2.ai"],
      first_handover_date: "2026-08-17",
      first_handover_time: "10:00",
    });
    await submit(wrapper);
    await flushPromises();

    const { rotations } = (oncall.setSchedule.mock.calls[0][0] as any).data;
    expect(rotations[0].source).toBeUndefined();
    // The amendment clears what it owns and keeps what it does not: the id is
    // the backend's, an escalation level stores it, and a form that minted a
    // fresh one here would silently repoint every level that named this
    // rotation.
    expect(rotations[0].id).toBe("rot_primary");
  });

  /// A server that staffed nothing, or a read that failed, still gets the one
  /// rotation the form describes — which is all such a team would have had.
  /// **The pairing is data, not a rule.** Written here rather than read back,
  /// the second rotation is the same roster with its anchor one shift behind —
  /// nothing links the two, and nothing at resolution time knows they are
  /// related.
  it("writes both rotations itself when the read-back fails", async () => {
    oncall.getSchedule.mockRejectedValue(new Error("boom"));

    const wrapper = render();
    await flushPromises();
    setValues(wrapper, {
      name: "Payments",
      members: ["ana@o2.ai", "bob@o2.ai"],
      first_handover_date: "2026-08-17",
      first_handover_time: "10:00",
    });
    await submit(wrapper);
    await flushPromises();

    const { rotations } = (oncall.setSchedule.mock.calls[0][0] as any).data;
    expect(rotations).toHaveLength(2);
    expect(rotations.map((r: any) => r.name)).toEqual(["Primary", "Secondary"]);
    // Distinct ids, because a level stores one and two rotations sharing an id
    // would be the same row to every level that names either.
    expect(rotations[0].id).not.toBe(rotations[1].id);

    const anchor = Date.parse("2026-08-17T10:00") * 1000;
    expect(rotations[0].shift_rules[0].anchor_micros).toBe(anchor - MICROS_PER_WEEK);
    expect(rotations[1].shift_rules[0].anchor_micros).toBe(anchor - 2 * MICROS_PER_WEEK);
  });

  it("writes only the one rotation when the box is cleared and the read-back fails", async () => {
    oncall.getSchedule.mockRejectedValue(new Error("boom"));

    const wrapper = render();
    await flushPromises();
    setValues(wrapper, {
      name: "Payments",
      members: ["ana@o2.ai"],
      first_handover_date: "2026-08-17",
      first_handover_time: "10:00",
      create_secondary: false,
    });
    await submit(wrapper);
    await flushPromises();

    const { rotations } = (oncall.setSchedule.mock.calls[0][0] as any).data;
    expect(rotations).toHaveLength(1);
    expect(rotations[0].shift_rules[0].members).toEqual(["ana@o2.ai"]);
  });

  // R3: a team needs a member, so Create waits for one; editing never asks.
  it("keeps Create disabled until a member is picked", async () => {
    const wrapper = render();
    await flushPromises();
    const disabled = () =>
      wrapper.findComponent({ name: "ODrawer" }).props("primaryButtonDisabled");

    expect(disabled()).toBe(true);
    setValues(wrapper, { members: ["ana@o2.ai"] });
    await flushPromises();
    expect(disabled()).toBe(false);

    const edit = render({ id: "t1", name: "Payments", timezone: "UTC" });
    await flushPromises();
    expect(edit.findComponent({ name: "ODrawer" }).props("primaryButtonDisabled")).toBe(false);
  });

  // L1: the empty Members field says why Create is disabled.
  it("asks for at least one person until a member is picked", async () => {
    const wrapper = render();
    await flushPromises();
    const hint = () =>
      wrapper
        .find('[data-test="oncall-team-form-members"]')
        .findComponent({ name: "OSelect" })
        .props("helpText");

    expect(hint()).toBe("Add at least one person");
    setValues(wrapper, { members: ["ana@o2.ai"] });
    await flushPromises();
    expect(hint()).toBe(
      "The order people take the shift. The next in the list takes over at the handover.",
    );
  });

  /// The whole teams prefix, not the new team's own: nothing is cached under an
  /// id the client learns from this very response, and the list the parent
  /// re-reads afterwards is the entry that has to expire.
  it("expires the teams scope when a create lands", async () => {
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const wrapper = render();
    await flushPromises();

    setValues(wrapper, { name: "Payments" });
    await submit(wrapper);
    await flushPromises();

    expect(invalidate).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["org", "default", "oncall", "teams"] }),
    );
    invalidate.mockRestore();
  });

  /// The team exists by the time this can fail, so reporting it as "could not
  /// create the team" would send somebody off to create a second one.
  it("still reports success when only the rotation fails", async () => {
    oncall.setSchedule.mockRejectedValue(new Error("boom"));
    const wrapper = render();
    await flushPromises();

    setValues(wrapper, {
      name: "Payments",
      members: ["ana@o2.ai"],
      first_handover_date: "2026-08-17",
      first_handover_time: "10:00",
    });
    await submit(wrapper);
    await flushPromises();

    expect(oncall.createTeam).toHaveBeenCalledOnce();
    expect(wrapper.emitted("saved")).toBeTruthy();
  });

  // Membership and the schedule have screens of their own once a team exists;
  // a second place to edit them is a second place for them to disagree.
  it("offers none of the staffing fields when editing", async () => {
    const wrapper = render({ id: "t1", name: "Payments", timezone: "UTC" });
    await flushPromises();

    expect(wrapper.find('[data-test="oncall-team-form-members"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="oncall-team-form-handover"]').exists()).toBe(false);
    expect(users.orgUsers).not.toHaveBeenCalled();
  });

  // S1: the rotation fields wait for somebody to rotate.
  it("shows the rotation fields only once a member is picked", async () => {
    const wrapper = render();
    await flushPromises();
    const handover = () => wrapper.find('[data-test="oncall-team-form-handover"]');
    const shift = () => wrapper.find('[data-test="oncall-team-form-shift"]');

    expect(handover().exists()).toBe(false);
    expect(shift().exists()).toBe(false);
    expect(wrapper.find('[data-test="oncall-team-form-timezone"]').exists()).toBe(true);

    setValues(wrapper, { members: ["ana@o2.ai"] });
    await flushPromises();
    expect(handover().exists()).toBe(true);
    expect(shift().exists()).toBe(true);
  });

  // S1: the primary button names what it will create.
  it("names the outcome on the primary button", async () => {
    const wrapper = render();
    await flushPromises();
    const label = () => wrapper.findComponent({ name: "ODrawer" }).props("primaryButtonLabel");

    expect(label()).toBe("Create team");
    setValues(wrapper, { members: ["ana@o2.ai"] });
    await flushPromises();
    expect(label()).toBe("Create team and rotation");
  });

  // S1: the parent opens the team it just made, so `saved` carries its id.
  it("emits the new team's id on create", async () => {
    const wrapper = render();
    await flushPromises();

    setValues(wrapper, { name: "Payments" });
    await submit(wrapper);
    await flushPromises();

    expect(wrapper.emitted("saved")?.[0]).toEqual(["team_new", false]);
  });

  describe("Default team switch", () => {
    const TEAM = { id: "t1", name: "Payments", timezone: "UTC" };
    function renderEdit(props: Record<string, unknown>) {
      return mount(OnCallTeamForm, {
        props: { open: true, team: TEAM, ...props },
        global: { plugins: [i18n, store], stubs },
      });
    }
    const toggle = (wrapper: ReturnType<typeof renderEdit>) =>
      wrapper.find('[data-test="oncall-team-form-default"]');

    it("is absent unless the host offers it", async () => {
      const wrapper = renderEdit({});
      await flushPromises();
      expect(toggle(wrapper).exists()).toBe(false);
    });

    /// Off until switched on; Save, not the switch, asks the host to nominate the team.
    it("asks the host to make the team default only when switched on and saved", async () => {
      oncall.updateTeam.mockResolvedValue(axiosReply(TEAM));
      const wrapper = renderEdit({ offerDefault: true, isDefault: false });
      await flushPromises();
      // No hint while off; the outcome line appears once switched on, before Save.
      expect(wrapper.find('[data-test="oncall-team-form-default-hint"]').exists()).toBe(false);

      await toggle(wrapper).find('button, [role="switch"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-test="oncall-team-form-default-hint"]').text()).toBe(
        "Gets every alert no team owns",
      );
      expect(wrapper.emitted("saved")).toBeUndefined();
      await submit(wrapper);
      await flushPromises();
      expect(wrapper.emitted("saved")?.[0]).toEqual(["t1", true]);
    });

    it("saves without nominating when left off", async () => {
      oncall.updateTeam.mockResolvedValue(axiosReply(TEAM));
      const wrapper = renderEdit({ offerDefault: true, isDefault: false });
      await flushPromises();
      await submit(wrapper);
      await flushPromises();
      expect(wrapper.emitted("saved")?.[0]).toEqual(["t1", false]);
    });

    /// The default can only move to another team, so its own switch is on, off-limits, and says how.
    it("is on and locked for the default team, saying how to change it", async () => {
      const wrapper = renderEdit({ offerDefault: true, isDefault: true });
      await flushPromises();
      const control = toggle(wrapper).find('[role="switch"]');
      expect(control.attributes("aria-checked")).toBe("true");
      expect(control.attributes("disabled")).toBeDefined();
      expect(wrapper.find('[data-test="oncall-team-form-default-hint"]').text()).toBe(
        "Make another team the default first",
      );
    });
  });

  it("keeps Save on the edit drawer", async () => {
    const wrapper = render({ id: "t1", name: "Payments", timezone: "UTC" });
    await flushPromises();

    expect(wrapper.findComponent({ name: "ODrawer" }).props("primaryButtonLabel")).toBe("Save");
  });

  it("fills the picker with the whole org in one click", async () => {
    const wrapper = render();
    await flushPromises();

    await wrapper.find('[data-test="oncall-team-form-add-everyone"]').trigger("click");
    await flushPromises();

    const form = wrapper.findComponent({ name: "OForm" }).vm.form;
    expect(form.state.values.members).toEqual(["ana@o2.ai", "bob@o2.ai"]);
  });

  // The picker reads the IAM list's own cache entry, so reopening the drawer costs nothing.
  it("serves the org's users to a reopen from the cache", async () => {
    const wrapper = render();
    await flushPromises();
    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await flushPromises();

    expect(users.orgUsers).toHaveBeenCalledTimes(1);
  });
});
