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

import OnCallPolicyEditor from "@/components/oncall/OnCallPolicyEditor.vue";
import { queryClient } from "@/composables/query/queryClient";
import { resetOnCallPermissions } from "@/composables/useOnCallPermissions";
import i18n from "@/locales";
import destinationService from "@/services/alert_destination";
import oncallService from "@/services/oncall";
import store from "@/test/unit/helpers/store";
import type { Contact, OnCallPolicy } from "@/ts/interfaces/oncall";
import { axiosReply } from "@/test/unit/helpers/mockService";

vi.mock("@/services/oncall", () => ({
  default: {
    setPolicy: vi.fn(),
    listMembers: vi.fn(),
    whoIsOnCall: vi.fn(),
    getTeamChannel: vi.fn(),
    setTeamChannel: vi.fn(),
    getContact: vi.fn(),
    teamReachability: vi.fn(),
  },
}));
vi.mock("@/services/alert_destination", () => ({ default: { list: vi.fn() } }));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  toast,
}));

const push = vi.fn();
vi.mock("vue-router", () => ({
  useRouter: () => ({ push }),
  onBeforeRouteLeave: vi.fn(),
  onBeforeRouteUpdate: vi.fn(),
}));

const service = vi.mocked(oncallService);
const destinations = vi.mocked(destinationService);

const stubs = {
  ODrawer: {
    name: "ODrawer",
    props: ["open"],
    template: `<div v-if="open"><slot /><slot name="footer" /></div>`,
  },
  OTag: { name: "OTag", template: "<span><slot /></span>" },
  OButton: {
    name: "OButton",
    props: ["disabled"],
    template: `<button :disabled="disabled"><slot /></button>`,
  },
  OSelect: {
    name: "OSelect",
    props: ["modelValue", "options"],
    emits: ["update:modelValue"],
    template: "<select />",
  },
  OCheckbox: {
    name: "OCheckbox",
    props: ["modelValue", "label", "disabled"],
    template: `<label><input type="checkbox" :checked="modelValue" :disabled="disabled" />{{ label }}</label>`,
  },
  /// Delivery and AI triage are tabs now. These stubs render every tab's
  /// label and every panel's body regardless of which is "active" — that
  /// switching behaviour is OTabs/OTabPanels' own and is tested there; here
  /// it would only hide the controls these tests are about.
  OTabs: { name: "OTabs", template: `<div><slot /></div>` },
  OTab: { name: "OTab", template: `<div><slot /></div>` },
  OTabPanels: { name: "OTabPanels", template: `<div><slot /></div>` },
  OTabPanel: { name: "OTabPanel", template: `<div><slot /></div>` },
};

/// **The shape the server actually sends** — D-33 in the defect register. This
/// fixture carried a `level: "primary"` field the type dropped long ago and no
/// `targets` array, which `LadderStep` requires on both sides of the wire. So
/// every test here drove a policy the server would answer 400 to, and the
/// editor's own `step.targets` reads had nothing to read.
/// The team's rotations. A level stores an id, so a chip can only be read back
/// as a name when the editor is told which rotations exist.
const ROTATIONS = [{ id: "rot_primary", name: "Primary", shift_rules: [] }];

const policy: OnCallPolicy = {
  id: "pol_1",
  org_id: "default",
  team_id: "team_1",
  rungs: [
    {
      priority: 1,
      steps: [{ after_micros: 0, targets: [{ kind: "rotation", rotation_id: "rot_primary" }] }],
      channels: ["email"],
    },
    { priority: 4, steps: [], channels: [] },
  ],
};

function contact(provider: boolean): Contact {
  return {
    unverified: [],
    phone_is_pageable: false,
    phone_provider_available: provider,
    press4_available: false,
  };
}

function render() {
  return mount(OnCallPolicyEditor, {
    props: { teamId: "team_1", policy, open: true, rotations: ROTATIONS },
    global: { plugins: [i18n, store], stubs },
  });
}

