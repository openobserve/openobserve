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

import { gt, raw } from "@/types/i18n";

import {
  CHAT_ACTION_ORDER,
  chatMenuActions,
  downloadFormatLabel,
  DOWNLOAD_FORMATS,
  type ChatActionState,
} from "./chatActions";

const OPEN: ChatActionState = {
  editable: true,
  deletable: true,
  pinned: false,
  localPins: false,
  shareable: true,
};

const ids = (state: Partial<ChatActionState>) =>
  chatMenuActions({ ...OPEN, ...state }, gt).map((action) => action.id);

describe("chatMenuActions (#36)", () => {
  it("lists every action of a chat the user can change, in the one order both menus use", () => {
    expect(ids({})).toEqual([...CHAT_ACTION_ORDER]);
    expect(CHAT_ACTION_ORDER).toEqual(["rename", "pin", "share", "download", "delete"]);
    const labels = chatMenuActions(OPEN, gt).map((action) => String(action.label));
    expect(labels).toEqual(["Rename", "Pin", "Share", "Download", "Delete chat"]);
  });

  it("keeps Download for a chat that cannot be changed, and Delete only where it can be removed", () => {
    expect(ids({ editable: false })).toEqual(["download", "delete"]);
    expect(ids({ editable: false, deletable: false })).toEqual(["download"]);
  });

  it("leaves Share out, or keeps it unavailable with the reason the role gives", () => {
    expect(ids({ shareable: false })).not.toContain("share");
    const reason = raw("Only admins can share chats");
    const share = chatMenuActions({ ...OPEN, shareable: false, shareReason: reason }, gt).find(
      (action) => action.id === "share",
    );
    expect(share?.reason).toBe(reason);
  });

  it("names a pin kept in this browser apart from one the server keeps", () => {
    const pin = (state: Partial<ChatActionState>) =>
      String(chatMenuActions({ ...OPEN, ...state }, gt).find((a) => a.id === "pin")?.label);
    expect(pin({ pinned: true })).toBe("Unpin");
    expect(pin({ localPins: true })).toBe("Pin (in this browser)");
    expect(pin({ pinned: true, localPins: true })).toBe("Unpin (in this browser)");
  });

  it("downloads as Markdown or JSON", () => {
    expect(DOWNLOAD_FORMATS.map((format) => String(downloadFormatLabel(format, gt)))).toEqual([
      "Markdown",
      "JSON",
    ]);
  });
});
