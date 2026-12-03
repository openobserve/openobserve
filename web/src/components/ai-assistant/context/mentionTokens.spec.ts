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

import type { ContextChip } from "@/composables/assistant";
import { raw } from "@/types/i18n";

import {
  inlineMentionIds,
  insertMention,
  lostMentions,
  mentionLabels,
  mentionParts,
  mentionRanges,
  selectTokenToDelete,
  tokenAround,
  tokenToDelete,
} from "./mentionTokens";

const chip = (
  id: string,
  label: string,
  provenance: ContextChip["provenance"] = "mention",
): ContextChip => ({
  id,
  kind: "panel",
  label: raw(label),
  sizeBytes: label.length,
  provenance,
  sent: "whitelist",
});

const span = (text: string, ranges: { start: number; end: number }[]) =>
  ranges.map(({ start, end }) => text.slice(start, end));

describe("mentionRanges", () => {
  it.each([
    ["one label", "what is on @Checkout?", ["Checkout"], ["@Checkout"]],
    [
      "two labels",
      "@Checkout vs @Payments today",
      ["Checkout", "Payments"],
      ["@Checkout", "@Payments"],
    ],
    [
      "a repeated label, one token each",
      "@Checkout and @Checkout",
      ["Checkout"],
      ["@Checkout", "@Checkout"],
    ],
    [
      "a label with regex characters",
      "see @app.log (prod)[1]* now",
      ["app.log (prod)[1]*"],
      ["@app.log (prod)[1]*"],
    ],
    ["the longer of two labels at one @", "@My board here", ["My", "My board"], ["@My board"]],
    ["a label without its @", "Checkout only", ["Checkout"], []],
    ["no empty label", "a bare @ sign", [""], []],
    ["no token glued to a word before it", "ops@Checkout", ["Checkout"], []],
    ["no token glued to a word after it", "@Checkouts and @Checkout_v2", ["Checkout"], []],
    ["a token before punctuation", "(@Checkout), right?", ["Checkout"], ["@Checkout"]],
    [
      "the shorter label where the longer is not whole",
      "@My boardroom",
      ["My", "My board"],
      ["@My"],
    ],
  ])("finds %s", (_name, text, labels, tokens) => {
    expect(span(text, mentionRanges(text, labels))).toEqual(tokens);
  });

  it("keeps offsets on the text, so each part maps back", () => {
    expect(mentionRanges("hi @a and @b", ["a", "b"])).toEqual([
      { start: 3, end: 5, label: "a" },
      { start: 10, end: 12, label: "b" },
    ]);
  });
});

describe("mentionParts", () => {
  it("splits the text into plain runs and tokens that join back into it", () => {
    const text = "@a, then @b.";
    const parts = mentionParts(text, ["a", "b"]);
    expect(parts.map((part) => [part.text, part.token])).toEqual([
      ["@a", true],
      [", then ", false],
      ["@b", true],
      [".", false],
    ]);
    expect(parts.map((part) => part.text).join("")).toBe(text);
  });

  it("is one plain run without labels", () => {
    expect(mentionParts("plain", [])).toEqual([{ text: "plain", token: false, start: 0 }]);
  });
});

describe("tokenToDelete", () => {
  const text = "on @Checkout now";
  it.each([
    ["Backspace right after the token", 12, "Backspace", { start: 3, end: 12 }],
    ["Delete right before the token", 3, "Delete", { start: 3, end: 12 }],
    ["Backspace after the trailing space", 13, "Backspace", null],
    ["Backspace inside the token", 8, "Backspace", null],
    ["Delete right after the token", 12, "Delete", null],
    ["Backspace right before the token", 3, "Backspace", null],
  ] as const)("%s", (_name, caret, key, range) => {
    const found = tokenToDelete(text, caret, key, ["Checkout"]);
    expect(found && { start: found.start, end: found.end }).toEqual(range);
  });
});

describe("insertMention", () => {
  it.each([
    ["at the end", "what is on @che", 11, 15, { text: "what is on @Checkout ", caret: 21 }],
    ["before a space it reuses", "on @che today", 3, 7, { text: "on @Checkout today", caret: 13 }],
    ["before a new line", "@che\nmore", 0, 4, { text: "@Checkout \nmore", caret: 10 }],
  ])("puts `@label ` in place of the typed query %s", (_name, text, at, end, result) => {
    expect(insertMention(text, at, end, "Checkout")).toEqual(result);
  });
});