describe("OnCallPolicyEditor", () => {
  beforeEach(() => {
    // A draft one test leaves behind would open the restore dialog on the next open.
    localStorage.clear();
    service.getTeamChannel.mockResolvedValue({
      data: { team_id: "team_1", destinations: ["slack-eng"], source: "policy" },
    } as any);
    resetOnCallPermissions();
    vi.clearAllMocks();
    service.setPolicy.mockResolvedValue({ data: {} } as any);
    service.getContact.mockResolvedValue({ data: contact(true) } as any);
    service.teamReachability.mockReturnValue(new Promise(() => {}));
  });
  afterEach(() => {
    delete store.state.zoConfig.oncall_push_on;
  });

  it.each(["getContact", "getTeamChannel", "listMembers", "whoIsOnCall"] as const)(
    "tells the page when the license refuses %s",
    async (read) => {
      queryClient.clear();
      service[read].mockRejectedValueOnce({
        response: { status: 403, data: { code: 40001, error_detail: "oncall" } },
      });
      const wrapper = render();
      await flushPromises();

      expect(wrapper.emitted("licenseDenied")).toEqual([[["oncall"]]]);
    },
  );

  it("offers the deliverable channels in the order Email, Mobile app, SMS, Voice call, Chat / webhook", async () => {
    store.state.zoConfig.oncall_push_on = true;
    const wrapper = render();
    await flushPromises();

    const ticks = wrapper
      .findAll('[data-test^="oncall-policy-channel-1-"]')
      .map((el) => [el.attributes("data-test"), el.text()]);
    expect(ticks).toEqual([
      ["oncall-policy-channel-1-email", "Email"],
      ["oncall-policy-channel-1-push", "Mobile app"],
      ["oncall-policy-channel-1-sms", "SMS"],
      ["oncall-policy-channel-1-voice", "Voice call"],
      ["oncall-policy-channel-1-webhook", "Chat / webhook"],
    ]);
  });

  /// MP-3, A6-R7: Mobile app never pages without Email; the box shows exactly while push is on.
  describe("the Mobile app tick", () => {
    const withPush = {
      ...policy,
      rungs: [policy.rungs[0], { ...policy.rungs[1], channels: ["email", "push"] }],
    } as OnCallPolicy;
    const renderWith = (p: OnCallPolicy) =>
      mount(OnCallPolicyEditor, {
        props: { teamId: "team_1", policy: p, open: true, rotations: ROTATIONS },
        global: { plugins: [i18n, store], stubs },
      });
    const box = (wrapper: ReturnType<typeof renderWith>, channel: string) =>
      wrapper.findComponent(`[data-test="oncall-policy-channel-1-${channel}"]`);
    beforeEach(() => {
      store.state.zoConfig.oncall_push_on = true;
    });

    beforeEach(() => queryClient.clear());
    const member = (verified: number) => ({
      user_email: `m${verified}@o2.ai`,
      push: { devices: verified, verified, not_loud: 0, signed_out: 0, signs_out_at: null },
    });
    const reachable = (push_on: boolean, members = [member(1), member(0)]) =>
      service.teamReachability.mockResolvedValue({ data: { push_on, members } } as any);
    const input = (wrapper: ReturnType<typeof renderWith>) =>
      wrapper.find('[data-test="oncall-policy-channel-1-push"] input');
    const hint = (wrapper: ReturnType<typeof renderWith>) =>
      wrapper.find('[data-test="oncall-policy-push-hint"]');
    const off = (wrapper: ReturnType<typeof renderWith>) =>
      wrapper.find('[data-test="oncall-policy-push-off"]');

    it("is shown and enabled, with no hint, while reachability is loading", async () => {
      const wrapper = renderWith(policy);
      await flushPromises();
      expect(input(wrapper).attributes("disabled")).toBeUndefined();
      expect(hint(wrapper).exists()).toBe(false);
      expect(off(wrapper).exists()).toBe(false);
    });

    it("counts the members with the app while the priority lacks it", async () => {
      reachable(true);
      const wrapper = renderWith(policy);
      await flushPromises();
      expect(hint(wrapper).text()).toBe("1 of 2 members have the OpenObserve app set up");
      expect(input(wrapper).attributes("disabled")).toBeUndefined();
    });

    it("has no hint when nobody has the app or the priority already has it", async () => {
      reachable(true, [member(0)]);
      const none = renderWith(policy);
      await flushPromises();
      expect(hint(none).exists()).toBe(false);

      queryClient.clear();
      reachable(true);
      const ticked = renderWith(withPush);
      await flushPromises();
      ticked.find('[data-test="oncall-policy-priority-4"]').trigger("click");
      await flushPromises();
      expect(hint(ticked).exists()).toBe(false);
    });

    /// The deployment's oncall_push_on is the one signal; reachability's push_on gates nothing.
    it("stays enabled with no off line when reachability says push is off", async () => {
      reachable(false);
      const wrapper = renderWith(policy);
      await flushPromises();
      expect(input(wrapper).attributes("disabled")).toBeUndefined();
      expect(off(wrapper).exists()).toBe(false);
    });

    /// While push is off the editor reads as before Mobile app existed, and a save keeps a stored tick.
    describe.each([false, undefined])("while oncall_push_on is %s", (pushOn) => {
      const p1Push = {
        ...policy,
        rungs: [{ ...policy.rungs[0], channels: ["email", "push"] }, policy.rungs[1]],
      } as OnCallPolicy;
      beforeEach(() => {
        store.state.zoConfig.oncall_push_on = pushOn;
      });

      it("hides the box with no stored tick", async () => {
        const wrapper = renderWith(policy);
        await flushPromises();
        expect(box(wrapper, "push").exists()).toBe(false);
        expect(off(wrapper).exists()).toBe(false);
      });

      /// A stored tick stays untickable, else its Email warning could never clear.
      it("shows a stored tick with the off line, leaves Email unlocked, and clears the warning once unticked", async () => {
        const wrapper = renderWith(p1Push);
        await flushPromises();
        expect(input(wrapper).attributes("disabled")).toBeUndefined();
        expect(off(wrapper).text()).toBe("Mobile app paging is turned off for this deployment");
        expect(wrapper.find('[data-test="oncall-policy-email-locked-push"]').exists()).toBe(false);
        const email = wrapper.find('[data-test="oncall-policy-channel-1-email"] input');
        expect(email.attributes("disabled")).toBeUndefined();
        const warning = () => wrapper.find('[data-test="oncall-policy-phone-without-email"]');

        box(wrapper, "email").vm.$emit("update:modelValue", false);
        await flushPromises();
        expect(warning().exists()).toBe(true);
        box(wrapper, "push").vm.$emit("update:modelValue", false);
        await flushPromises();
        expect(warning().exists()).toBe(false);
        expect(box(wrapper, "push").exists()).toBe(true);
      });

      it("shows no reachability line and reads no reachability", async () => {
        reachable(true);
        const before = service.teamReachability.mock.calls.length;
        const wrapper = renderWith(policy);
        await flushPromises();
        expect(hint(wrapper).exists()).toBe(false);
        expect(off(wrapper).exists()).toBe(false);
        expect(service.teamReachability.mock.calls.length).toBe(before);
      });

      it("keeps the stored push channel in the saved body", async () => {
        const wrapper = renderWith(p1Push);
        await flushPromises();
        await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
        await flushPromises();
        expect(service.setPolicy).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              rungs: expect.arrayContaining([
                expect.objectContaining({ priority: 1, channels: ["email", "push"] }),
              ]),
            }),
          }),
        );
      });
    });

    it("sits after Email when any priority of the loaded policy has push", async () => {
      const wrapper = renderWith(withPush);
      await flushPromises();
      const ticks = wrapper
        .findAll('[data-test^="oncall-policy-channel-1-"]')
        .map((el) => el.attributes("data-test"));
      expect(ticks.slice(0, 2)).toEqual([
        "oncall-policy-channel-1-email",
        "oncall-policy-channel-1-push",
      ]);
      expect(box(wrapper, "push").text()).toBe("Mobile app");
    });

    it("ticks and locks Email with the reason", async () => {
      const wrapper = renderWith(withPush);
      await flushPromises();
      box(wrapper, "email").vm.$emit("update:modelValue", false);
      box(wrapper, "push").vm.$emit("update:modelValue", true);
      await flushPromises();

      const email = wrapper.find('[data-test="oncall-policy-channel-1-email"] input');
      expect((email.element as HTMLInputElement).checked).toBe(true);
      expect(email.attributes("disabled")).toBeDefined();
      expect(wrapper.find('[data-test="oncall-policy-email-locked"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="oncall-policy-email-locked-push"]').text()).toBe(
        "Email stays on with the mobile app: people without the app on a phone still get the email.",
      );
    });
  });

  /// DM-2: Slack is offered only while the org has Slack on, and never pages without Email.
  describe("the Slack tick", () => {
    const tick = async (wrapper: ReturnType<typeof render>, channel: string, on: boolean) => {
      wrapper
        .findComponent(`[data-test="oncall-policy-channel-1-${channel}"]`)
        .vm.$emit("update:modelValue", on);
      await flushPromises();
    };
    const email = (wrapper: ReturnType<typeof render>) =>
      wrapper.find('[data-test="oncall-policy-channel-1-email"] input');
    const locked = (wrapper: ReturnType<typeof render>) =>
      wrapper.find('[data-test="oncall-policy-email-locked"]');

    afterEach(() => {
      store.state.zoConfig.slack_enabled = undefined;
    });

    it("sits after Email and Push while Slack is on for the org", async () => {
      store.state.zoConfig.slack_enabled = true;
      store.state.zoConfig.oncall_push_on = true;
      const wrapper = render();
      await flushPromises();

      const ticks = wrapper
        .findAll('[data-test^="oncall-policy-channel-1-"]')
        .map((el) => el.attributes("data-test"));
      expect(ticks).toEqual([
        "oncall-policy-channel-1-email",
        "oncall-policy-channel-1-push",
        "oncall-policy-channel-1-slack",
        "oncall-policy-channel-1-sms",
        "oncall-policy-channel-1-voice",
        "oncall-policy-channel-1-webhook",
      ]);
      expect(wrapper.find('[data-test="oncall-policy-channel-1-slack"]').text()).toBe("Slack");
    });

    it("ticks and locks Email with the reason, and unticking Slack unlocks Email still ticked", async () => {
      store.state.zoConfig.slack_enabled = true;
      const wrapper = render();
      await flushPromises();
      await tick(wrapper, "email", false);

      await tick(wrapper, "slack", true);
      expect((email(wrapper).element as HTMLInputElement).checked).toBe(true);
      expect(email(wrapper).attributes("disabled")).toBeDefined();
      expect(locked(wrapper).text()).toBe(
        "Email stays on with Slack: people without a linked Slack account still get the email.",
      );

      await tick(wrapper, "slack", false);
      expect((email(wrapper).element as HTMLInputElement).checked).toBe(true);
      expect(email(wrapper).attributes("disabled")).toBeUndefined();
      expect(locked(wrapper).exists()).toBe(false);
    });

    it("keeps a stored Slack tick while Slack is off so it can be unticked", async () => {
      const stored = { ...policy, rungs: [{ ...policy.rungs[0], channels: ["email", "slack"] }] };
      const wrapper = mount(OnCallPolicyEditor, {
        props: {
          teamId: "team_1",
          policy: stored as OnCallPolicy,
          open: true,
          rotations: ROTATIONS,
        },
        global: { plugins: [i18n, store], stubs },
      });
      await flushPromises();

      const slack = wrapper.find('[data-test="oncall-policy-channel-1-slack"] input');
      expect((slack.element as HTMLInputElement).checked).toBe(true);
      expect(email(wrapper).attributes("disabled")).toBeDefined();

      await tick(wrapper, "slack", false);
      expect(email(wrapper).attributes("disabled")).toBeUndefined();
    });

    /// DM-8: a Slack step is refused while a node runs another version; the server's words are shown.
    it("shows the server's 409 when a node is on another version", async () => {
      store.state.zoConfig.slack_enabled = true;
      service.setPolicy.mockRejectedValue({
        response: { status: 409, data: { message: "Upgrade every node first: node-b" } },
      });
      const wrapper = render();
      await flushPromises();
      await tick(wrapper, "slack", true);

      await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
      await flushPromises();

      expect(service.setPolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            rungs: expect.arrayContaining([
              expect.objectContaining({ priority: 1, channels: ["email", "slack"] }),
            ]),
          }),
        }),
      );
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ variant: "error", message: "Upgrade every node first: node-b" }),
      );
    });
  });

  /// U4, D13: said as soon as the tick changes; Save still goes to the server.
  describe("SMS and Voice without Email", () => {
    const tick = async (wrapper: ReturnType<typeof render>, channel: string, on: boolean) => {
      wrapper
        .findComponent(`[data-test="oncall-policy-channel-1-${channel}"]`)
        .vm.$emit("update:modelValue", on);
      await flushPromises();
    };
    const error = (wrapper: ReturnType<typeof render>) =>
      wrapper.find('[data-test="oncall-policy-phone-without-email"]');

    it("says Email is needed the moment Email is unticked under SMS", async () => {
      const wrapper = render();
      await flushPromises();
      await tick(wrapper, "sms", true);
      expect(error(wrapper).exists()).toBe(false);

      await tick(wrapper, "email", false);
      expect(error(wrapper).text()).toBe(
        "Texts, calls, Slack and the mobile app need Email too: people they cannot reach would get nothing.",
      );

      await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
      await flushPromises();
      expect(service.setPolicy).toHaveBeenCalled();
    });

    it("stays quiet on a priority with no steps, which the server accepts", async () => {
      const wrapper = mount(OnCallPolicyEditor, {
        props: { teamId: "team_1", policy, open: true, priority: 4 },
        global: { plugins: [i18n, store], stubs },
      });
      await flushPromises();
      wrapper
        .findComponent('[data-test="oncall-policy-channel-4-sms"]')
        .vm.$emit("update:modelValue", true);
      await flushPromises();

      expect(error(wrapper).exists()).toBe(false);
    });
  });

  /// U4: info, not a block; read from the caller's own contact, never `GET /telephony`.
  describe("the no-provider note", () => {
    const note = (wrapper: ReturnType<typeof render>) =>
      wrapper.find('[data-test="oncall-policy-no-provider"]');

    it("shows with a Telephony link when the org has no phone provider, and keeps the ticks", async () => {
      service.getContact.mockResolvedValue({ data: contact(false) } as any);
      const wrapper = render();
      await flushPromises();

      expect(note(wrapper).text()).toContain(
        "No phone provider is connected, so SMS and Voice are skipped and these pages go by email.",
      );
      expect(
        wrapper.find('[data-test="oncall-policy-channel-1-sms"] input').attributes("disabled"),
      ).toBeUndefined();

      await wrapper.find('[data-test="oncall-policy-telephony-link"]').trigger("click");
      expect(push).toHaveBeenCalledWith({
        name: "telephonySettings",
        query: { org_identifier: store.state.selectedOrganization.identifier },
      });
    });

    it("stays away when a provider is connected", async () => {
      const wrapper = render();
      await flushPromises();
      expect(note(wrapper).exists()).toBe(false);
    });
  });

  /// A10: rendered for everyone; the server's 403 is what closes them.
  it("latches the ticks and Save disabled after a 403 on save", async () => {
    service.setPolicy.mockRejectedValue({ response: { status: 403, data: {} } });
    const wrapper = render();
    await flushPromises();
    const sms = () => wrapper.find('[data-test="oncall-policy-channel-1-sms"] input');
    const save = () => wrapper.find('[data-test="oncall-policy-save"]');
    expect(sms().attributes("disabled")).toBeUndefined();

    await save().trigger("click");
    await flushPromises();

    expect(sms().attributes("disabled")).toBeDefined();
    expect(save().attributes("disabled")).toBeDefined();
  });

  it("shows a non-paging priority as paging nobody", async () => {
    const wrapper = render();
    await flushPromises();
    expect(wrapper.text()).toContain("Pages nobody");
  });

  /// A long ladder scrolls past the only thing saying which priority is being
  /// edited, so the chips live in their own bar rather than in the scroll flow.
  it("keeps the priority chips out of the scrolling body", async () => {
    const wrapper = render();
    await flushPromises();

    const bar = wrapper.find('[data-test="oncall-policy-priority-bar"]');
    expect(bar.exists()).toBe(true);
    expect(bar.classes()).toContain("sticky");
    expect(bar.find('[data-test="oncall-policy-priority-1"]').exists()).toBe(true);
  });

  // The chips carry the same priority colours the Pages list does.
  it("draws each priority chip with the shared priority badge", async () => {
    const wrapper = render();
    await flushPromises();
    const tag = wrapper
      .find('[data-test="oncall-policy-priority-1"]')
      .findComponent({ name: "OTag" });
    expect(tag.attributes("type")).toBe("alertPriority");
    expect(tag.attributes("value")).toBe("p1");
  });

  // A team's own channel list is said by the button that reverts it, not a chip.
  it("labels only an inherited team channel", async () => {
    service.getTeamChannel.mockResolvedValue(
      axiosReply({ team_id: "team_1", destinations: ["slack-eng"], source: "team" }),
    );
    const wrapper = render();
    await flushPromises();
    expect(wrapper.find('[data-test="oncall-team-channel-source"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="oncall-team-channel-clear"]').attributes("variant")).toBe(
      "outline",
    );
  });

  /// Reading P3 and pressing Edit has to land on P3. Opening on P1 asks the
  /// reader to re-find the ladder they were already looking at.
  describe("the priority the drawer opens on", () => {
    it("opens on the priority the reader had selected", async () => {
      const wrapper = mount(OnCallPolicyEditor, {
        props: { teamId: "team_1", policy, open: true, priority: 4 },
        global: { plugins: [i18n, store], stubs },
      });
      await flushPromises();

      expect(wrapper.find('[data-test="oncall-policy-add-step-4"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="oncall-policy-add-step-1"]').exists()).toBe(false);
    });

    /// The read view lists every priority; the policy only carries the ones
    /// with rungs. Asking for an absent one must not open an empty editor.
    it("falls back to a priority the policy actually has", async () => {
      // No P1 either, so landing on a real chip cannot be the default's doing.
      const wrapper = mount(OnCallPolicyEditor, {
        props: {
          teamId: "team_1",
          policy: { ...policy, rungs: [{ priority: 4, steps: [], channels: [] }] },
          open: true,
          priority: 3,
        },
        global: { plugins: [i18n, store], stubs },
      });
      await flushPromises();

      expect(wrapper.find('[data-test="oncall-policy-add-step-4"]').exists()).toBe(true);
    });

    /// The drawer stays mounted between visits, so the selection has to
    /// follow each open rather than only the first.
    it("re-selects on every open, not just the first", async () => {
      const wrapper = mount(OnCallPolicyEditor, {
        props: { teamId: "team_1", policy, open: true, priority: 1 },
        global: { plugins: [i18n, store], stubs },
      });
      await flushPromises();

      await wrapper.setProps({ open: false });
      await wrapper.setProps({ open: true, priority: 4 });
      await flushPromises();

      expect(wrapper.find('[data-test="oncall-policy-add-step-4"]').exists()).toBe(true);
    });
  });

  /// Ticking `webhook` says HOW to page; the destination says WHERE. Offering
  /// the channel without the target lets someone turn on a page that silently
  /// reaches nobody.
  describe("webhook destinations", () => {
    beforeEach(() => {
      destinations.list.mockResolvedValue({
        data: [{ name: "slack-oncall" }, { name: "pagerduty" }],
      } as any);
    });

    const webhookPolicy: OnCallPolicy = {
      ...policy,
      rungs: [
        {
          priority: 1,
          // Same D-33 shape as the fixture above: `level` was dropped from the
          // type long ago and `targets` is required on the wire.
          steps: [{ after_micros: 0, targets: [{ kind: "on_call_now" as const }] }],
          channels: ["webhook" as const],
        },
      ],
      destinations: ["slack-oncall"],
    };

    it("leaves Slack app destinations out of the picker (7.1)", async () => {
      destinations.list.mockResolvedValue({
        data: [{ name: "slack-oncall" }, { name: "sre-prod-slack", type: "slack_app" }],
      } as any);
      const wrapper = mount(OnCallPolicyEditor, {
        props: { teamId: "team_1", policy: webhookPolicy, open: true },
        global: { plugins: [i18n, store], stubs },
      });
      await flushPromises();
      const options = (wrapper.vm as any).destinationOptions.map((o: any) => o.value);
      expect(options).toEqual(["slack-oncall"]);
    });

    it("hides the picker when nothing pages by webhook", async () => {
      const wrapper = mount(OnCallPolicyEditor, {
        props: { teamId: "team_1", policy, open: true },
        global: { plugins: [i18n, store], stubs },
      });
      await flushPromises();

      expect(wrapper.find('[data-test="oncall-policy-destinations"]').exists()).toBe(false);
    });

    it("warns when the webhook channel has nowhere to go", async () => {
      const wrapper = mount(OnCallPolicyEditor, {
        props: { teamId: "team_1", policy: { ...webhookPolicy, destinations: [] }, open: true },
        global: { plugins: [i18n, store], stubs },
      });
      await flushPromises();

      expect(wrapper.find('[data-test="oncall-policy-destinations-warning"]').text()).toContain(
        "reach nobody",
      );
    });

    it("does not warn once a destination is chosen", async () => {
      const wrapper = mount(OnCallPolicyEditor, {
        props: { teamId: "team_1", policy: webhookPolicy, open: true },
        global: { plugins: [i18n, store], stubs },
      });
      await flushPromises();

      expect(wrapper.find('[data-test="oncall-policy-destinations-warning"]').exists()).toBe(false);
    });

    it("saves the destinations alongside the rungs", async () => {
      service.setPolicy.mockResolvedValue({ data: {} } as any);
      const wrapper = mount(OnCallPolicyEditor, {
        props: { teamId: "team_1", policy: webhookPolicy, open: true },
        global: { plugins: [i18n, store], stubs },
      });
      await flushPromises();

      await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
      await flushPromises();

      expect(service.setPolicy).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ destinations: ["slack-oncall"] }),
        }),
      );
    });

    it("saves the template override and null once cleared", async () => {
      service.setPolicy.mockResolvedValue({ data: {} } as any);
      const wrapper = mount(OnCallPolicyEditor, {
        props: { teamId: "team_1", policy: { ...webhookPolicy, template: "ops-card" }, open: true },
        global: {
          plugins: [i18n, store],
          stubs: {
            ...stubs,
            TemplateOverridePicker: {
              name: "TemplateOverridePicker",
              props: ["kind", "modelValue", "destinations"],
              template: "<div />",
            },
          },
        },
      });
      await flushPromises();
      const picker = wrapper.findComponent({ name: "TemplateOverridePicker" });
      expect(picker.props("kind")).toBe("on_call");
      expect(picker.props("modelValue")).toBe("ops-card");

      await picker.vm.$emit("update:modelValue", null);
      await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
      await flushPromises();
      expect(service.setPolicy).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ template: null }) }),
      );
    });

    it("tells the team once that an email destination now receives pages", async () => {
      destinations.list.mockResolvedValue({
        data: [{ name: "slack-oncall" }, { name: "ops-mail", type: "email" }],
      } as any);
      localStorage.removeItem("oncall-mail-banner:team_1");
      const mount_ = () =>
        mount(OnCallPolicyEditor, {
          props: {
            teamId: "team_1",
            policy: { ...webhookPolicy, destinations: ["slack-oncall", "ops-mail"] },
            open: true,
          },
          global: { plugins: [i18n, store], stubs },
        });
      const wrapper = mount_();
      await flushPromises();
      const banner = wrapper.find('[data-test="oncall-policy-mail-banner"]');
      expect(banner.text()).toContain("ops-mail");

      await wrapper.find('[data-test="oncall-policy-mail-banner-dismiss"]').trigger("click");
      expect(wrapper.find('[data-test="oncall-policy-mail-banner"]').exists()).toBe(false);
      const again = mount_();
      await flushPromises();
      expect(again.find('[data-test="oncall-policy-mail-banner"]').exists()).toBe(false);
    });

    /// The editor is still worth using when the destination list is unreachable.
    it("still renders when destinations cannot be loaded", async () => {
      destinations.list.mockRejectedValue(new Error("boom"));
      const wrapper = mount(OnCallPolicyEditor, {
        props: { teamId: "team_1", policy: webhookPolicy, open: true },
        global: { plugins: [i18n, store], stubs },
      });
      await flushPromises();

      expect(wrapper.find('[data-test="oncall-policy-save"]').exists()).toBe(true);
    });
  });

  /// A ladder built out of target kinds does not answer "who does this wake".
  it("names the people a rung would actually reach", async () => {
    service.whoIsOnCall.mockResolvedValue({
      data: [
        {
          rotation_id: "rot_primary",
          rotation_name: "Primary",
          rule: "Weekdays",
          user_email: "ana@o2.ai",
          next_user_email: "bob@o2.ai",
        },
      ],
    } as any);
    const wrapper = mount(OnCallPolicyEditor, {
      props: {
        teamId: "team_1",
        rotations: ROTATIONS,
        policy: {
          ...policy,
          rungs: [
            {
              priority: 1,
              channels: ["email"],
              steps: [
                { after_micros: 0, targets: [{ kind: "rotation", rotation_id: "rot_primary" }] },
              ],
            },
          ],
        },
        open: true,
      },
      global: { plugins: [i18n, store], stubs },
    });
    await flushPromises();

    expect(wrapper.find('[data-test="oncall-policy-preview-1"]').text()).toContain("ana@o2.ai");
  });

  /// The failure worth seeing before a save: configured, and wakes nobody.
  it("warns when a rung resolves to nobody", async () => {
    service.whoIsOnCall.mockResolvedValue({
      data: [{ rotation: "Solo", user_email: "ana@o2.ai", next_user_email: null }],
    } as any);
    const wrapper = mount(OnCallPolicyEditor, {
      props: {
        teamId: "team_1",
        policy: {
          ...policy,
          rungs: [
            {
              priority: 1,
              channels: ["email"],
              steps: [{ after_micros: 0, targets: [{ kind: "next_on_call" }] }],
            },
          ],
        },
        open: true,
      },
      global: { plugins: [i18n, store], stubs },
    });
    await flushPromises();

    expect(wrapper.find('[data-test="oncall-policy-preview-nobody-1-0"]').exists()).toBe(true);
  });

  // The connector edits the WAIT between neighbours; the model stores
  // absolute offsets. Changing one wait shifts that rung and everything below
  // it, preserving the later gaps — pulling a wait in must not stretch the
  // rest of the ladder.
  it("shifts the rungs below when a wait between rungs changes", async () => {
    const threeRungs: OnCallPolicy = {
      ...policy,
      rungs: [
        {
          priority: 1,
          steps: [
            { after_micros: 0, targets: [{ kind: "on_call_now" }] },
            { after_micros: 5 * 60_000_000, targets: [{ kind: "next_on_call" }] },
            { after_micros: 15 * 60_000_000, targets: [{ kind: "whole_team" }] },
          ],
          channels: ["email"],
        },
      ],
    };
    const wrapper = mount(OnCallPolicyEditor, {
      props: { teamId: "team_1", policy: threeRungs, open: true },
      global: { plugins: [i18n, store], stubs },
    });
    await flushPromises();

    // The 5m wait before rung 2 becomes 1m: rung 2 lands at +1m and rung 3
    // keeps its 10m spacing, landing at +11m.
    wrapper
      .findComponent('[data-test="oncall-policy-step-delay-1-1"]')
      .vm.$emit("update:modelValue", 1 * 60_000_000);
    await flushPromises();

    const text = wrapper.text();
    expect(text).toContain("+1m");
    expect(text).toContain("+11m");
    expect(text).not.toContain("+15m");
  });

  // Removing a rung pulls the ones below up by its wait — the ladder gets
  // shorter, not sparser.
  it("closes the gap a removed rung leaves behind", async () => {
    const threeRungs: OnCallPolicy = {
      ...policy,
      rungs: [
        {
          priority: 1,
          steps: [
            { after_micros: 0, targets: [{ kind: "on_call_now" }] },
            { after_micros: 5 * 60_000_000, targets: [{ kind: "next_on_call" }] },
            { after_micros: 15 * 60_000_000, targets: [{ kind: "whole_team" }] },
          ],
          channels: ["email"],
        },
      ],
    };
    const wrapper = mount(OnCallPolicyEditor, {
      props: { teamId: "team_1", policy: threeRungs, open: true },
      global: { plugins: [i18n, store], stubs },
    });
    await flushPromises();

    await wrapper.find('[data-test="oncall-policy-remove-rung-1-1"]').trigger("click");

    const text = wrapper.text();
    expect(text).toContain("+10m");
    expect(text).not.toContain("+15m");
  });
  /// C15/C16. `source` is the point: precedence must be visible, or "I set
  /// the team channel and pages still go to the old room" is unanswerable.
  describe("the team channel", () => {
    it("names where the current answer came from", async () => {
      const wrapper = render();
      await flushPromises();
      expect(wrapper.find('[data-test="oncall-team-channel-source"]').text()).toContain(
        "from the policy",
      );
    });

    /// null and [] are different facts on the wire: back-to-policy versus
    /// silence-on-purpose. Two controls, two payloads.
    it("clears back to the policy with null, never an empty array", async () => {
      service.getTeamChannel.mockResolvedValue({
        data: { team_id: "team_1", destinations: ["slack-eng"], source: "team" },
      } as any);
      service.setTeamChannel.mockResolvedValue({
        data: { team_id: "team_1", destinations: [], source: "policy" },
      } as any);
      const wrapper = render();
      await flushPromises();

      // "Use the policy's list" is part of the draft, written by the one Save.
      await wrapper.find('[data-test="oncall-team-channel-clear"]').trigger("click");
      await flushPromises();
      expect(service.setTeamChannel).not.toHaveBeenCalled();
      expect(wrapper.find('[data-test="oncall-team-channel-source"]').text()).toContain(
        "from the policy",
      );

      await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
      await flushPromises();
      expect(service.setTeamChannel).toHaveBeenCalledWith(
        expect.objectContaining({ data: { destinations: null } }),
      );
    });

    it("says so when the team's channel is empty on purpose", async () => {
      service.getTeamChannel.mockResolvedValue({
        data: { team_id: "team_1", destinations: [], source: "team" },
      } as any);
      const wrapper = render();
      await flushPromises();
      expect(wrapper.find('[data-test="oncall-team-channel-silent"]').exists()).toBe(true);
    });

    // S13: an empty list inherited from the policy is not the team's choice, so it is not called one.
    it("does not call an inherited empty list empty on purpose", async () => {
      service.getTeamChannel.mockResolvedValue({
        data: { team_id: "team_1", destinations: [], source: "policy" },
      } as any);
      const wrapper = render();
      await flushPromises();
      expect(wrapper.find('[data-test="oncall-team-channel-silent"]').exists()).toBe(false);
    });

    // Room posts use policy.template, so the override picker is not gated on a webhook rung alone.
    describe("the template override for room posts", () => {
      const pickerStub = {
        TemplateOverridePicker: {
          name: "TemplateOverridePicker",
          props: ["kind", "modelValue", "destinations"],
          template: "<div />",
        },
      };
      const mountWithPicker = (p: OnCallPolicy = policy) =>
        mount(OnCallPolicyEditor, {
          props: { teamId: "team_1", policy: p, open: true, rotations: ROTATIONS },
          global: { plugins: [i18n, store], stubs: { ...stubs, ...pickerStub } },
        });

      it("shows the picker for the team's own room without a webhook rung", async () => {
        destinations.list.mockResolvedValue({ data: [{ name: "slack-eng", type: "http" }] } as any);
        service.getTeamChannel.mockResolvedValue({
          data: { team_id: "team_1", destinations: ["slack-eng"], source: "team" },
        } as any);
        const wrapper = mountWithPicker();
        await flushPromises();

        expect(wrapper.find('[data-test="oncall-policy-template"]').exists()).toBe(true);
        const picker = wrapper.findComponent({ name: "TemplateOverridePicker" });
        expect(picker.props("destinations")).toEqual([{ name: "slack-eng", type: "http" }]);
      });

      it("shows the picker when the room falls back to the policy's destinations", async () => {
        service.getTeamChannel.mockResolvedValue({
          data: { team_id: "team_1", destinations: ["ops-hook"], source: "policy" },
        } as any);
        const wrapper = mountWithPicker({ ...policy, destinations: ["ops-hook"] });
        await flushPromises();

        expect(wrapper.find('[data-test="oncall-policy-template"]').exists()).toBe(true);
      });

      it("hides the picker when no rung pages by webhook and the room is empty", async () => {
        service.getTeamChannel.mockResolvedValue({
          data: { team_id: "team_1", destinations: [], source: "team" },
        } as any);
        const wrapper = mountWithPicker();
        await flushPromises();

        expect(wrapper.find('[data-test="oncall-policy-template"]').exists()).toBe(false);
      });

      // B5: a hidden picker releases the override, but only once the room is known to be empty.
      const saveWith = async (wrapper: any) => {
        await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
        await flushPromises();
        return (service.setPolicy.mock.calls.at(-1)?.[0] as any)?.data;
      };

      it("sends null when the picker is hidden for a confirmed empty room", async () => {
        service.getTeamChannel.mockResolvedValue({
          data: { team_id: "team_1", destinations: [], source: "team" },
        } as any);
        const wrapper = mountWithPicker({ ...policy, template: "ops-card" });
        await flushPromises();
        expect((await saveWith(wrapper)).template).toBeNull();
      });

      it("keeps the override when Save runs while the team channel read is pending", async () => {
        service.getTeamChannel.mockReturnValue(new Promise(() => {}) as any);
        const wrapper = mountWithPicker({ ...policy, template: "ops-card" });
        await flushPromises();
        expect(wrapper.find('[data-test="oncall-policy-template"]').exists()).toBe(false);
        expect((await saveWith(wrapper)).template).toBe("ops-card");
      });

      it("keeps the override when the team channel read failed", async () => {
        service.getTeamChannel.mockRejectedValue({ response: { status: 500 } });
        const wrapper = mountWithPicker({ ...policy, template: "ops-card" });
        await flushPromises();
        expect((await saveWith(wrapper)).template).toBe("ops-card");
      });

      const emptyTheRoom = async (wrapper: any) => {
        const channelSelect = wrapper
          .findAllComponents({ name: "OSelect" })
          .find((c: any) => c.attributes("data-test") === "oncall-team-channel-select");
        await channelSelect!.vm.$emit("update:modelValue", []);
        await flushPromises();
      };

      it("releases the override once the saved channel empties the room", async () => {
        service.getTeamChannel.mockResolvedValue({
          data: { team_id: "team_1", destinations: ["slack-eng"], source: "team" },
        } as any);
        service.setTeamChannel.mockResolvedValue({
          data: { team_id: "team_1", destinations: [], source: "team" },
        } as any);
        const wrapper = mountWithPicker({ ...policy, template: "ops-card" });
        await flushPromises();
        await emptyTheRoom(wrapper);
        expect(wrapper.find('[data-test="oncall-policy-template"]').exists()).toBe(false);
        expect((await saveWith(wrapper)).template).toBeNull();
        const sent = service.setPolicy.mock.calls.map((c: any) => c[0].data.template);
        expect(sent).toEqual(["ops-card", null]);
        expect(wrapper.emitted("saved")).toHaveLength(1);
      });

      it("keeps the override when the channel write that empties the room fails", async () => {
        service.getTeamChannel.mockResolvedValue({
          data: { team_id: "team_1", destinations: ["slack-eng"], source: "team" },
        } as any);
        service.setTeamChannel.mockRejectedValue({ response: { status: 500 } });
        const wrapper = mountWithPicker({ ...policy, template: "ops-card" });
        await flushPromises();
        await emptyTheRoom(wrapper);
        expect((await saveWith(wrapper)).template).toBe("ops-card");
        expect(service.setPolicy).toHaveBeenCalledTimes(1);
        expect(wrapper.emitted("saved")).toBeUndefined();
      });

      it("ignores an older team channel read that lands after a newer one", async () => {
        let resolveFirst: (v: any) => void = () => {};
        service.getTeamChannel
          .mockReturnValueOnce(new Promise((r) => (resolveFirst = r)) as any)
          .mockReturnValueOnce(new Promise(() => {}) as any);
        const wrapper = mountWithPicker({ ...policy, template: "ops-card" });
        await flushPromises();
        await wrapper.setProps({ open: false });
        await wrapper.setProps({ open: true });
        await flushPromises();
        resolveFirst({ data: { team_id: "team_1", destinations: [], source: "team" } });
        await flushPromises();
        expect((await saveWith(wrapper)).template).toBe("ops-card");
      });

      // B1: the server's binding refusal shows under the picker until the pick changes.
      it("passes a refused template's reason to the picker and clears it on a new pick", async () => {
        service.getTeamChannel.mockResolvedValue({
          data: { team_id: "team_1", destinations: ["slack-eng"], source: "team" },
        } as any);
        service.setPolicy.mockRejectedValue({
          response: {
            status: 400,
            data: { message: "template 'ops-card' does not apply to on_call" },
          },
        });
        const wrapper = mount(OnCallPolicyEditor, {
          props: {
            teamId: "team_1",
            policy: { ...policy, template: "ops-card" },
            open: true,
            rotations: ROTATIONS,
          },
          global: {
            plugins: [i18n, store],
            stubs: {
              ...stubs,
              TemplateOverridePicker: {
                name: "TemplateOverridePicker",
                props: ["kind", "modelValue", "destinations", "serverError"],
                template: "<div />",
              },
            },
          },
        });
        await flushPromises();
        await saveWith(wrapper);
        const picker = wrapper.findComponent({ name: "TemplateOverridePicker" });
        expect(picker.props("serverError")).toBe("template 'ops-card' does not apply to on_call");

        await picker.vm.$emit("update:modelValue", null);
        await flushPromises();
        expect(picker.props("serverError")).toBeNull();
      });
    });

    /// RO-1: the Slack card sits under the team channel; its changes are written at once.
    describe("the Slack channel", () => {
      const SLACK_READ = {
        team_id: "team_1",
        destinations: ["slack-eng"],
        source: "team",
        slack_channel_set: true,
        slack_channel_name: "pay",
        slack_same_room_destination: null,
        slack_native: true,
        slack_connected: true,
        slack_unavailable_reason: null,
        slack_post_problem: null,
      };
      const card = (wrapper: any) => wrapper.findComponent({ name: "OnCallTeamSlackChannel" });

      afterEach(() => {
        store.state.zoConfig.slack_enabled = undefined;
      });

      it("is hidden while Slack is off for the org", async () => {
        service.getTeamChannel.mockResolvedValue({ data: SLACK_READ } as any);
        const wrapper = render();
        await flushPromises();
        expect(card(wrapper).exists()).toBe(false);
      });

      it("sends the card's change with the team's stored list, keeping the draft", async () => {
        store.state.zoConfig.slack_enabled = true;
        service.getTeamChannel.mockResolvedValue({ data: SLACK_READ } as any);
        service.setTeamChannel.mockResolvedValue({
          data: { ...SLACK_READ, slack_same_room_destination: "slack-eng" },
        } as any);
        const wrapper = mount(OnCallPolicyEditor, {
          props: { teamId: "team_1", policy, open: true, teamName: "Payments" },
          global: { plugins: [i18n, store], stubs },
        });
        await flushPromises();
        expect(card(wrapper).props("teamName")).toBe("Payments");

        wrapper
          .findComponent('[data-test="oncall-team-channel-select"]')
          .vm.$emit("update:modelValue", ["slack-ops"]);
        card(wrapper).vm.$emit("save", { slack_same_room_destination: "slack-eng" });
        await flushPromises();

        expect(service.setTeamChannel).toHaveBeenCalledWith(
          expect.objectContaining({
            data: { destinations: ["slack-eng"], slack_same_room_destination: "slack-eng" },
          }),
        );
        expect(card(wrapper).props("channel").slack_same_room_destination).toBe("slack-eng");
        expect(
          wrapper.findComponent('[data-test="oncall-team-channel-select"]').props("modelValue"),
        ).toEqual(["slack-ops"]);
      });

      it("sends null for a list the team inherits from the policy", async () => {
        store.state.zoConfig.slack_enabled = true;
        service.getTeamChannel.mockResolvedValue({
          data: { ...SLACK_READ, source: "policy" },
        } as any);
        service.setTeamChannel.mockResolvedValue({ data: SLACK_READ } as any);
        const wrapper = render();
        await flushPromises();

        card(wrapper).vm.$emit("save", { clear_slack: true });
        await flushPromises();

        expect(service.setTeamChannel).toHaveBeenCalledWith(
          expect.objectContaining({ data: { destinations: null, clear_slack: true } }),
        );
      });

      it("names a refused change", async () => {
        store.state.zoConfig.slack_enabled = true;
        service.getTeamChannel.mockResolvedValue({ data: SLACK_READ } as any);
        service.setTeamChannel.mockRejectedValue({
          response: { status: 400, data: { message: "not one of the team's destinations" } },
        });
        const wrapper = render();
        await flushPromises();

        card(wrapper).vm.$emit("save", { slack_same_room_destination: "x" });
        await flushPromises();

        expect(toast).toHaveBeenLastCalledWith(
          expect.objectContaining({
            variant: "error",
            message: "not one of the team's destinations",
          }),
        );
      });
    });

    // S13: one Save in the drawer, writing the channel only when it changed.
    describe("one Save", () => {
      const channelSelect = (wrapper: any) =>
        wrapper.findComponent('[data-test="oncall-team-channel-select"]');

      it("has no second Save beside the channel", async () => {
        const wrapper = render();
        await flushPromises();
        expect(wrapper.find('[data-test="oncall-team-channel-save"]').exists()).toBe(false);
      });

      it("writes the policy, then the changed channel", async () => {
        service.setTeamChannel.mockResolvedValue({
          data: { team_id: "team_1", destinations: ["slack-ops"], source: "team" },
        } as any);
        const wrapper = render();
        await flushPromises();
        channelSelect(wrapper).vm.$emit("update:modelValue", ["slack-ops"]);
        await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
        await flushPromises();

        expect(service.setPolicy).toHaveBeenCalledOnce();
        expect(service.setTeamChannel).toHaveBeenCalledWith(
          expect.objectContaining({ data: { destinations: ["slack-ops"] } }),
        );
        expect(service.setPolicy.mock.invocationCallOrder[0]).toBeLessThan(
          service.setTeamChannel.mock.invocationCallOrder[0],
        );
        expect(wrapper.emitted("saved")).toHaveLength(1);
      });

      it("leaves an untouched channel alone", async () => {
        const wrapper = render();
        await flushPromises();
        await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
        await flushPromises();

        expect(service.setPolicy).toHaveBeenCalledOnce();
        expect(service.setTeamChannel).not.toHaveBeenCalled();
      });

      it("stays open and names the part that did not save", async () => {
        service.setTeamChannel.mockRejectedValue(new Error("boom"));
        const wrapper = render();
        await flushPromises();
        channelSelect(wrapper).vm.$emit("update:modelValue", ["slack-ops"]);
        await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
        await flushPromises();

        expect(service.setPolicy).toHaveBeenCalledOnce();
        expect(wrapper.emitted("saved")).toBeUndefined();
        // The ladder behind the drawer is stale now, so the parent is told to re-read it.
        expect(wrapper.emitted("policy-written")).toHaveLength(1);
        expect(toast).toHaveBeenLastCalledWith(
          expect.objectContaining({
            variant: "error",
            message: "The policy saved, but the team channel did not. Save again to retry it.",
          }),
        );
      });
    });
  });
});

