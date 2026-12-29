// Copyright 2026 OpenObserve Inc.

import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";

import OnCallDeliveryLedger from "@/components/oncall/OnCallDeliveryLedger.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import type { DeliveryRecord, OnCallResponseEvent } from "@/ts/interfaces/oncall";

const stubs = {
  OTag: { name: "OTag", template: "<span><slot /></span>" },
  OText: { name: "OText", template: "<span><slot /></span>" },
  OnCallPersonName: {
    name: "OnCallPersonName",
    props: ["email"],
    template: "<span>{{ email }}</span>",
  },
  OTimeCell: { name: "OTimeCell", props: ["value"], template: "<span />" },
};

vi.mock("@/services/users", () => ({
  default: {
    orgUsers: vi.fn().mockResolvedValue({
      data: { data: [{ email: "ana@o2.ai", first_name: "Ana", last_name: "Ruiz" }] },
    }),
  },
}));

function row(over: Partial<DeliveryRecord> = {}): DeliveryRecord {
  return {
    kind: "delivery",
    at: 1_700_000_000_000_000,
    actor: "o2-engine",
    body: "paged ana@o2.ai on email",
    rung_micros: 0,
    recipient: "ana@o2.ai",
    channel: "email",
    delivered: true,
    ...over,
  } as DeliveryRecord;
}

function render(
  records: DeliveryRecord[],
  total = records.length,
  events: OnCallResponseEvent[] = [],
) {
  return mount(OnCallDeliveryLedger, {
    props: { records, total, events },
    global: { plugins: [i18n], stubs },
  });
}

