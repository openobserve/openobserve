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

// A card is 10.5 rem wide at 1440 px (the 43.5 rem column in four), leaving about 24 characters of xs text a line.
const TWO_LINES = 42;

describe("AssistantCapabilityCards", () => {
  it("keeps every description within the two lines a card shows at 1440 px (#35)", () => {
    const wrapper = mount(AssistantCapabilityCards, { global: { plugins: [i18n] } });
    const descriptions = wrapper
      .findAll('[data-test="assistant-capability-description"]')
      .map((node) => node.text());
    expect(descriptions).toHaveLength(4);
    for (const text of descriptions) expect(text.length, text).toBeLessThanOrEqual(TWO_LINES);
  });
});
