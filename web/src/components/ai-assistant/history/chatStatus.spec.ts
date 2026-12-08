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

import { describe, expect, it } from "vitest";

import { gt } from "@/types/i18n";

import {
  chatStatusClass,
  chatStatusOf,
  chatStatusWord,
  editableTitle,
  inProgressFirst,
  isInProgress,
  liveChatStatus,
} from "./chatStatus";

describe("chatStatus", () => {
  describe("liveChatStatus settles a list summary that still says answering", () => {
    const stale = { sid: "s1", pendingApproval: false, activeTurn: true };

    it("keeps the dot while this tab's own turn runs, whatever the active read says", () => {
      expect(liveChatStatus(stale, { state: "responding.writing" }, new Set())).toBe("answering");
    });

    it("clears it once this tab saw the turn end: done, stopped or failed", () => {
      expect(liveChatStatus(stale, { state: "done", saved: "server" }, null)).toBeNull();
      expect(liveChatStatus(stale, { state: "stopped", steps: 1, partial: true }, null)).toBeNull();
      const failed = { state: "failed", error: { code: "x" } } as never;
      expect(liveChatStatus(stale, failed, null)).toBe("failed");
    });

    it("clears it for a chat that ended in another tab or before a reload, by the active read", () => {
      expect(liveChatStatus(stale, undefined, new Set())).toBeNull();
      expect(liveChatStatus(stale, { state: "idle" }, new Set(["other"]))).toBeNull();
      expect(liveChatStatus(stale, undefined, new Set(["s1"]))).toBe("answering");
    });

    it("trusts the summary until the active read has answered", () => {
      expect(liveChatStatus(stale, undefined, null)).toBe("answering");
    });

    it("leaves a waiting chat waiting", () => {
      expect(liveChatStatus({ ...stale, pendingApproval: true }, undefined, new Set())).toBe(
        "needs_you",
      );
    });
  });

  it("puts a waiting approval before a running answer, and a failed turn only from this tab", () => {
    expect(chatStatusOf({ pendingApproval: true, activeTurn: true })).toBe("needs_you");
    expect(chatStatusOf({ pendingApproval: false, activeTurn: true })).toBe("answering");
    expect(chatStatusOf({ pendingApproval: false, activeTurn: false }, "failed")).toBe("failed");
    expect(chatStatusOf({ pendingApproval: false, activeTurn: false }, "done")).toBeNull();
  });

  it("reads a waiting question this tab holds as Needs you, though the list calls it running (B2)", () => {
    const row = { pendingApproval: false, activeTurn: true };
    expect(chatStatusOf(row, "awaiting_approval")).toBe("needs_you");
    expect(chatStatusOf(row, { state: "awaiting_approval" })).toBe("needs_you");
  });

  it("reads an expired request as Expired, not as a failure", () => {
    const row = { pendingApproval: false, activeTurn: false };
    const turn = { state: "failed", error: { code: "approval_expired" } };
    expect(chatStatusOf(row, turn)).toBe("expired");
    expect(chatStatusOf(row, { state: "failed", error: { code: "provider_error" } })).toBe(
      "failed",
    );
  });

  it("words a waiting chat with its countdown once the end is known", () => {
    expect(chatStatusWord("needs_you", 202_000, 0, gt)).toBe("Needs you · 3:22");
    expect(chatStatusWord("needs_you", null, 0, gt)).toBe("Needs you");
    expect(chatStatusWord("failed", null, 0, gt)).toBe("Failed");
    expect(chatStatusWord("draft", null, 0, gt)).toBe("Draft");
  });

  it("keeps amber and red off a filled row", () => {
    expect(chatStatusClass("needs_you", false)).toBe("text-assistant-signal-attention");
    expect(chatStatusClass("failed", false)).toBe("text-status-error-text");
    expect(chatStatusClass("answering", false)).toBe("text-text-secondary");
    expect(chatStatusClass("needs_you", true)).toBe("text-text-body");
    expect(chatStatusClass("failed", true)).toBe("text-text-body");
  });

  it("counts only chats that still answer or wait as in progress", () => {
    expect(isInProgress("needs_you")).toBe(true);
    expect(isInProgress("answering")).toBe(true);
    expect(isInProgress("failed")).toBe(false);
    expect(isInProgress(null)).toBe(false);
  });

  it("moves in-progress rows first and keeps each set in its own order", () => {
    const rows = [
      { id: "a", s: null },
      { id: "b", s: "answering" },
      { id: "c", s: "failed" },
      { id: "d", s: "needs_you" },
    ] as const;
    expect(inProgressFirst(rows, (row) => row.s).map((row) => row.id)).toEqual([
      "b",
      "d",
      "a",
      "c",
    ]);
  });
});

describe("editableTitle", () => {
  it("drops a cut title's trailing ellipsis and keeps any other title as it is", () => {
    expect(editableTitle("Create a dashboar…")).toBe("Create a dashboar");
    expect(editableTitle("Why so slow ...")).toBe("Why so slow");
    expect(editableTitle("Wait… what?")).toBe("Wait… what?");
  });
});
