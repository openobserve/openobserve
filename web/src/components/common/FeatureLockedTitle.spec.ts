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
import { createStore } from "vuex";
import i18n from "@/locales";
import FeatureLocked from "@/components/common/FeatureLocked.vue";

vi.mock("vue-router", () => ({
  useRoute: () => ({ params: { feature: "traces" }, query: { org_identifier: "acme" } }),
}));

const titleFor = (lock: string) => {
  document.title = "";
  const zoConfig = { feature_names: { traces: "Traces" }, feature_locks: { traces: lock } };
  mount(FeatureLocked, {
    global: {
      plugins: [
        i18n,
        createStore({
          state: () => ({ zoConfig, organizations: [{ identifier: "acme", name: "Acme" }] }),
        }),
      ],
      stubs: { OPageLayout: { template: "<div><slot /></div>" } },
    },
  });
  return document.title;
};

describe("FeatureLocked tab title", () => {
  it("names the contract when a contract locks the page", () => {
    expect(titleFor("contract")).toContain("Not included in your contract");
  });

  it("leaves a licence lock to the route's title", () => {
    expect(titleFor("license")).toBe("");
  });
});
