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
import { mount } from "@vue/test-utils";
import { computed } from "vue";
import { raw } from "@/types/i18n";
import AiSectionTabs from "./AiSectionTabs.vue";
import { AI_SECTION_TABS, type AiSectionTab } from "./aiSectionTabs";

function mountTabs(tabs: AiSectionTab[]) {
  return mount(AiSectionTabs, {
    global: {
      stubs: {
        OTabs: { template: "<div><slot /></div>" },
        OTab: { props: ["label"], template: "<div class='tab'>{{ label }}<slot /></div>" },
        OTag: { template: "<span class='count'><slot /></span>" },
        OIcon: true,
      },
      provide: {
        [AI_SECTION_TABS as symbol]: {
          tabs: computed(() => tabs),
          header: computed(() => null),
          active: computed(() => tabs[0].key),
          open: () => {},
        },
      },
    },
  });
}

describe("AiSectionTabs", () => {
  it("shows a tab's count, zero included, and no chip while it is unknown", () => {
    const wrapper = mountTabs([
      { key: "span", label: raw("Spans"), icon: "align-left", count: 0, dataTest: "t-span" },
      {
        key: "trace",
        label: raw("Traces"),
        icon: "account-tree",
        count: 1234,
        dataTest: "t-trace",
      },
      { key: "session", label: raw("Sessions"), icon: "forum", count: null, dataTest: "t-session" },
    ]);
    const tabs = wrapper.findAll(".tab");
    expect(tabs[0].find(".count").text()).toBe("0");
    expect(tabs[1].find(".count").text()).toBe((1234).toLocaleString());
    expect(tabs[1].text()).toContain("Traces");
    expect(tabs[2].find(".count").exists()).toBe(false);
    expect(tabs[2].text()).toContain("Sessions");
  });
});
