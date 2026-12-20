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
import { describe, expect, it, vi } from "vitest";

import { ledgerFromActivity } from "@/composables/assistant/historyRecords";
import type { ActionLedgerEntry } from "@/composables/assistant/pure";
import { approvalOf } from "@/composables/assistant/reducer";
import type { ChatMessage } from "@/ts/interfaces/chat";
import { raw } from "@/types/i18n";

import AssistantActionTimeline from "./AssistantActionTimeline.vue";
import { assistantApprovalsHostKey } from "./approvals.types";

import brandLocale from "@/locales/languages/en-US.json";

const brandNames = brandLocale.brand;

const entry = (over: Partial<ActionLedgerEntry> = {}): ActionLedgerEntry => ({
  id: "c9:0",
  approvalId: "c9",
  turnId: "t1",
  tool: "o2_delete",
  op: "delete",
  resource: { type: "alert", id: "a1", name: "checkout-latency-old" },
  status: "done",
  undoable: false,
  at: 1_760_000_000_000,
  ...over,
});

function mountTimeline(
  entries: ActionLedgerEntry[],
  undo = vi.fn(async () => ({ ok: true }) as const),
) {
  const host = {
    pendingId: () => null,
    currentUser: () => "",
    sendAgain: vi.fn(),
    askAgain: vi.fn(),
    stop: vi.fn(),
    undo,
  };
  const wrapper = mount(AssistantActionTimeline, {
    props: { entries, sid: "s1" },
    global: { provide: { [assistantApprovalsHostKey as symbol]: host } },
  });
  return { wrapper, undo };
}

async function expand(wrapper: ReturnType<typeof mountTimeline>["wrapper"]): Promise<void> {
  await wrapper.get("button").trigger("click");
  await flushPromises();
}

