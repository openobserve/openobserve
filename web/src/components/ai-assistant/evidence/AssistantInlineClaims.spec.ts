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
import { afterEach, describe, expect, it } from "vitest";
import { computed, defineComponent, h, provide } from "vue";

import type { StepFacts } from "@/composables/assistant/pure";
import { raw } from "@/types/i18n";

import AssistantInlineClaims from "./AssistantInlineClaims.vue";
import { claimSourcesKey, type ClaimSource } from "./evidenceText";

function mountClaims(html: string, count: number) {
  const claims = Array.from({ length: count }, (_, index) => `c${index}`);
  const numbers = new Map(claims.map((id, index) => [id, index + 1]));
  const sources = new Map<string, ClaimSource>(
    claims.map((id, index) => [
      id,
      { n: index + 1, id: `s-${index + 1}`, step: {} as StepFacts, title: raw(`Query ${id}`) },
    ]),
  );
  const Host = defineComponent(() => {
    provide(
      claimSourcesKey,
      computed(() => sources),
    );
    return () =>
      h("div", [h("p", { innerHTML: html }), h(AssistantInlineClaims, { claims, numbers })]);
  });
  return mount(Host, { attachTo: document.body });
}

const slot = (index: number) => `<span data-claim="${index}"></span>`;

describe("AssistantInlineClaims", () => {
  afterEach(() => (document.body.innerHTML = ""));

  it("collapses three or more side-by-side consecutive numbers into one range mark", async () => {
    const wrapper = mountClaims(`Total ${slot(0)}${slot(1)} ${slot(2)}. Also ${slot(3)}`, 4);
    await flushPromises();
    const chips = wrapper.findAll('[data-test^="assistant-claim-"]');
    expect(chips.map((chip) => chip.text())).toEqual(["1–3", "4"]);
    expect(chips[0].attributes("aria-label")).toBe("Sources 1 to 3");
    expect(chips[1].attributes("aria-label")).toBe("Source 4: Query c3");
  });

  it("keeps a pair, or numbers with words between them, as separate marks", async () => {
    const wrapper = mountClaims(`A ${slot(0)}${slot(1)} and ${slot(2)}`, 3);
    await flushPromises();
    const chips = wrapper.findAll('[data-test^="assistant-claim-"]');
    expect(chips.map((chip) => chip.text())).toEqual(["1", "2", "3"]);
  });
});
