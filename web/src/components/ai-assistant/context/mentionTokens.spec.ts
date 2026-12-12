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
  carryMentions,
  inlineMentionIds,
  insertMention,
  mentionParts,
  mentionRanges,
  placeTokens,
  recordLoss,
  selectTokenToDelete,
  takeLoss,
  tokenAround,
  tokenToDelete,
  typedMention,
  withoutTokens,
  type MentionLoss,
} from "./mentionTokens";

const chip = (
  id: string,
  label: string,
  tokenAt?: number,
  provenance: ContextChip["provenance"] = "mention",
): ContextChip => ({
  id,
  kind: "panel",
  label: raw(label),
  sizeBytes: label.length,
  provenance,
  sent: "whitelist",
  ...(tokenAt !== undefined && { tokenAt }),
});

const span = (text: string, ranges: { start: number; end: number }[]) =>
  ranges.map(({ start, end }) => text.slice(start, end));

describe("mentionRanges", () => {
  it.each([
    ["a picked token", "what is on @Checkout?", [chip("m1", "Checkout", 11)], ["@Checkout"]],
    [
      "two tokens, left to right",
      "@Checkout vs @Payments today",
      [chip("m2", "Payments", 13), chip("m1", "Checkout", 0)],
      ["@Checkout", "@Payments"],
    ],
    [
      "a label with regex characters",
      "see @app.log (prod)[1]* now",
      [chip("m1", "app.log (prod)[1]*", 4)],
      ["@app.log (prod)[1]*"],
    ],
    [
      "a token before punctuation",
      "(@Checkout), right?",
      [chip("m1", "Checkout", 1)],
      ["@Checkout"],
    ],
    ["no token for a chip no pick placed", "on @Checkout", [chip("m1", "Checkout")], []],
    ["no token where the text moved away", "on @Checkout", [chip("m1", "Checkout", 0)], []],
    ["no token glued to a word before it", "ops@Checkout", [chip("m1", "Checkout", 3)], []],
    ["no token glued to a word after it", "@Checkouts", [chip("m1", "Checkout", 0)], []],
    ["no empty label", "a bare @ sign", [chip("m1", "", 7)], []],
    ["no offset that is not a whole number", "@Checkout", [chip("m1", "Checkout", 0.5)], []],
  ])("finds %s", (_name, text, chips, tokens) => {
    expect(span(text, mentionRanges(text, chips))).toEqual(tokens);
  });

  it("tells apart two chips that share a label by where each token sits", () => {
    const text = "@default and @default";
    expect(mentionRanges(text, [chip("s2", "default", 13), chip("s1", "default", 0)])).toEqual([
      { start: 0, end: 8, chipId: "s1" },
      { start: 13, end: 21, chipId: "s2" },
    ]);
  });
});

describe("inlineMentionIds", () => {
  it("draws inline only the chips whose token stands in the text", () => {
    const starter = chip("starter-stream-default", "default");
    const board = chip("m1", "Checkout", 3);
    const door = chip("d1", "Checkout", undefined, "door");
    expect(inlineMentionIds("on @Checkout and @default", [board, starter, door])).toEqual(
      new Set(["m1"]),
    );
  });
});

describe("mentionParts", () => {
  it("splits the text into plain runs and tokens that join back into it", () => {
    const text = "@a, then @b.";
    const parts = mentionParts(text, [chip("a", "a", 0), chip("b", "b", 9)]);
    expect(parts.map((part) => [part.text, part.token])).toEqual([
      ["@a", true],
      [", then ", false],
      ["@b", true],
      [".", false],
    ]);
    expect(parts.map((part) => part.text).join("")).toBe(text);
    expect(parts.filter((part) => part.token).map((part) => part.chipId)).toEqual(["a", "b"]);
  });

  it("is one plain run without tokens", () => {
    expect(mentionParts("plain", [])).toEqual([{ text: "plain", token: false, start: 0 }]);
  });
});