/// **Five reads went out on every re-open.** The drawer stays mounted between
/// visits, so the roster and the rotation were paid for again each time the
/// reader flipped back. The team channel is the exception on purpose: the draft
/// beside it is seeded from that answer and saved back, so it must not be stale.
describe("re-opening the drawer", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    service.getTeamChannel.mockResolvedValue({
      data: { team_id: "team_1", destinations: [], source: "policy" },
    } as any);
    service.listMembers.mockResolvedValue({ data: [{ user_email: "ana@o2.ai" }] } as any);
    service.whoIsOnCall.mockResolvedValue({ data: [] } as any);
    destinations.list.mockResolvedValue({ data: [{ name: "slack-eng" }] } as any);
  });

  // The picker reads the alert destinations list the alert form already caches.
  it("serves the destination picker from the cache on a re-open", async () => {
    const wrapper = render();
    await flushPromises();
    expect(destinations.list).toHaveBeenCalledTimes(1);

    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await flushPromises();

    expect(destinations.list).toHaveBeenCalledTimes(1);
    expect(destinations.list).toHaveBeenCalledWith(expect.objectContaining({ module: "alert" }));
  });

  it("serves the roster from the cache and still re-reads the team channel", async () => {
    const wrapper = render();
    await flushPromises();

    expect(service.listMembers).toHaveBeenCalledTimes(1);
    expect(service.whoIsOnCall).toHaveBeenCalledTimes(1);
    expect(service.getTeamChannel).toHaveBeenCalledTimes(1);

    await wrapper.setProps({ open: false });
    await wrapper.setProps({ open: true });
    await flushPromises();

    expect(service.listMembers).toHaveBeenCalledTimes(1);
    expect(service.whoIsOnCall).toHaveBeenCalledTimes(1);
    expect(service.getTeamChannel).toHaveBeenCalledTimes(2);
  });
});

