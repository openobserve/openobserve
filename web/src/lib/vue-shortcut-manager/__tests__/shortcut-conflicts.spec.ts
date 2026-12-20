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

import {
  SHORTCUT_REGISTRY,
  getShortcutDef,
  getShortcutDisplay,
  setDictationReady,
  resolveShortcutKeys,
  type ShortcutCapabilities,
} from "../shortcutRegistry";

// Everything on: the audit must hold on the build that shows the most rows.
const ALL_ON: ShortcutCapabilities = {
  isEnterprise: true,
  isCloud: true,
  isMetaOrg: true,
  onlineEvalsEnabled: true,
  incidentsEnabled: true,
  modelPricingEnabled: true,
  rbacEnabled: true,
  aiEnabled: true,
  downtimesEnabled: true,
  cipherKeysEnabled: true,
  assistantCanChat: true,
};

// The dashboard binds Escape to both layout-edit and kiosk exit; only one of them is ever live.
const SHARED_ON_PURPOSE = ["dashboard escape"];

/** Every visible, registerable binding as `scope keys` for one platform. */
function visibleBindings(mac: boolean): string[] {
  return SHORTCUT_REGISTRY.flatMap((group) => {
    if (group.visible && !group.visible(ALL_ON)) return [];
    return group.shortcuts
      .filter((entry) => !entry.visible || entry.visible(ALL_ON))
      .flatMap((entry) => {
        const def = getShortcutDef(entry.id);
        if (!def) return [];
        return resolveShortcutKeys(def, mac).map((key) => `${group.scope ?? "global"} ${key}`);
      });
  });
}

describe("shortcut conflict audit (10 §6.4)", () => {
  it.each([false, true])("no two visible entries share keys and scope (mac: %s)", (mac) => {
    const bindings = visibleBindings(mac);
    const duplicates = bindings.filter(
      (b, i) => bindings.indexOf(b) !== i && !SHARED_ON_PURPOSE.includes(b),
    );
    expect(duplicates).toEqual([]);
  });

  it("keeps Ctrl+I global with no editor-scoped twin", () => {
    const bindings = visibleBindings(false);
    expect(bindings).toContain("global ctrl+i");
    expect(bindings).not.toContain("editor ctrl+i");
  });

  it("puts the assistant's Escape in its own scope, apart from closeDialog", () => {
    expect(getShortcutDef("assistantClose")?.scope).toBe("assistant");
    expect(getShortcutDef("closeDialog")?.scope).toBeUndefined();
  });

  it("covers the go-to-answer and tab-focus rows of round 2 (X-24, X-28)", () => {
    expect(visibleBindings(false)).toEqual(
      expect.arrayContaining(["assistantComposer ctrl+up", "editor ctrl+m"]),
    );
    expect(visibleBindings(true)).toEqual(
      expect.arrayContaining(["assistantComposer meta+up", "editor ctrl+shift+m"]),
    );
  });

  it("gives dictation its own chord, apart from assistantOpen, as a display entry that binds nothing", () => {
    expect(getShortcutDef("assistantComposerDictate")).toBeUndefined();
    expect(getShortcutDisplay("assistantComposerDictate")).toBe("ctrl+shift+d");
    expect(getShortcutDisplay("assistantOpen")).toBe("ctrl+i");
  });

  it("shows both newline keys of the composer", () => {
    expect(getShortcutDisplay("assistantComposerNewline")).toBe("shift+enter");
    expect(getShortcutDisplay("assistantComposerNewlineMod")).toBe("ctrl+enter");
  });

  it("lists the dictate chord only while the assistant says dictation is ready", () => {
    const entry = SHORTCUT_REGISTRY.flatMap((group) => group.shortcuts).find(
      (shortcut) => shortcut.id === "assistantComposerDictate",
    )!;
    expect(entry.visible!(ALL_ON)).toBe(false);
    setDictationReady(true);
    expect(entry.visible!(ALL_ON)).toBe(true);
    setDictationReady(false);
  });

  it("never binds the palette chord to the assistant", () => {
    const assistantKeys = ["assistantOpen", "assistantHistory", "assistantNewChat"].flatMap((id) =>
      resolveShortcutKeys(getShortcutDef(id)!, true),
    );
    expect(assistantKeys).not.toContain("meta+k");
  });
});
