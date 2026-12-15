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

import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";

import i18n from "@/locales";

import AssistantCapabilityCards from "./AssistantCapabilityCards.vue";
import { CAPABILITY_CARDS, STARTER_PACK_CARD } from "./welcomeContent";

const LOCALES = import.meta.glob<{ aiAssistant: { capabilities: Record<string, Card> } }>(
  "@/locales/languages/*.json",
  { eager: true, import: "default" },
);

type Card = { description: string };

// At 1024 px a card's text is about 8 rem wide, near 21 characters of xs text a line;
// three lines, less what word wrap leaves at line ends.
const THREE_LINES = 54;

// A CJK character is about two Latin ones wide; a combining mark takes no width.
const WIDE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

function textWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    if (/\p{M}/u.test(char)) continue;
    width += WIDE.test(char) ? 2 : 1;
  }
  return width;
}

describe("AssistantCapabilityCards", () => {
  it("shows each description on up to three lines, so a narrow card does not cut it", () => {
    const wrapper = mount(AssistantCapabilityCards, { global: { plugins: [i18n] } });
    const descriptions = wrapper.findAll('[data-test="assistant-capability-description"]');
    expect(descriptions).toHaveLength(4);
    for (const node of descriptions) expect(node.classes()).toContain("line-clamp-3");
  });

  it("marks only the starter packs card as the best place to start, and names it in the select", async () => {
    const wrapper = mount(AssistantCapabilityCards, {
      props: { cards: [STARTER_PACK_CARD, ...CAPABILITY_CARDS] },
      global: { plugins: [i18n] },
    });
    const badges = wrapper.findAll('[data-test="assistant-capability-badge"]');
    expect(badges).toHaveLength(1);
    expect(badges[0].text()).toBe("Best place to start");
    const starter = wrapper.get('[data-test="assistant-capability-starter"]');
    expect(starter.text()).toContain("Set up starter packs");
    await starter.trigger("click");
    expect(wrapper.emitted("select")![0]).toEqual([
      "Which starter packs fit my data, and what will each one create?",
      undefined,
      "starter",
    ]);
  });

  it.each(Object.entries(LOCALES).map(([path, messages]) => [path.split("/").pop(), messages]))(
    "keeps every %s description within three lines of a 1024 px card",
    (_file, messages) => {
      const cards = messages.aiAssistant.capabilities;
      for (const id of ["query", "incident", "dashboard", "alert"]) {
        const text = cards[id].description;
        expect(textWidth(text), text).toBeLessThanOrEqual(THREE_LINES);
      }
    },
  );
});