describe("tokenToDelete", () => {
  const text = "on @Checkout now";
  const chips = [chip("m1", "Checkout", 3)];
  it.each([
    ["Backspace right after the token", 12, "Backspace", { start: 3, end: 12 }],
    ["Delete right before the token", 3, "Delete", { start: 3, end: 12 }],
    ["Backspace after the trailing space", 13, "Backspace", null],
    ["Backspace inside the token", 8, "Backspace", null],
    ["Delete right after the token", 12, "Delete", null],
    ["Backspace right before the token", 3, "Backspace", null],
  ] as const)("%s", (_name, caret, key, range) => {
    const found = tokenToDelete(text, caret, key, chips);
    expect(found && { start: found.start, end: found.end }).toEqual(range);
  });

  it("leaves a typed `@query` that spells a staged label to delete one character at a time", () => {
    const typed = "@Checkout and @Checkout";
    expect(tokenToDelete(typed, 23, "Backspace", [chip("m1", "Checkout", 0)])).toBeNull();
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
  const chips = [chip("m1", "Checkout", 3)];

  it.each([
    ["the token at the end of the text", "on @Checkout", 12, [3, 12]],
    ["the token and the space a pick put after it", "on @Checkout now", 12, [3, 13]],
  ])("selects %s for a plain Backspace after it", (_name, value, caret, selected) => {
    const el = field(value, caret);
    expect(selectTokenToDelete(key("Backspace"), el, chips)).toBe(true);
    expect([el.selectionStart, el.selectionEnd]).toEqual(selected);
  });

  it("keeps the space after a token glued to punctuation before it", () => {
    const el = field("on(@Checkout now", 12);
    expect(selectTokenToDelete(key("Backspace"), el, chips)).toBe(true);
    expect([el.selectionStart, el.selectionEnd]).toEqual([3, 12]);
  });

  it.each([
    ["a word delete", key("Backspace", { altKey: true }), field("on @Checkout", 12)],
    ["a selection", key("Backspace"), field("on @Checkout", 4, 12)],
    ["another key", key("a"), field("on @Checkout", 12)],
  ])("leaves %s to the browser", (_name, event, el) => {
    const before = [el.selectionStart, el.selectionEnd];
    expect(selectTokenToDelete(event, el, chips)).toBe(false);
    expect([el.selectionStart, el.selectionEnd]).toEqual(before);
  });
});

describe("tokenAround", () => {
  it("holds a caret inside a token or at its end, not before its @", () => {
    const text = "on @Checkout now";
    const chips = [chip("m1", "Checkout", 3)];
    expect(tokenAround(text, 12, chips)?.start).toBe(3);
    expect(tokenAround(text, 5, chips)?.start).toBe(3);
    expect(tokenAround(text, 3, chips)).toBeNull();
    expect(tokenAround(text, 13, chips)).toBeNull();
  });
});

describe("typedMention", () => {
  // The caret sits where the one `|` is; the bar is not part of the text.
  const at = (marked: string) => {
    const caret = marked.indexOf("|");
    return { text: marked.slice(0, caret) + marked.slice(caret + 1), caret };
  };

  it.each([
    ["one word", "why @che|", { at: 4, query: "che", end: 8 }],
    ["a bare @", "why @|", { at: 4, query: "", end: 5 }],
    ["several words", "compare @payments lat|", { at: 8, query: "payments lat", end: 21 }],
    ["a trailing space", "compare @payments |", { at: 8, query: "payments ", end: 18 }],
    ["the rest of the word under the caret", "on @pay|ments now", { at: 3, query: "pay", end: 12 }],
    [
      "no word after a space before the caret",
      "on @payments |now",
      { at: 3, query: "payments ", end: 13 },
    ],
    ["an @ at the start of a later line", "hi\n@che|", { at: 3, query: "che", end: 7 }],
    ["an @ inside a word is part of the query", "@ops@acme|", { at: 0, query: "ops@acme", end: 9 }],
  ])("reads %s", (_, marked, expected) => {
    const { text, caret } = at(marked);
    expect(typedMention(text, caret, [])).toEqual(expected);
  });

  it.each([
    ["an @ inside a word", "ops@acme.com|"],
    ["an @ followed by a space", "a @ b|"],
    ["an @ on an earlier line", "@che\nnow|"],
    ["no @ at all", "why|"],
  ])("finds none for %s", (_, marked) => {
    const { text, caret } = at(marked);
    expect(typedMention(text, caret, [])).toBeNull();
  });

  it("ends at a picked token: on it, after it, or between its @ and the caret", () => {
    const chips = [chip("m1", "Checkout", 3)];
    expect(typedMention("on @Checkout", 8, chips)).toBeNull();
    expect(typedMention("on @Checkout now", 16, chips)).toBeNull();
    expect(typedMention("on @Checkout and @pay", 21, chips)).toEqual({
      at: 17,
      query: "pay",
      end: 21,
    });
  });

  it("stays shut for a query that grows from one that matched nothing, and opens once it no longer does", () => {
    const ended = { at: 4, query: "che is" };
    expect(typedMention("why @che is down", 16, [], ended)).toBeNull();
    expect(typedMention("why @che is", 11, [], ended)).toBeNull();
    expect(typedMention("why @che i", 10, [], ended)?.query).toBe("che i");
    expect(typedMention("so why @che is", 14, [], ended)?.query).toBe("che is");
  });
});

describe("carryMentions", () => {
  const board = chip("m1", "Checkout", 3);
  const stream = chip("m2", "payments", 17);
  const text = "on @Checkout and @payments";
  const carry = (after: string, caret?: number, chips = [board, stream]) => {
    const carried = carryMentions(text, after, chips, caret);
    return { at: Object.fromEntries(carried.at), lost: carried.lost.map((c) => c.id) };
  };

  it.each([
    ["typing after the last token", `${text} now`, undefined, { m1: 3, m2: 17 }, []],
    ["typing before every token", `so ${text}`, 3, { m1: 6, m2: 20 }, []],
    ["typing between two tokens", "on @Checkout or @payments", 14, { m1: 3, m2: 16 }, []],
    ["typing inside a token", "on @Checkxout and @payments", 10, { m2: 18 }, ["m1"]],
    ["a partial delete", "on @Check and @payments", 9, { m2: 14 }, ["m1"]],
    ["typing onto a token's end", "on @Checkouts and @payments", 13, { m2: 18 }, ["m1"]],
    ["typing glued to a token's @", "on x@Checkout and @payments", 4, { m2: 18 }, ["m1"]],
    ["select-all delete", "", 0, {}, ["m1", "m2"]],
  ])("after %s, moves each token or loses it", (_name, after, caret, at, lost) => {
    expect(carry(after, caret)).toEqual({ at, lost });
  });

  it("keeps every token in place when the text did not change, even with the caret inside one", () => {
    expect(carry(text, 8)).toEqual({ at: { m1: 3, m2: 17 }, lost: [] });
  });

  it("never loses a chip no pick placed, even when the text spells its label", () => {
    const starter = chip("starter-stream-default", "default");
    expect(carryMentions("@default", "@default_", [starter], 9)).toEqual({
      at: new Map(),
      lost: [],
    });
  });

  describe("two chips sharing one label", () => {
    const logs = chip("s1", "default", 0);
    const dash = chip("s2", "default", 13);
    const both = "@default and @default ";

    it("loses the chip whose token went, the newer one", () => {
      const carried = carryMentions(both, "@default and  ", [logs, dash], 13);
      expect(carried.lost.map((c) => c.id)).toEqual(["s2"]);
      expect(Object.fromEntries(carried.at)).toEqual({ s1: 0 });
    });

    it("loses the older chip and moves the other when the first token went", () => {
      const carried = carryMentions(both, "and @default ", [logs, dash], 0);
      expect(carried.lost.map((c) => c.id)).toEqual(["s1"]);
      expect(Object.fromEntries(carried.at)).toEqual({ s2: 4 });
    });

    it("reads the caret where the text alone repeats, so the deleted token is the one lost", () => {
      const twins = "@default @default ";
      const carried = carryMentions(twins, "@default ", [logs, chip("s2", "default", 9)], 0);
      expect(carried.lost.map((c) => c.id)).toEqual(["s1"]);
      expect(Object.fromEntries(carried.at)).toEqual({ s2: 0 });
    });
  });
});

describe("withoutTokens", () => {
  it("takes out each standing token with the space its pick put after it, and nothing else", () => {
    const text = "on @Checkout now @payments";
    const chips = [chip("m1", "Checkout", 3), chip("m2", "payments", 17)];
    expect(withoutTokens(text, [chips[0]])).toBe("on now @payments");
    expect(withoutTokens(text, chips)).toBe("on now ");
    expect(withoutTokens("on @Checkouts", [chips[0]])).toBe("on @Checkouts");
  });
});

describe("placeTokens", () => {
  it("moves each chip to its new offset and keeps the array when none moved", () => {
    const chips = [chip("m1", "Checkout", 3), chip("d1", "door", undefined, "door")];
    expect(placeTokens(chips, new Map([["m1", 3]]))).toBe(chips);
    const placed = placeTokens(chips, new Map([["m1", 6]]));
    expect(placed.map((c) => c.tokenAt)).toEqual([6, undefined]);
    expect(placed[1]).toBe(chips[1]);
  });
});

describe("recordLoss and takeLoss", () => {
  const board = chip("m1", "Checkout", 3);

  it("gives back the chips lost at a text when an undo returns to it, once", () => {
    const losses: MentionLoss[] = [];
    recordLoss(losses, "on @Checkout", [board]);
    expect(takeLoss(losses, "on ")).toEqual([]);
    expect(takeLoss(losses, "on @Checkout")).toEqual([board]);
    expect(takeLoss(losses, "on @Checkout")).toEqual([]);
  });

  it("records nothing for an edit that lost nothing, and keeps only the latest twenty", () => {
    const losses: MentionLoss[] = [];
    recordLoss(losses, "on @Checkout", []);
    expect(losses).toEqual([]);
    for (let i = 0; i < 25; i += 1) recordLoss(losses, `${i} @Checkout`, [board]);
    expect(losses).toHaveLength(20);
    expect(losses[0].text).toBe("5 @Checkout");
  });

  it("gives back only a chip whose token stands whole in the restored text", () => {
    const losses: MentionLoss[] = [];
    recordLoss(losses, "on @Checkout", [board]);
    expect(takeLoss(losses, "on @Checkout")).toEqual([board]);
    recordLoss(losses, "xx", [board]);
    expect(takeLoss(losses, "xx")).toEqual([]);
  });
});