/// **The three targets a rung could not name.** `TARGET_KINDS` offered five of
/// eight, so from 2026-08-18 — when every ≥2-person rotation gained a derived
/// secondary slot — there was a real, staffed, coverable position that no rung
/// in any ladder could page. The engine resolved it, the calendar drew it, the
/// cover dialog could hand it to somebody, and escalation could not reach it.
describe("targets that name a rotation", () => {
  /// Its own, because this block is a top-level `describe` and the suite above
  /// does not reach it — without this, `setPolicy.mock.calls[0]` is whichever
  /// test saved first, not this one's.
  beforeEach(() => {
    vi.clearAllMocks();
    service.getTeamChannel.mockResolvedValue({
      data: { team_id: "team_1", destinations: [], source: "policy" },
    } as any);
    service.setPolicy.mockResolvedValue({ data: {} } as any);
  });

  const rota = (id: string, name: string) => ({ id, name, shift_rules: [] });

  function renderWithRotations(rotations: { id: string; name: string; shift_rules: [] }[]) {
    return mount(OnCallPolicyEditor, {
      props: { teamId: "team_1", policy, open: true, rotations },
      global: { plugins: [i18n, store], stubs },
    });
  }

  const TWO = [rota("rot_primary", "Primary"), rota("rot_secondary", "Secondary")];

  const targetPicker = (wrapper: ReturnType<typeof renderWithRotations>) =>
    wrapper.findComponent('[data-test="oncall-policy-add-target-1-0"]');

  const kinds = (wrapper: ReturnType<typeof renderWithRotations>) =>
    (targetPicker(wrapper).props("options") as { value: string }[]).map((o) => o.value);

  /// The rung this suite edits, out of the payload the save actually sent.
  const savedTargets = () => {
    const { rungs } = (service.setPolicy.mock.calls.at(-1)![0] as any).data;
    return rungs.find((r: any) => r.priority === 1).steps[0].targets;
  };

  /// **Eight kinds became three.** Six of the old ones existed only to name a
  /// slot or to describe a derivation, and the picker offered "the on-call"
  /// beside "the primary on-call" — a distinction that did not exist. The
  /// fourth row is the same kind with `mode: "all"`, because "everyone on
  /// Platform" and "whoever is on call in Platform" are different errands.
  it("offers three kinds and the everyone-on variant, whatever the team staffs", async () => {
    const wrapper = renderWithRotations(TWO);
    await flushPromises();

    expect(kinds(wrapper)).toEqual(["rotation", "user", "whole_team", "rotation_all"]);

    // Not gated on how many rotations exist: naming the only one is meaningful.
    const one = renderWithRotations([rota("rot_primary", "Primary")]);
    await flushPromises();
    expect(kinds(one)).toEqual(["rotation", "user", "whole_team", "rotation_all"]);
  });

  /// A level pointed at a rotation the team does not have pages nobody and the
  /// ladder skips it in silence — the `level_names_a_rotation_that_does_not_exist`
  /// risk. Picking from the team's own schedule is how that never gets written.
  it("asks which rotation, offering only the ones this team staffs", async () => {
    const wrapper = renderWithRotations(TWO);
    await flushPromises();

    expect(wrapper.find('[data-test="oncall-policy-pick-rotation-1-0"]').exists()).toBe(false);

    targetPicker(wrapper).vm.$emit("update:modelValue", "rotation");
    await flushPromises();

    const picker = wrapper.findComponent('[data-test="oncall-policy-pick-rotation-1-0"]');
    expect(picker.exists()).toBe(true);
    // Offered by NAME, sent as the ID: a rotation is renameable, and a stored
    // policy must not start paging a different position because of a typo fix.
    expect(picker.props("options") as { label: string; value: string }[]).toEqual([
      { label: "Primary", value: "rot_primary" },
      { label: "Secondary", value: "rot_secondary" },
    ]);
  });

  /// `mode` is omitted from the wire when it is `on_call`, so a level written
  /// without it round-trips unchanged rather than gaining a field it never had.
  it("saves a rotation target by id, with no mode on the ordinary one", async () => {
    const wrapper = renderWithRotations(TWO);
    await flushPromises();

    targetPicker(wrapper).vm.$emit("update:modelValue", "rotation");
    await flushPromises();
    wrapper
      .findComponent('[data-test="oncall-policy-pick-rotation-1-0"]')
      .vm.$emit("update:modelValue", "rot_secondary");
    await flushPromises();

    await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
    await flushPromises();

    expect(savedTargets()).toContainEqual({ kind: "rotation", rotation_id: "rot_secondary" });
  });

  /// "Everyone on this rotation" is a MODE, not a fourth kind — which is why
  /// three kinds are enough.
  it("saves the everyone-on variant as the same kind with mode all", async () => {
    const wrapper = renderWithRotations(TWO);
    await flushPromises();

    targetPicker(wrapper).vm.$emit("update:modelValue", "rotation_all");
    await flushPromises();
    wrapper
      .findComponent('[data-test="oncall-policy-pick-rotation-1-0"]')
      .vm.$emit("update:modelValue", "rot_primary");
    await flushPromises();

    await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
    await flushPromises();

    expect(savedTargets()).toContainEqual({
      kind: "rotation",
      rotation_id: "rot_primary",
      mode: "all",
    });
  });

  /// **Several targets on one step is now the ONLY way a level pages more than
  /// one person**, so the duplicate check has to be on the rotation, not the
  /// kind.
  it("allows two rotations on one step", async () => {
    const wrapper = renderWithRotations(TWO);
    await flushPromises();

    for (const id of ["rot_primary", "rot_secondary"]) {
      targetPicker(wrapper).vm.$emit("update:modelValue", "rotation");
      await flushPromises();
      wrapper
        .findComponent('[data-test="oncall-policy-pick-rotation-1-0"]')
        .vm.$emit("update:modelValue", id);
      await flushPromises();
    }

    await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
    await flushPromises();

    expect(savedTargets().filter((t: any) => t.kind === "rotation")).toHaveLength(2);
  });

  /// The same rotation and mode twice is one target. Written twice it pages the
  /// same person twice on one level, which reads on the timeline as a retry.
  /// Counted against `rot_secondary` alone: the fixture's step already names
  /// `rot_primary`, and that one is a different target.
  it("refuses the same rotation and mode twice", async () => {
    const wrapper = renderWithRotations(TWO);
    await flushPromises();

    for (let i = 0; i < 2; i++) {
      targetPicker(wrapper).vm.$emit("update:modelValue", "rotation");
      await flushPromises();
      wrapper
        .findComponent('[data-test="oncall-policy-pick-rotation-1-0"]')
        .vm.$emit("update:modelValue", "rot_secondary");
      await flushPromises();
    }

    await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
    await flushPromises();

    expect(savedTargets().filter((t: any) => t.rotation_id === "rot_secondary")).toHaveLength(1);
  });

  /// The same rotation in both modes is two different errands, so it is two
  /// targets rather than a duplicate.
  it("allows one rotation in both modes", async () => {
    const wrapper = renderWithRotations(TWO);
    await flushPromises();

    for (const kind of ["rotation", "rotation_all"]) {
      targetPicker(wrapper).vm.$emit("update:modelValue", kind);
      await flushPromises();
      wrapper
        .findComponent('[data-test="oncall-policy-pick-rotation-1-0"]')
        .vm.$emit("update:modelValue", "rot_primary");
      await flushPromises();
    }

    await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
    await flushPromises();

    expect(savedTargets().filter((t: any) => t.rotation_id === "rot_primary")).toHaveLength(2);
  });

  /// R8: a rotation lands on the open priority alone until "All priorities" is ticked.
  it("adds a rotation to the open priority only, unless All priorities is ticked", async () => {
    const twoPriorities: OnCallPolicy = {
      ...policy,
      rungs: [1, 2].map((priority) => ({
        priority,
        steps: [{ after_micros: 0, targets: [{ kind: "user", email: "ana@o2.ai" }] }],
        channels: ["email"],
      })),
    };
    const wrapper = mount(OnCallPolicyEditor, {
      props: { teamId: "team_1", policy: twoPriorities, open: true, rotations: TWO },
      global: { plugins: [i18n, store], stubs },
    });
    await flushPromises();
    const pick = async (rotationId: string, allPriorities?: boolean) => {
      targetPicker(wrapper).vm.$emit("update:modelValue", "rotation");
      await flushPromises();
      const box = wrapper.findComponent('[data-test="oncall-policy-rotation-all-priorities"]');
      if (allPriorities === undefined) expect(box.props("modelValue")).toBe(false);
      else box.vm.$emit("update:modelValue", allPriorities);
      await flushPromises();
      wrapper
        .findComponent('[data-test="oncall-policy-pick-rotation-1-0"]')
        .vm.$emit("update:modelValue", rotationId);
      await flushPromises();
    };
    await pick("rot_primary");
    await pick("rot_secondary", true);

    await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
    await flushPromises();

    const { rungs } = (service.setPolicy.mock.calls.at(-1)![0] as any).data;
    const rotationsOf = (priority: number) =>
      rungs
        .find((r: any) => r.priority === priority)
        .steps[0].targets.filter((t: any) => t.kind === "rotation")
        .map((t: any) => t.rotation_id);
    expect(rotationsOf(1)).toEqual(["rot_primary", "rot_secondary"]);
    expect(rotationsOf(2)).toEqual(["rot_secondary"]);
  });

  /// Found by this suite leaking between tests: `reset` shallow-copied each
  /// step, so the draft shared `targets` with `props.policy` and every add or
  /// remove edited the policy in place. Cancel throws the draft away, which
  /// discarded nothing — the rung read as reverted and the next save wrote the
  /// abandoned edit.
  it("discards target edits on cancel instead of writing them into the policy", async () => {
    const before = JSON.stringify(policy);
    const wrapper = renderWithRotations(TWO);
    await flushPromises();

    targetPicker(wrapper).vm.$emit("update:modelValue", "rotation");
    await flushPromises();
    wrapper
      .findComponent('[data-test="oncall-policy-pick-rotation-1-0"]')
      .vm.$emit("update:modelValue", "rot_secondary");
    await flushPromises();

    await wrapper.setProps({ open: false });
    await flushPromises();

    expect(JSON.stringify(policy)).toBe(before);
  });
});

