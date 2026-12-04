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
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { computed } from "vue";

import {
  ERROR_LEDGER,
  WIRE_ACTIONS,
  toAssistantError,
} from "@/composables/assistant/assistantErrors";
import type { AssistantError, AssistantErrorCode } from "@/composables/assistant/pure";
import { setRuntimeHandle } from "@/composables/assistant/runtimeHandle";

import { fakeRouter } from "../__tests__/fakeAssistant";
import AssistantTurnOutcome, {
  outcomeActionOf,
  type AssistantTurnOutcomeProps,
} from "./AssistantTurnOutcome.vue";

import brandLocale from "@/locales/languages/en-US.json";

const brandNames = brandLocale.brand;

vi.mock("@/components/ai-assistant/gate/AssistantAskAdminPopover.vue", () => ({
  __esModule: true,
  default: {
    name: "AskAdminStub",
    template: '<div data-test="ask-admin-stub"><slot name="trigger" /></div>',
  },
}));

const error = (code: AssistantErrorCode, over: Partial<AssistantError> = {}): AssistantError => ({
  code,
  ...ERROR_LEDGER[code],
  ...over,
});

function mountOutcome(props: Partial<AssistantTurnOutcomeProps>) {
  return mount(AssistantTurnOutcome, {
    props: {
      kind: "failed",
      role: "admin",
      retrySnapshotAvailable: true,
      org: "acme",
      now: () => 0,
      at: 0,
      ...props,
    },
  });
}

const title = (w: ReturnType<typeof mountOutcome>) =>
  w.get('[data-test="assistant-turn-outcome-title"]').text();
const buttons = (w: ReturnType<typeof mountOutcome>) =>
  w.findAll('[data-test="assistant-turn-outcome-action"]');
// A re-run is icon-only, so its accessible name is its label.
const label = (w: ReturnType<typeof mountOutcome>) =>
  buttons(w)[0] && (buttons(w)[0].text() || buttons(w)[0].attributes("aria-label"));
const bodies = (w: ReturnType<typeof mountOutcome>) =>
  w.findAll('[data-test="assistant-turn-outcome-body"]').map((line) => line.text());

// `80` §1.3: code → kind, title, admin action label, member action label (null = no button).
const LEDGER: [AssistantErrorCode, "failed" | "refused", string, string | null, string | null][] = [
  ["offline", "refused", "You're offline. Your message wasn't sent.", "Retry", "Retry"],
  [
    "unreachable",
    "refused",
    "Couldn't reach OpenObserve. Your message wasn't sent.",
    "Retry",
    "Retry",
  ],
  ["session_expired", "refused", "Your session expired. Your draft is kept.", "Sign in", "Sign in"],
  [
    "permission_denied",
    "refused",
    `Your role can no longer use ${brandNames.autobot}. Your message wasn't sent.`,
    "Open IAM roles",
    "Ask an admin",
  ],
  [
    "not_enabled",
    "refused",
    `${brandNames.autobot} is turned off for acme. Your message wasn't sent.`,
    "Open access settings",
    "Ask an admin",
  ],
  [
    "credits_exhausted",
    "refused",
    "AI credits are used up for acme. Your message wasn't sent.",
    "Manage paid usage",
    "Ask an admin",
  ],
  [
    "subscription_required",
    "refused",
    "Included AI credits are used up for acme.",
    "View plans",
    "Ask an admin",
  ],
  [
    "consent_declined",
    "refused",
    "Paid usage wasn't enabled. Your message wasn't sent.",
    null,
    null,
  ],
  [
    "authorization_unavailable",
    "refused",
    "Couldn't check AI credits. Your message wasn't sent.",
    "Retry",
    "Retry",
  ],
  [
    "turn_limit",
    "refused",
    "Too many answers are running. Your message wasn't sent.",
    "Retry",
    "Retry",
  ],
  [
    "rate_limited",
    "refused",
    "The AI provider is limiting requests. Your message wasn't sent.",
    "Retry",
    "Retry",
  ],
  [
    "turn_busy",
    "refused",
    "This chat is still answering. Your message wasn't sent.",
    "Stop it",
    "Stop it",
  ],
  [
    "already_submitted",
    "refused",
    "This message was already sent. Reload the chat to see its answer.",
    "Reload chat",
    "Reload chat",
  ],
  [
    "agent_unavailable",
    "failed",
    `${brandNames.autobot} didn't respond. Nothing was changed.`,
    "Retry",
    "Retry",
  ],
  ["provider_error", "failed", "The AI provider failed, so the answer stopped.", "Retry", "Retry"],
  [
    "stream_dropped",
    "failed",
    "Connection lost after 40 s. Nothing was changed.",
    "Retry",
    "Retry",
  ],
  [
    "session_owner_unavailable",
    "failed",
    "The chat moved to another server and couldn't be resumed.",
    "Retry",
    "Retry",
  ],
  [
    "stale_epoch",
    "failed",
    "This chat was reset on the server. Reload to continue.",
    "Reload chat",
    "Reload chat",
  ],
  ["empty_response", "failed", `${brandNames.autobot} didn't answer.`, "Retry", "Retry"],
  [
    "signed_out",
    "failed",
    "You signed out in another tab. This answer was stopped.",
    "Sign in",
    "Sign in",
  ],
  ["stream_oversized", "failed", "This answer was too large to display.", "Retry", "Retry"],
  ["unknown", "failed", "Something went wrong.", "Retry", "Retry"],
];

