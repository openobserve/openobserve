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

import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import type * as I18n from "@/types/i18n";

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof I18n>();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

import PromptLabelsPanel from "./PromptLabelsPanel.vue";

describe("PromptLabelsPanel", () => {
  // A keyboard user reaches the hint by Tab, as a pointer user does by hover.
  it("puts the labels hint on a focusable, named info icon", () => {
    const wrapper = mount(PromptLabelsPanel, {
      props: {
        labels: [],
        versions: [],
        selectedVersion: 1,
        protectedLabels: [],
        busy: false,
        readOnly: true,
        saveLabel: async () => true,
      },
      global: { stubs: { OTable: { template: "<div><slot name='toolbar' /></div>" } } },
    });

    const hint = wrapper.find('[data-test="prompt-labels-help"]');
    expect(hint.attributes("tabindex")).toBe("0");
    expect(hint.attributes("role")).toBe("img");
    expect(hint.attributes("aria-label")).toBe("aiObservability.promptManagement.labelsHelp");
  });
});