/// #16479: the server stores no `repeat_count` or `final_action`, so the editor must not offer them.
describe("the end of the ladder", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    service.getTeamChannel.mockResolvedValue({
      data: { team_id: "team_1", destinations: [], source: "policy" },
    } as any);
    service.setPolicy.mockResolvedValue({ data: {} } as any);
  });

  it("offers no ending the server would drop, and saves none", async () => {
    const wrapper = mount(OnCallPolicyEditor, {
      props: { teamId: "team_1", policy, open: true },
      global: { plugins: [i18n, store], stubs },
    });
    await flushPromises();

    expect(wrapper.findComponent('[data-test="oncall-policy-ladder-end-select"]').exists()).toBe(
      false,
    );
    expect(wrapper.text()).not.toContain("When the steps run out");

    await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
    await flushPromises();
    const sent = (service.setPolicy.mock.calls.at(-1)![0] as any).data;
    expect(sent).not.toHaveProperty("repeat_count");
    expect(sent).not.toHaveProperty("final_action");
  });
});

/// **The first page's own delay had no control.** The connectors edit the wait
/// BETWEEN steps, so on a ladder whose first step is held — which is what a P2
/// usually is — the hold was visible and unreachable. It is edited in the first
/// step's own offset cell, where the reader is already looking.
describe("the first step's delay", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    service.getTeamChannel.mockResolvedValue({
      data: { team_id: "team_1", destinations: [], source: "policy" },
    } as any);
    service.setPolicy.mockResolvedValue({ data: {} } as any);
  });

  const twoSteps: OnCallPolicy = {
    ...policy,
    rungs: [
      {
        priority: 1,
        steps: [
          { after_micros: 0, targets: [{ kind: "on_call_now" }] },
          { after_micros: 5 * 60_000_000, targets: [{ kind: "next_on_call" }] },
        ],
        channels: ["email"],
      },
    ],
  };

  function renderWith() {
    return mount(OnCallPolicyEditor, {
      props: { teamId: "team_1", policy: twoSteps, open: true },
      global: { plugins: [i18n, store], stubs },
    });
  }

  /// Zero is legal and usual before the first step — P1 pages at once — and is
  /// the only place in the ladder where it is.
  it("offers paging at once, which no gap between steps may be", async () => {
    const wrapper = renderWith();
    await flushPromises();

    const lead = wrapper.findComponent('[data-test="oncall-policy-step-delay-1-0"]');
    const between = wrapper.findComponent('[data-test="oncall-policy-step-delay-1-1"]');

    expect((lead.props("options") as { value: number }[]).map((o) => o.value)).toContain(0);
    expect((between.props("options") as { value: number }[]).map((o) => o.value)).not.toContain(0);
  });

  /// A delay saved outside the preset list must still read as a duration, never raw microseconds.
  it("names a delay that is not a preset in minutes", async () => {
    const wrapper = mount(OnCallPolicyEditor, {
      props: {
        teamId: "team_1",
        policy: {
          ...policy,
          rungs: [
            {
              priority: 1,
              steps: [
                { after_micros: 120_000_000, targets: [{ kind: "on_call_now" }] },
                { after_micros: 240_000_000, targets: [{ kind: "next_on_call" }] },
              ],
              channels: ["email"],
            },
          ],
        },
        open: true,
      },
      global: { plugins: [i18n, store], stubs },
    });
    await flushPromises();

    for (const id of ["oncall-policy-step-delay-1-0", "oncall-policy-step-delay-1-1"]) {
      const select = wrapper.findComponent(`[data-test="${id}"]`);
      const options = select.props("options") as { label: string; value: number }[];
      expect(options.find((o) => o.value === select.props("modelValue"))?.label).toBe("+2m");
    }
  });

  /// Holding the first page must not close the gaps below it — the whole
  /// ladder shifts, keeping its spacing.
  it("shifts the whole ladder when the first page is held", async () => {
    const wrapper = renderWith();
    await flushPromises();

    wrapper
      .findComponent('[data-test="oncall-policy-step-delay-1-0"]')
      .vm.$emit("update:modelValue", 5 * 60_000_000);
    await flushPromises();

    await wrapper.find('[data-test="oncall-policy-save"]').trigger("click");
    await flushPromises();

    const { rungs } = (service.setPolicy.mock.calls.at(-1)![0] as any).data;
    expect(rungs[0].steps.map((s: any) => s.after_micros)).toEqual([
      5 * 60_000_000,
      10 * 60_000_000,
    ]);
  });
});

