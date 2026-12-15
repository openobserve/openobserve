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
import i18n from "@/locales";
import DrilldownDimensionList from "./DrilldownDimensionList.vue";

const mountList = (items: { field: string; label: string; checked: boolean; metric: string }[]) =>
  mount(DrilldownDimensionList, {
    props: { items, selectedCount: 0, comparing: false },
    global: { plugins: [i18n] },
  });

describe("DrilldownDimensionList", () => {
  it("shows no no-match message when there are no fields and no search", () => {
    const wrapper = mountList([]);
    expect(wrapper.find('[data-test="logs-drilldown-dimensions-no-match"]').exists()).toBe(false);
  });

  it("shows the no-match message when a search hides every field", async () => {
    const wrapper = mountList([{ field: "level", label: "level", checked: false, metric: "—" }]);
    await wrapper.find('[data-test="logs-drilldown-dimensions-search"] input').setValue("zzz");
    expect(wrapper.find('[data-test="logs-drilldown-dimensions-no-match"]').exists()).toBe(true);
  });
});