describe("selectTokenToDelete", () => {
  const field = (value: string, caret: number, end = caret) => {
    const el = document.createElement("textarea");
    el.value = value;
    el.setSelectionRange(caret, end);
    return el;
  };
  const key = (name: string, init: KeyboardEventInit = {}) =>
    new KeyboardEvent("keydown", { key: name, ...init });

  it("selects the whole token for a plain Backspace after it, so the delete takes it all", () => {
    const el = field("on @Checkout", 12);
    expect(selectTokenToDelete(key("Backspace"), el, ["Checkout"])).toBe(true);
    expect([el.selectionStart, el.selectionEnd]).toEqual([3, 12]);
  });

  it.each([
    ["a word delete", key("Backspace", { altKey: true }), field("on @Checkout", 12)],
    ["a selection", key("Backspace"), field("on @Checkout", 4, 12)],
    ["another key", key("a"), field("on @Checkout", 12)],
  ])("leaves %s to the browser", (_name, event, el) => {
    const before = [el.selectionStart, el.selectionEnd];
    expect(selectTokenToDelete(event, el, ["Checkout"])).toBe(false);
    expect([el.selectionStart, el.selectionEnd]).toEqual(before);
  });
});

describe("tokenAround", () => {
  it("holds a caret inside a token or at its end, not before its @", () => {
    const text = "on @Checkout now";
    expect(tokenAround(text, 12, ["Checkout"])?.start).toBe(3);
    expect(tokenAround(text, 5, ["Checkout"])?.start).toBe(3);
    expect(tokenAround(text, 3, ["Checkout"])).toBeNull();
    expect(tokenAround(text, 13, ["Checkout"])).toBeNull();
  });
});

describe("mention chips", () => {
  const board = chip("m1", "Checkout");
  const stream = chip("m2", "payments");
  const door = chip("d1", "Checkout", "door");

  it("labels only the chips picked from the @ menu", () => {
    expect(mentionLabels([board, door, stream])).toEqual(["Checkout", "payments"]);
  });

  it("draws inline only a mention chip whose token is in the text", () => {
    expect(inlineMentionIds("on @Checkout", [board, stream, door])).toEqual(new Set(["m1"]));
  });

  it.each([
    ["typing inside a token", "on @Checkout and @payments", "on @Checkxout and @payments", ["m1"]],
    ["a partial delete", "on @Checkout and @payments", "on @Check and @payments", ["m1"]],
    ["select-all delete", "on @Checkout and @payments", "", ["m1", "m2"]],
    ["one of two copies gone", "@Checkout or @Checkout", "@Checkout or ", []],
    ["typing after a token", "on @Checkout ", "on @Checkout now", []],
    ["typing onto a token's end", "on @Checkout", "on @Checkouts", ["m1"]],
  ])("unstages after %s only the chips whose last token went", (_name, before, after, ids) => {
    expect(lostMentions(before, after, [board, stream, door]).map((c) => c.id)).toEqual(ids);
  });

  it("never unstages a mention chip whose token was never in the text", () => {
    expect(lostMentions("summarise errors", "summarise", [board])).toEqual([]);
  });

  describe("two chips sharing one label", () => {
    const logs = chip("s1", "default");
    const dash = chip("s2", "default");

    it("draws one chip inline per token, the latest staged first, so the other keeps its pill", () => {
      expect(inlineMentionIds("@default and @default", [logs, dash])).toEqual(
        new Set(["s1", "s2"]),
      );
      expect(inlineMentionIds("on @default", [logs, dash])).toEqual(new Set(["s2"]));
      expect(inlineMentionIds("on nothing", [logs, dash])).toEqual(new Set());
    });

    it("unstages one chip when one of their two tokens goes, and both when both go", () => {
      const both = "@default and @default";
      expect(lostMentions(both, "@default and ", [logs, dash]).map((c) => c.id)).toEqual(["s1"]);
      expect(lostMentions(both, "and", [logs, dash]).map((c) => c.id)).toEqual(["s1", "s2"]);
    });
  });
});