describe("AssistantActionTimeline", () => {
  it("is collapsed to a count and lists each action with who approved it", async () => {
    const { wrapper } = mountTimeline([
      entry(),
      entry({ id: "c9:1", resource: { type: "alert", name: "b" } }),
    ]);
    expect(wrapper.get("button").text()).toContain("2 actions in this chat");
    await expand(wrapper);
    expect(wrapper.get('[data-test="assistant-action-entry-c9:0"]').text()).toMatch(
      /^Deleted alert checkout-latency-old · approved by you · /,
    );
  });

  it("names the expanded list for assistive tech without repeating the bar as a heading", async () => {
    const { wrapper } = mountTimeline([entry()]);
    await expand(wrapper);
    expect(wrapper.get("ul").attributes("aria-label")).toBe("Actions in this chat");
    expect(wrapper.text().match(/Actions in this chat/g)).toBeNull();
  });

  it("B-approvals-rca-P3-3: calls a pause a pause, by its verb or, on an older entry, by its tool", async () => {
    const { wrapper } = mountTimeline([
      entry({ id: "p1", tool: "MuteAlert", op: "update", verb: "pause" }),
      entry({ id: "p2", tool: "MuteAlert", op: "update" }),
      entry({ id: "u1", tool: "UpdateAlert", op: "update" }),
    ]);
    await expand(wrapper);
    for (const id of ["p1", "p2"])
      expect(wrapper.get(`[data-test="assistant-action-entry-${id}"]`).text()).toMatch(
        /^(Paused alert|assistant\.actions\.op\.pause) checkout-latency-old · approved by you/,
      );
    expect(wrapper.get('[data-test="assistant-action-entry-u1"]').text()).toMatch(
      /^Updated alert checkout-latency-old/,
    );
  });

  it("says Undo is not available without the server's ledger, and offers no button", async () => {
    const { wrapper } = mountTimeline([entry()]);
    await expand(wrapper);
    expect(wrapper.find('[data-test="assistant-action-undo-c9:0"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="assistant-action-timeline-limits"]').text()).toBe(
      "Undo isn't available yet",
    );
  });

  it("says nothing of undo limits for a change they cannot touch, such as a created dashboard", async () => {
    const created = entry({
      op: "create",
      tool: "CreateDashboard",
      resource: { type: "dashboard", id: "d1", name: "Ops" },
      undoable: true,
    });
    const { wrapper } = mountTimeline([created]);
    await expand(wrapper);
    expect(wrapper.find('[data-test="assistant-action-timeline-limits"]').exists()).toBe(false);
  });

  it("undoes an entry the server can restore, and states the honest limit", async () => {
    const { wrapper, undo } = mountTimeline([entry({ undoable: true })]);
    await expand(wrapper);
    expect(wrapper.get('[data-test="assistant-action-timeline-limits"]').text()).toBe(
      "Sent notifications and deleted data can't be undone.",
    );
    await wrapper.get('[data-test="assistant-action-undo-c9:0"]').trigger("click");
    await flushPromises();
    expect(undo).toHaveBeenCalledWith("s1", "c9:0");
  });

  it("posts Undo through the host, keeps the button while it runs and says when it did not work", async () => {
    const { wrapper, undo } = mountTimeline([entry({ undoable: true })]);
    await expand(wrapper);
    await wrapper.get('[data-test="assistant-action-undo-c9:0"]').trigger("click");
    expect(undo).toHaveBeenCalledWith("s1", "c9:0");
    await wrapper.setProps({ entries: [entry({ undoable: true, undoing: true })] });
    const button = wrapper.get('[data-test="assistant-action-undo-c9:0"]');
    expect(button.text()).toBe("Undoing…");
    expect(button.attributes("aria-disabled")).toBe("true");
    await wrapper.setProps({ entries: [entry({ undoable: true, undoFailed: true })] });
    expect(wrapper.get('[data-test="assistant-action-entry-c9:0"]').text()).toContain(
      "Undo didn't work.",
    );
  });

  it("lists a change made without a review step, tagged, with no Undo", async () => {
    const wrapper = mount(AssistantActionTimeline, {
      props: {
        entries: [],
        unreviewed: [{ kind: "unreviewed", resourceType: "alert", count: 2 }],
        sid: "s1",
      },
    });
    expect(wrapper.get("button").text()).toContain("1 action in this chat");
    await expand(wrapper);
    const row = wrapper.get('[data-test="assistant-action-entry-unreviewed"]');
    expect(row.text()).toContain(`${brandNames.autobot} changed 2 alerts without a review step.`);
    expect(row.text()).toContain("No review step");
    expect(row.find("button").exists()).toBe(false);
  });

  it("reads an undone entry as restored, an unconfirmed undo as such, and a failed one in the error colour", async () => {
    const { wrapper } = mountTimeline([
      entry({ status: "undone", undoable: true }),
      entry({ id: "c9:1", status: "failed", resource: { type: "alert", name: "b" } }),
      entry({ id: "c9:2", undoable: true, undoUnconfirmed: true }),
    ]);
    await expand(wrapper);
    expect(wrapper.get('[data-test="assistant-action-entry-c9:0"]').text()).toContain("Restored");
    const unconfirmed = wrapper.get('[data-test="assistant-action-entry-c9:2"]');
    expect(unconfirmed.text()).toContain("Undo was sent, but its result couldn't be confirmed.");
    expect(unconfirmed.find("button").exists()).toBe(false);
    expect(wrapper.get('[data-test="assistant-action-entry-c9:1"] span').classes()).toContain(
      "text-status-error-text",
    );
  });
  it("says a refused change did not happen, with the server's reason, and promises no Undo", async () => {
    const { wrapper } = mountTimeline([
      entry({
        status: "failed",
        op: "create",
        resource: { type: "alert", name: "checkout" },
        reason: "OpenObserve did not accept the assistant's approval for this change.",
      }),
    ]);
    await expand(wrapper);
    const row = wrapper.get('[data-test="assistant-action-entry-c9:0"]');
    expect(row.text()).toMatch(
      /^Couldn't complete this: checkout · OpenObserve did not accept the assistant's approval for this change\. · /,
    );
    expect(row.text()).not.toContain("Created");
    expect(wrapper.find('[data-test="assistant-action-timeline-limits"]').exists()).toBe(false);
  });

  it("names a refused change without a reason as an error", async () => {
    const { wrapper } = mountTimeline([entry({ status: "failed" })]);
    await expand(wrapper);
    expect(wrapper.get('[data-test="assistant-action-entry-c9:0"]').text()).toMatch(
      /^Couldn't complete this: checkout-latency-old · error · /,
    );
  });
  it("B-approvals-rca-V1: a reopened chat's undone update reads Restored, never 'Undo isn't available yet'", async () => {
    // The card and the server's /ai/activity row of chat U, as the reopened chat reads them.
    const card = approvalOf({
      type: "confirmation_required",
      call_id: "apr_0571448ac209ae1d1703",
      kind: "update",
      operation: "UpdateAlert",
      tool: "UpdateAlert",
      targets: [
        {
          type: "alert",
          id: "3LrpP3S4OgYZjmWhBm5Isxoi8vI",
          name: "ta_approvals_rca_update_target",
        },
      ],
    });
    const message: ChatMessage = {
      role: "assistant",
      content: raw(""),
      contentBlocks: [
        { type: "approval", approval: card },
        {
          type: "approval_result",
          resolved: { id: card.id, approved: true, recorded: true, at: 1_794_240_993_000 },
        },
      ],
    };
    const ledger = ledgerFromActivity(
      [message],
      [
        {
          id: "3LsRsIUqfPV6lpNIYWwwn2iyx3d",
          at: 1_794_240_993_504_594,
          tool: "UpdateAlert",
          target: {
            type: "alert",
            id: "3LrpP3S4OgYZjmWhBm5Isxoi8vI",
            name: "ta_approvals_rca_update_target",
          },
          approval: { kind: "approved", by: "ta_rca2@example.com", id: "apr_0571448ac209ae1d1703" },
          result: { state: "undone" },
          undo: { available: false, until: 1_794_327_393_504_594, reason: "already_undone" },
          chat_id: "01a1c118-7db5-72e6-b966-ebff23ab4ece",
        },
      ],
    );
    expect(ledger).toHaveLength(1);
    const { wrapper } = mountTimeline(ledger);
    await expand(wrapper);
    expect(wrapper.get(`[data-test="assistant-action-entry-${ledger[0].id}"]`).text()).toContain(
      "Restored",
    );
    expect(wrapper.get('[data-test="assistant-action-timeline-limits"]').text()).not.toContain(
      "Undo isn't available yet",
    );
  });
});