describe("OnCallDeliveryLedger", () => {
  /// Names, not addresses: the real name component, with the email in its tooltip.
  it("names each recipient, with the email one hover away", async () => {
    const wrapper = mount(OnCallDeliveryLedger, {
      props: { records: [row()], total: 1 },
      global: { plugins: [i18n, store], stubs: { ...stubs, OnCallPersonName: false } },
    });
    await flushPromises();
    const person = wrapper.find('[data-test="oncall-delivery-recipient-1-0"]');
    expect(person.text()).toBe("Ana Ruiz");
    // The tooltip's two lines are OnCallPersonName's own contract, covered in its spec.
    expect(person.findComponent({ name: "OTooltip" }).exists()).toBe(true);
  });

  it("shows the receipt per send: who, channel, landed or failed", () => {
    const text = render([row(), row({ recipient: "bo@o2.ai", delivered: false })]).text();
    expect(text).toContain("ana@o2.ai");
    expect(text).toContain("Sent");
    expect(text).toContain("Failed");
  });

  /// B10: a room post is a broadcast, not a fallback for reaching a person —
  /// a failed one never means the page failed, because nobody was being
  /// reached. Chat and webhook resolve to a room (the engine's own
  /// is_broadcast split); they render under their own header, and a failed
  /// post must not say "Failed" in the same voice as a failed page.
  it("keeps room posts out of the per-person receipt", () => {
    const wrapper = render([
      row(),
      row({ recipient: "Platform channel", channel: "webhook", delivered: false }),
    ]);
    expect(wrapper.find('[data-test="oncall-deliveries-posts-1"]').exists()).toBe(true);
    const post = wrapper.find('[data-test="oncall-delivery-post-1-0"]');
    expect(post.text()).toContain("Platform channel");
    expect(post.text()).toContain("Post failed — nobody was being reached");
    expect(post.text()).not.toContain("Failed");
    // The person rows hold exactly one entry — the broadcast did not join them.
    expect(wrapper.find('[data-test="oncall-delivery-row-1-1"]').exists()).toBe(false);
  });

  it("names the template each destination of a room post rendered with", () => {
    const wrapper = render([
      row(),
      row({
        recipient: "Platform channel",
        channel: "webhook",
        templates: [
          {
            destination: "team_slack",
            template_name: "play_oncall_card",
            template_source: "org_default",
          },
        ],
      }),
    ]);
    expect(wrapper.find('[data-test="oncall-delivery-post-template-1-0"]').text()).toBe(
      "Template: team_slack: play_oncall_card (org default)",
    );
    // A row written before the column, or an email page, has no template line.
    expect(wrapper.find('[data-test="oncall-delivery-row-template-1-0"]').exists()).toBe(false);
  });

  // The real OTag and OnCallPersonName, because a wrapper that drops attributes would hide these from E2E.
  it("puts the status, channel and recipient ids on the real person row", async () => {
    const wrapper = mount(OnCallDeliveryLedger, {
      props: { records: [row({ channel: "sms" })], total: 1 },
      global: { plugins: [i18n, store], stubs: { OTimeCell: stubs.OTimeCell } },
    });
    await flushPromises();
    const person = wrapper.find('[data-test="oncall-delivery-row-1-0"]');
    expect(person.find('[data-test="oncall-delivery-status"]').text()).toBe("Sent");
    expect(person.find('[data-test="oncall-delivery-channel"]').text()).toBe("SMS");
    const recipient = person.find('[data-test="oncall-delivery-recipient-1-0"]');
    expect(recipient.attributes("data-test-email")).toBe("ana@o2.ai");
    expect(recipient.text()).toBe("Ana Ruiz");
  });

  it("draws no room-post section when nothing broadcast", () => {
    expect(render([row()]).find('[data-test="oncall-deliveries-posts-1"]').exists()).toBe(false);
  });

  /// One run needs no header — "Run 1" over everything is a header with no
  /// question behind it.
  it("draws no run boundary while the ladder has climbed once", () => {
    const wrapper = render([row(), row({ recipient: "bo@o2.ai" })]);
    expect(wrapper.find('[data-test="oncall-deliveries-run-1"]').exists()).toBe(false);
  });

  /// A page that changed hands is climbed by more than one ladder; the old
  /// team's sends must not read as rungs of the new team's climb. Absent
  /// ladder_run means the first run; newest run renders first.
  it("groups by ladder run once a handoff has restarted the climb", () => {
    const wrapper = render([row(), row({ recipient: "bo@o2.ai", ladder_run: 2 })]);
    expect(wrapper.find('[data-test="oncall-deliveries-run-1"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="oncall-deliveries-run-2"]').exists()).toBe(true);
    const html = wrapper.html();
    expect(html.indexOf("oncall-deliveries-run-2")).toBeLessThan(
      html.indexOf("oncall-deliveries-run-1"),
    );
  });

  /// W7: each group says why its run started.
  it("heads each run with why it started", () => {
    const wrapper = render([row(), row({ ladder_run: 2 })], 2, [
      {
        kind: "handoff",
        at: 1,
        actor: "ana@o2.ai",
        body: "ana@o2.ai handed off to dan@o2.ai",
        ladder_run: 2,
      },
    ]);
    expect(wrapper.find('[data-test="oncall-deliveries-run-1"]').text()).toBe("First page");
    expect(wrapper.find('[data-test="oncall-deliveries-run-2"]').text()).toBe(
      "Handed off to dan@o2.ai",
    );
  });

  /// The server truncates and says so via `total`; the panel must not vouch
  /// for completeness it does not have.
  it("says when the server sent fewer rows than exist", () => {
    const wrapper = render([row()], 340);
    expect(wrapper.find('[data-test="oncall-deliveries-truncated"]').text()).toContain("340");
  });

  it("has an empty state that says nothing was sent", () => {
    expect(render([]).text()).toContain("Nothing has been sent yet");
  });

  /// A6-R11, C6: a push row names each phone and whether it was sent, never its registration id.
  it("lists each phone of a push row by name and status", () => {
    const wrapper = render([
      row({
        channel: "push",
        devices: [
          { registration_id: "reg_secret_1", device_name: "Pixel 8", status: "accepted" },
          { registration_id: "reg_secret_2", device_name: "iPad", status: "unavailable" },
        ],
      }),
    ]);
    const lines = wrapper
      .findAll('[data-test="oncall-delivery-device"]')
      .map((line) => line.text());
    expect(lines).toEqual(["Pixel 8: sent", "iPad: not sent"]);
    expect(wrapper.html()).not.toContain("reg_secret");
  });

  /// W6: the phone's own report replaces "sent", but never on sends older than the reports or cut short.
  it.each([
    [1, true, "Pixel 8: rang"],
    [9, true, "Pixel 8: sent"],
    [1, false, "Pixel 8: sent"],
  ])("shows what the phone reported, of %i sends, up to date %s", (total, upToDate, line) => {
    const phone = { registration_id: "reg_1", device_name: "Pixel 8" };
    const sent = row({ channel: "push", devices: [{ ...phone, status: "accepted" }] });
    const wrapper = mount(OnCallDeliveryLedger, {
      props: {
        records: [sent],
        total,
        upToDate,
        events: [
          {
            kind: "device_receipt",
            at: sent.at + 5,
            actor: "ana@o2.ai",
            body: "Rang on Pixel 8",
            devices: [{ ...phone, status: "rang" }],
          },
        ],
      },
      global: { plugins: [i18n], stubs },
    });
    expect(wrapper.find('[data-test="oncall-delivery-device"]').text()).toBe(line);
  });
});