/// **A channel that is on and delivers nowhere looks identical to working.**
/// Delivery and AI triage are tabs, so the problem count belongs on the tab
/// itself — a tab that hides its own breakage behind the other one reads as
/// fine.
describe("the delivery card", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    service.getTeamChannel.mockResolvedValue({
      data: { team_id: "team_1", destinations: ["seed_dest"], source: "policy" },
    } as any);
    service.setPolicy.mockResolvedValue({ data: {} } as any);
    destinations.list.mockResolvedValue({ data: [{ name: "slack-oncall" }] } as any);
  });

  const webhookPolicy: OnCallPolicy = {
    ...policy,
    rungs: [
      {
        priority: 1,
        steps: [{ after_micros: 0, targets: [{ kind: "on_call_now" as const }] }],
        channels: ["webhook" as const],
      },
    ],
    destinations: [],
  };

  function renderWith(over: Partial<OnCallPolicy> = {}) {
    return mount(OnCallPolicyEditor, {
      props: { teamId: "team_1", policy: { ...webhookPolicy, ...over }, open: true },
      global: { plugins: [i18n, store], stubs },
    });
  }

  it("counts the problem on the card, not only inside it", async () => {
    const wrapper = renderWith();
    await flushPromises();

    expect(wrapper.find('[data-test="oncall-policy-delivery-problems"]').text()).toContain(
      "1 problem",
    );
  });

  it("stops counting once the destination is chosen", async () => {
    const wrapper = renderWith({ destinations: ["slack-oncall"] });
    await flushPromises();

    expect(wrapper.find('[data-test="oncall-policy-delivery-problems"]').exists()).toBe(false);
  });

  /// There is no folded summary to keep in sync any more — the Delivery tab
  /// shows the channels and the room through its own live controls.
  it("shows the channels and the room directly on the tab", async () => {
    const wrapper = renderWith();
    await flushPromises();

    expect(wrapper.text()).toContain("Chat / webhook");
    expect(
      wrapper.findComponent('[data-test="oncall-team-channel-select"]').props("modelValue"),
    ).toEqual(["seed_dest"]);
  });
});