describe("AssistantTurnOutcome", () => {
  it("offers Ask again on an expired card only where the card could be approved", () => {
    const opts = { role: "admin", persistence: true, signedIn: false } as const;
    expect(outcomeActionOf("expired", undefined, opts)).toBe("ask_again");
    expect(outcomeActionOf("expired", undefined, { ...opts, gated: true })).toBeNull();
  });

  it("states the run limit with the server's own number, and offers the list", () => {
    const wrapper = mountOutcome({
      kind: "refused",
      error: {
        code: "run_limit_member",
        phase: "pre_admission",
        retryable: false,
        action: "show_running",
        limit: 5,
      } as never,
    });
    expect(title(wrapper)).toBe("5 chats are running. Your message wasn't sent.");
    expect(wrapper.text()).toContain("Show running chats");
  });

  it.each(LEDGER)(
    "renders %s with its title and at most one action, by role",
    async (code, kind, text, admin, member) => {
      const asAdmin = mountOutcome({ kind, error: error(code), elapsedMs: 40_000 });
      expect(title(asAdmin)).toBe(text);
      expect(buttons(asAdmin).length).toBe(admin ? 1 : 0);
      if (admin) expect(label(asAdmin)).toBe(admin);
      const asMember = mountOutcome({
        kind,
        error: error(code),
        role: "member",
        elapsedMs: 40_000,
      });
      await flushPromises();
      if (member) expect(label(asMember)).toBe(member);
      expect(asAdmin.attributes("data-code")).toBe(code);
      expect(asAdmin.attributes("data-kind")).toBe(kind);
    },
  );

  it("offers Open in Logs instead on a provider failure with a query, and emits it", async () => {
    const manualRoute = { language: "sql" as const, text: "SELECT 1", stream: "default", org: "o" };
    const wrapper = mountOutcome({ kind: "failed", error: error("provider_error"), manualRoute });
    const manual = wrapper.get('[data-test="assistant-turn-outcome-manual"]');
    expect(manual.text()).toBe("Open in Logs instead");
    await manual.trigger("click");
    expect(wrapper.emitted("manual")?.[0]).toEqual([manualRoute]);
    expect(
      mountOutcome({ kind: "failed", error: error("rate_limited"), manualRoute })
        .find('[data-test="assistant-turn-outcome-manual"]')
        .exists(),
    ).toBe(false);
    expect(
      mountOutcome({ kind: "failed", error: error("provider_error") })
        .find('[data-test="assistant-turn-outcome-manual"]')
        .exists(),
    ).toBe(false);
  });

  it("says the server's cause under an unknown 4xx, else its HTTP status", () => {
    const withCause = toAssistantError({
      status: 404,
      body: { code: 404, message: "stream app_logs not found\nat search.rs:12" },
    });
    expect(withCause.code).toBe("unknown");
    expect(bodies(mountOutcome({ error: withCause }))).toEqual(["stream app_logs not found"]);
    const internal = toAssistantError({
      status: 500,
      body: { code: 500, message: "panicked at src/handler.rs:88\nbacktrace" },
    });
    expect(bodies(mountOutcome({ error: internal }))).toEqual(["The server returned HTTP 500."]);
    const bare = toAssistantError({
      status: 500,
      body: { code: 500, message: "Internal Server Error" },
    });
    const fallback = mountOutcome({ error: bare });
    expect(title(fallback)).toBe("Something went wrong.");
    expect(bodies(fallback)).toEqual(["The server returned HTTP 500."]);
    expect(bodies(mountOutcome({ error: error("unknown") }))).toEqual([]);
    expect(
      bodies(mountOutcome({ error: error("provider_error", { serverMessage: "raw" }) })),
    ).not.toContain("raw");
  });

  it("draws a failure and a refusal as one tinted callout: tone title, the sentence, one action", () => {
    const failed = mountOutcome({ kind: "failed", error: error("unknown") });
    expect(failed.attributes("role")).toBeUndefined();
    expect(failed.html()).not.toContain("bg-banner");
    expect(failed.classes()).toEqual(
      expect.arrayContaining(["rounded-surface", "bg-status-error-bg"]),
    );
    expect(failed.classes().join(" ")).not.toMatch(/border/);
    expect(failed.get('[data-test="assistant-turn-outcome-title"]').classes()).toEqual(
      expect.arrayContaining(["font-semibold", "text-status-error-text"]),
    );
    const failedRow = failed.get('[data-test="assistant-turn-outcome-row"]');
    expect(failedRow.attributes("data-tone")).toBe("failed");
    expect(failed.get('[data-test="assistant-error-row-text"]').classes()).toContain(
      "text-typography-body",
    );
    expect(failedRow.find('[data-test="assistant-turn-outcome-title"]').exists()).toBe(true);
    expect(
      failed.get('[data-test="assistant-turn-outcome-action"]').classes().join(" "),
    ).not.toMatch(/w-full/);
    const refused = mountOutcome({ kind: "refused", error: error("offline") });
    expect(refused.attributes("role")).toBeUndefined();
    expect(refused.html()).not.toContain("bg-banner");
    expect(refused.get('[data-test="assistant-turn-outcome-row"]').attributes("data-tone")).toBe(
      "refused",
    );
    expect(refused.get('[data-test="assistant-error-row-icon"]').classes()).toContain(
      "text-text-secondary",
    );
    expect(refused.classes()).toContain("bg-status-warning-bg");
  });

  it("keeps a banner only for the save and session notices", () => {
    const notSaved = mountOutcome({ kind: "doneNotSaved", persistence: true });
    expect(notSaved.attributes("role")).toBe("presentation");
    expect(notSaved.find('[data-test="assistant-turn-outcome-row"]').exists()).toBe(false);
    expect(notSaved.get('[data-test="assistant-turn-outcome-action"]').text()).toBe("Retry save");
  });

  it("states a stop as a line of the answer, with Continue on it", () => {
    const stopped = mountOutcome({ kind: "stopped", steps: 3 });
    expect(stopped.classes().join(" ")).not.toContain("bg-banner");
    expect(stopped.text()).toContain("Stopped after 3 steps, incomplete");
  });

  it("names the action by the title and says the findings line only when findings exist", () => {
    const bare = mountOutcome({ error: error("provider_error", { reason: "overloaded" }) });
    expect(title(bare)).toBe("The AI provider is overloaded, so the answer stopped.");
    expect(bodies(bare)).toEqual(["Nothing was changed."]);
    const titleId = bare.get('[data-test="assistant-turn-outcome-title"]').attributes("id");
    expect(buttons(bare)[0].attributes("aria-describedby")).toBe(titleId);
    const partial = mountOutcome({ error: error("provider_error"), partial: true });
    expect(bodies(partial)).toEqual(["Nothing was changed.", "Findings so far are kept above."]);
  });

  it("reads a dropped stream with text above as the one connection-lost row with Retry", () => {
    const dropped = mountOutcome({ error: error("stream_dropped"), partial: true, elapsedMs: 1 });
    expect(title(dropped)).toBe("Connection lost. The answer above is incomplete.");
    expect(bodies(dropped)).toEqual([]);
    expect(label(dropped)).toBe("Retry");
  });

  it("reads Ask again with the undo line after a mutating tool, Edit and resend for an unrecoverable failure", () => {
    const again = mountOutcome({ error: error("agent_unavailable", { action: "ask_again" }) });
    expect(label(again)).toBe("Ask again");
    expect(again.text()).toContain("Retrying won't undo anything already changed.");
    expect(label(mountOutcome({ error: error("provider_error", { action: "edit_resend" }) }))).toBe(
      "Edit and resend",
    );
  });

  it("never says nothing changed after an approved change ran; it warns instead (D7 §3.2)", () => {
    const afterChange = (code: AssistantErrorCode) =>
      mountOutcome({ error: error(code, { action: "ask_again" }), elapsedMs: 40_000 });
    const provider = afterChange("provider_error");
    expect(title(provider)).toBe("The AI provider failed, so the answer stopped.");
    expect(bodies(provider)).toEqual(["Retrying won't undo anything already changed."]);
    expect(label(provider)).toBe("Ask again");
    expect(title(afterChange("agent_unavailable"))).toBe(`${brandNames.autobot} didn't respond.`);
    expect(title(afterChange("stream_dropped"))).toBe("Connection lost after 40 s.");
    for (const code of [
      "provider_error",
      "agent_unavailable",
      "stream_dropped",
      "stream_oversized",
    ] as const)
      expect(afterChange(code).text()).not.toContain("Nothing was changed");
    expect(bodies(mountOutcome({ error: error("provider_error") }))).toEqual([
      "Nothing was changed.",
    ]);
    const unrecoverable = mountOutcome({
      error: error("provider_error", { action: "edit_resend", afterChange: true }),
    });
    expect(label(unrecoverable)).toBe("Edit and resend");
    expect(bodies(unrecoverable)).toEqual(["Retrying won't undo anything already changed."]);
    expect(unrecoverable.text()).not.toContain("Nothing was changed");
  });

  it("disables Retry with a reason while offline and once the snapshot is gone (HT-02 AC 7, HT-03 AC 5)", async () => {
    const offline = mountOutcome({ kind: "refused", error: error("offline"), online: false });
    const button = buttons(offline)[0];
    expect(button.attributes("aria-disabled")).toBe("true");
    expect(offline.text()).toContain("Retry when you're back online");
    await button.trigger("click");
    expect(offline.emitted("action")).toBeUndefined();
    const gone = mountOutcome({ error: error("unknown"), retrySnapshotAvailable: false });
    expect(buttons(gone)[0].attributes("aria-disabled")).toBe("true");
  });

  it("disables Continue and Retry while another tab signed out, saying why; Sign in stays", async () => {
    setRuntimeHandle({
      lifecycle: { signedOutElsewhere: computed(() => true), turnLock: () => "signed_out" },
    } as never);
    const stopped = mountOutcome({ kind: "stopped", steps: 3, partial: true });
    expect(buttons(stopped)[0].attributes("aria-disabled")).toBe("true");
    expect(stopped.text()).toContain("You signed out in another tab.");
    await buttons(stopped)[0].trigger("click");
    expect(stopped.emitted("action")).toBeUndefined();
    const failed = mountOutcome({ error: error("unknown") });
    expect(buttons(failed)[0].attributes("aria-disabled")).toBe("true");
    setRuntimeHandle(null);
  });

  it("disables Continue while another tab holds this chat's approval card", () => {
    setRuntimeHandle({
      lifecycle: {
        signedOutElsewhere: computed(() => false),
        turnLock: (sid: string | null) => (sid === "s1" ? "approval_elsewhere" : null),
      },
    } as never);
    const held = mountOutcome({ kind: "stopped", steps: 3, partial: true, sid: "s1" });
    expect(buttons(held)[0].attributes("aria-disabled")).toBe("true");
    expect(held.text()).toContain("Waiting for your approval in another tab");
    const free = mountOutcome({ kind: "stopped", steps: 3, partial: true, sid: "s2" });
    expect(buttons(free)[0].attributes("aria-disabled")).toBeUndefined();
    setRuntimeHandle(null);
  });

  it("emits its one action, Continue on a stop and Retry save only in server mode", async () => {
    const stopped = mountOutcome({ kind: "stopped", steps: 3, partial: true });
    expect(title(stopped)).toBe("Stopped after 3 steps, incomplete");
    await buttons(stopped)[0].trigger("click");
    expect(stopped.emitted("action")).toEqual([["continue"]]);
    expect(title(mountOutcome({ kind: "stopped", steps: 0 }))).toBe("Stopped, incomplete");
    expect(buttons(mountOutcome({ kind: "doneNotSaved" }))).toHaveLength(0);
    const saved = mountOutcome({ kind: "doneNotSaved", persistence: true });
    expect(title(saved)).toBe("Answered, but not saved to history.");
    expect(label(saved)).toBe("Retry save");
    const server = mountOutcome({
      kind: "doneNotSaved",
      persistence: true,
      error: error("persistence_failed", { action: "none", turnId: "t-9", sessionId: "c-4" }),
    });
    expect(buttons(server)).toHaveLength(0);
    expect(server.find('[data-test="assistant-error-details-trigger"]').exists()).toBe(true);
    expect(buttons(mountOutcome({ kind: "restored" }))).toHaveLength(0);
    expect(
      buttons(mountOutcome({ kind: "cancelledElsewhere", error: error("cancelled_elsewhere") })),
    ).toHaveLength(0);
  });

  it("says a stop from another tab or login as a stop, in the local Stop's plain line (#3955)", async () => {
    const stopped = mountOutcome({ kind: "stopped", steps: 2, partial: true, elsewhere: true });
    expect(title(stopped)).toBe("Stopped from another session");
    expect(stopped.find('[data-test="assistant-turn-outcome-row"]').exists()).toBe(false);
    expect(stopped.text()).not.toMatch(/failed|another tab/i);
    await buttons(stopped)[0].trigger("click");
    expect(stopped.emitted("action")).toEqual([["continue"]]);
  });

  it.each([
    ["retry", "Retry"],
    ["sign_in", "Sign in"],
    ["enable_paid_usage", "Manage paid usage"],
    ["manage_billing", "Manage paid usage"],
    ["ask_admin", "Ask an admin"],
    ["reload", "Reload chat"],
    ["none", null],
  ] as const)("labels an unknown code by its wire action %s (`80` §1.5)", async (wire, text) => {
    expect(WIRE_ACTIONS).toContain(wire);
    const unknown = toAssistantError({ status: 500, body: { code: "brand_new", action: wire } });
    expect(unknown.code).toBe("unknown");
    const wrapper = mountOutcome({ error: unknown });
    await flushPromises();
    expect(buttons(wrapper)).toHaveLength(text ? 1 : 0);
    if (text) expect(label(wrapper)).toBe(text);
  });

  it("covers every wire action in the label table", () => {
    expect([...WIRE_ACTIONS].sort()).toEqual([
      "ask_admin",
      "enable_paid_usage",
      "manage_billing",
      "none",
      "reload",
      "retry",
      "sign_in",
    ]);
  });

  it("draws a retry and an ask-again as an icon-only re-run named by its label", () => {
    for (const [kind, err] of [
      ["failed", error("unknown")],
      ["refused", error("offline")],
      ["expired", undefined],
    ] as const) {
      const action = mountOutcome({ kind, error: err }).get(
        '[data-test="assistant-turn-outcome-action"]',
      );
      expect(action.text()).toBe("");
      expect(action.attributes("aria-label")).toBe(kind === "expired" ? "Ask again" : "Retry");
    }
    const stopped = mountOutcome({ kind: "stopped" });
    expect(stopped.get('[data-test="assistant-turn-outcome-action"]').text()).toBe("Continue");
  });

  it("keeps a failure's Details on its row and ends the row with the action", () => {
    const wrapper = mountOutcome({ error: error("agent_unavailable") });
    const action = wrapper.get('[data-test="assistant-turn-outcome-action"]').element;
    const details = wrapper.get('[data-test="assistant-error-details-trigger"]').element;
    expect(details.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const titleRow = wrapper.get('[data-test="assistant-turn-outcome-title"]').element
      .parentElement!.parentElement!;
    expect(titleRow.contains(details)).toBe(true);
    expect(wrapper.find('[data-test="assistant-turn-outcome-meta"]').exists()).toBe(false);
  });

  it("keeps the action in the title row and the hint, manual route and Details in one meta row (D7 §3.1)", () => {
    const manualRoute = { language: "sql" as const, text: "SELECT 1", stream: "default", org: "o" };
    const wrapper = mountOutcome({ kind: "refused", error: error("offline"), manualRoute });
    const titleRow = wrapper.get('[data-test="assistant-turn-outcome-title"]').element
      .parentElement!.parentElement!;
    expect(titleRow.contains(buttons(wrapper)[0].element)).toBe(true);
    const meta = wrapper.findAll('[data-test="assistant-turn-outcome-meta"]');
    expect(meta).toHaveLength(1);
    expect(meta[0].get('[data-test="assistant-turn-outcome-hint"]').text()).toBe(
      "Retry turns on when you're back online.",
    );
    expect(meta[0].find('[data-test="assistant-error-details-trigger"]').exists()).toBe(true);
    const failed = mountOutcome({ error: error("provider_error"), manualRoute });
    const row = failed.get('[data-test="assistant-turn-outcome-meta"]');
    expect(row.find('[data-test="assistant-turn-outcome-manual"]').exists()).toBe(true);
    expect(row.find('[data-test="assistant-turn-outcome-hint"]').exists()).toBe(false);
  });

  it("opens the settings tab a settings action names in a new tab (D7 §3.2)", () => {
    const settings = [
      { path: "/settings/assistant/:tab?", name: "assistantSettings", component: {} },
    ];
    const cases = [
      ["not_enabled", "/settings/assistant/access?org_identifier=acme", "Open access settings"],
      ["data_level_blocked", "/settings/assistant/data?org_identifier=acme", "Change level"],
      [
        "permission_denied_tool",
        "/settings/assistant/permissions?org_identifier=acme",
        `Open ${brandLocale.brand.autobot} permissions`,
      ],
    ] as const;
    for (const [code, href, text] of cases) {
      const wrapper = mount(AssistantTurnOutcome, {
        props: {
          kind: "refused",
          role: "admin",
          retrySnapshotAvailable: true,
          org: "acme",
          error: error(code),
        },
        global: { plugins: [fakeRouter(settings)] },
      });
      const link = buttons(wrapper)[0];
      expect(link.element.tagName).toBe("A");
      expect(link.attributes()).toMatchObject({
        href,
        target: "_blank",
        rel: "noopener noreferrer",
      });
      expect(link.text()).toBe(`${text} (opens in a new tab)`);
    }
  });

  it("claims kept findings only when answer text is visible, never for steps alone", () => {
    const steps = mountOutcome({ error: error("stream_dropped"), steps: 2, elapsedMs: 1_000 });
    expect(steps.find('[data-test="assistant-turn-outcome-body"]').exists()).toBe(false);
  });

  it("drops the minute estimate when the countdown is on the button (`80` §2.4)", () => {
    const timed = mountOutcome({
      kind: "refused",
      error: error("rate_limited", { retryAfterMs: 30_000 }),
    });
    expect(title(timed)).toBe("The AI provider is limiting requests. Your message wasn't sent.");
    expect(label(timed)).toBe("Retry in 30 s");
  });

  it("adds the unconfirmed-cancel line with Details to a stop the server did not acknowledge (HT-04 AC 4)", () => {
    const stopped = mountOutcome({ kind: "stopped", cancelUnconfirmed: true });
    expect(stopped.text()).toContain("The server may still be finishing this answer.");
  });

  it("offers Ask an admin through the request flow for a member", async () => {
    const wrapper = mountOutcome({
      kind: "refused",
      error: error("credits_exhausted"),
      role: "member",
    });
    await flushPromises();
    expect(wrapper.find('[data-test="ask-admin-stub"]').exists()).toBe(true);
  });

  it("words a 402 by the overage read: billing in a new tab, contract copy, payer", async () => {
    const plans = [{ path: "/billings/plans", name: "plans", component: {} }];
    const withRouter = (credits: AssistantTurnOutcomeProps["credits"]) =>
      mount(AssistantTurnOutcome, {
        props: {
          kind: "refused",
          role: "admin",
          retrySnapshotAvailable: true,
          org: "acme",
          error: error("credits_exhausted"),
          credits,
        },
        global: { plugins: [fakeRouter(plans)] },
      });
    const eligible = withRouter({ canManage: true, billingStatus: "eligible" });
    const link = eligible.get('[data-test="assistant-turn-outcome-action"]');
    expect(link.attributes("target")).toBe("_blank");
    expect(link.text()).toContain("Manage paid usage");
    expect(eligible.text()).toContain("Included credits don't renew.");
    const contract = withRouter({ canManage: true, billingStatus: "additional_credits_required" });
    const copy = contract.get('[data-test="assistant-turn-outcome-action"]');
    expect(copy.text()).toBe("Copy request");
    await copy.trigger("click");
    expect(contract.emitted("action")).toEqual([["copy_request"]]);
    expect(contract.text()).toContain("Contact your account manager to add credits.");
    const payer = withRouter({ canManage: false, payer: "acme-billing" });
    expect(payer.get('[data-test="assistant-turn-outcome-title"]').text()).toBe(
      "AI credits are used up for acme, billed to acme-billing. Your message wasn't sent.",
    );
    expect(payer.text()).toContain("An admin of acme-billing can allow paid usage.");
  });

  it("flips Sign in to Retry once the new-tab sign-in re-probed (`80` §2.3)", () => {
    expect(
      label(mountOutcome({ kind: "refused", error: error("session_expired"), signedIn: true })),
    ).toBe("Retry");
  });

  it("is one line with no button and no Details when readonly (HT-02 AC 11)", () => {
    const wrapper = mountOutcome({ error: error("agent_unavailable"), readonly: true });
    expect(wrapper.text()).toBe(
      `Failed: ${brandNames.autobot} didn't respond. Nothing was changed.`,
    );
    expect(wrapper.find("button").exists()).toBe(false);
  });

  describe("retry_after countdown (`80` §2.4)", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("counts down once a second, then enables Retry and asks for one announcement", async () => {
      let now = 0;
      const wrapper = mountOutcome({
        kind: "refused",
        error: error("rate_limited", { retryAfterMs: 42_000 }),
        now: () => now,
      });
      expect(label(wrapper)).toBe("Retry in 42 s");
      expect(buttons(wrapper)[0].attributes("aria-disabled")).toBe("true");
      now = 41_000;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(label(wrapper)).toBe("Retry in 1 s");
      now = 42_000;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(label(wrapper)).toBe("Retry");
      expect(wrapper.emitted("retry-ready")).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("says Try again later above ten minutes", () => {
      const wrapper = mountOutcome({
        kind: "refused",
        error: error("rate_limited", { retryAfterMs: 900_000 }),
      });
      expect(label(wrapper)).toBe("Try again later");
    });
  });
});

describe("AssistantTurnOutcome: agent refusals (MULTI-AGENT-12)", () => {
  const fallback = '[data-test="assistant-turn-outcome-agent-fallback"]';

  it("names the agent in the title and offers the fallback, for each refusal", async () => {
    const w = mountOutcome({
      kind: "refused",
      role: "member",
      sid: "s1",
      error: error("agent_not_permitted", { agent: "sre" }),
    });
    await flushPromises();
    expect(title(w)).toBe(
      `Your role can't use ${brandNames.autobotInvestigate}. Your message wasn't sent.`,
    );
    expect(w.get('[data-test="ask-admin-stub"]').exists()).toBe(true);
    expect(w.get(fallback).text()).toMatch(/^Use .* instead$/);
  });

  it("splits agent_disabled by role", async () => {
    const refused = (role: "admin" | "member") =>
      mountOutcome({
        kind: "refused",
        role,
        sid: "s1",
        error: error("agent_disabled", { agent: "sre" }),
      });
    const admin = refused("admin");
    const member = refused("member");
    await flushPromises();
    expect(admin.find('[data-test="ask-admin-stub"]').exists()).toBe(false);
    expect(label(admin)).toBe("Open agent settings");
    expect(member.find('[data-test="ask-admin-stub"]').exists()).toBe(true);
  });

  it("has no Retry for a send that never left: the text is back and Send is the retry", () => {
    const w = mountOutcome({
      kind: "refused",
      sid: "s1",
      error: error("agent_unreachable", { agent: "generate-query" }),
    });
    expect(title(w)).toBe("Query builder isn't reachable right now. Your message wasn't sent.");
    expect(w.find('[data-test="assistant-turn-outcome-action"]').exists()).toBe(false);
    expect(w.find(fallback).exists()).toBe(true);
  });

  it("sends the bounced message to the fallback agent; a hand-off's pick only sets Next", async () => {
    const send = vi.fn(async () => ({ state: "done" }));
    const retry = vi.fn(async () => ({ state: "done" }));
    const pickAgent = vi.fn();
    const sessions = { s1: { composer: { text: "something else", chips: [], images: [] } } };
    setRuntimeHandle({
      store: { pickAgent, send, retry, state: { sessions } },
      lifecycle: { signedOutElsewhere: computed(() => false), turnLock: () => null },
    } as never);
    onTestFinished(() => setRuntimeHandle(null));
    const refused = mountOutcome({
      kind: "refused",
      sid: "s1",
      error: error("agent_unreachable", { agent: "sre" }),
    });
    await refused.get(fallback).trigger("click");
    expect(pickAgent).toHaveBeenCalledWith("s1", "o2-ai", "fallback");
    expect(retry).toHaveBeenCalledWith("s1");
    expect(send).not.toHaveBeenCalled();
    const handoff = mountOutcome({
      kind: "failed",
      sid: "s1",
      error: error("handoff_failed", { agent: "sre", handoffFrom: "generate-query" }),
    });
    await handoff.get(fallback).trigger("click");
    expect(pickAgent).toHaveBeenLastCalledWith("s1", "generate-query", "fallback");
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("has no fallback from the fallback agent, or on a readonly page", () => {
    const own = mountOutcome({
      kind: "refused",
      sid: "s1",
      error: error("agent_unreachable", { agent: "o2-ai" }),
    });
    expect(own.find(fallback).exists()).toBe(false);
    const shared = mountOutcome({
      kind: "refused",
      readonly: true,
      sid: "s1",
      error: error("agent_disabled", { agent: "sre" }),
    });
    expect(shared.find(fallback).exists()).toBe(false);
  });

  it("words a failed hand-off and offers to keep going with the agent that kept the chat", () => {
    const w = mountOutcome({
      kind: "failed",
      sid: "s1",
      error: error("handoff_failed", { agent: "sre", handoffFrom: "generate-query" }),
    });
    expect(title(w)).toBe(
      `Couldn't hand this chat to ${brandNames.autobotInvestigate}. Query builder kept it.`,
    );
    expect(label(w)).toBe("Try again");
    expect(w.get(fallback).text()).toBe("Keep going with Query builder");
  });
});
