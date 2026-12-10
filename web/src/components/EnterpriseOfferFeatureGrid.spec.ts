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
import { raw } from "@/types/i18n";
import EnterpriseOfferFeatureGrid from "@/components/EnterpriseOfferFeatureGrid.vue";

const feature = (key: string, locked: boolean, docsUrl?: string) => ({
  key: key as any,
  name: key,
  note: "note",
  icon: "check",
  locked,
  docsUrl,
});

function mountGrid(enterpriseFeatures: any[]) {
  return mount(EnterpriseOfferFeatureGrid, {
    props: {
      featuresTitle: raw("Title"),
      featuresSubtitle: raw("Subtitle"),
      coreFeatures: [],
      enterpriseFeatures,
    },
    global: { plugins: [i18n] },
  });
}

describe("EnterpriseOfferFeatureGrid", () => {
  it("shows the empty state only when there is nothing to list", () => {
    const wrapper = mountGrid([]);
    expect(wrapper.find('[data-test="enterprise-upgrade-features-empty"]').exists()).toBe(true);
  });

  it("lists locked and allowed rows without the empty state", () => {
    const wrapper = mountGrid([feature("incidents", true), feature("nodes", false, "https://d/")]);
    expect(wrapper.find('[data-test="enterprise-upgrade-features-empty"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="enterprise-upgrade-feature-item"]')).toHaveLength(2);
  });

  it("marks only an allowed row that has docs with the external link icon", () => {
    const wrapper = mountGrid([
      feature("incidents", true, "https://d/"),
      feature("nodes", false, "https://d/"),
      feature("passwordPolicy", false),
    ]);
    const rows = wrapper.findAll('[data-test="enterprise-upgrade-feature-item"]');
    const icon = '[data-test="enterprise-upgrade-feature-external-link"]';
    expect(rows[0].find(icon).exists()).toBe(false);
    expect(rows[1].find(icon).exists()).toBe(true);
    expect(rows[2].find(icon).exists()).toBe(false);
  });

  it("emits open-feature with the key of the clicked row", async () => {
    const wrapper = mountGrid([feature("incidents", true), feature("nodes", false, "https://d/")]);
    await wrapper.findAll('[data-test="enterprise-upgrade-feature-item"]')[1].trigger("click");
    expect(wrapper.emitted("open-feature")).toEqual([["nodes"]]);
  });
});
