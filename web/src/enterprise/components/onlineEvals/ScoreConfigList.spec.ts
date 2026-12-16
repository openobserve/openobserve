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

// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual: any = await importOriginal();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

vi.mock("@/lib/vue-shortcut-manager", () => ({ useShortcuts: vi.fn() }));

import ScoreConfigList from "./ScoreConfigList.vue";

const mountWithToolbar = (props: Record<string, unknown>) =>
  mount(ScoreConfigList, {
    props: { rows: [], allScoreConfigs: [], scorers: [], search: "", ...props },
    global: {
      stubs: {
        OTable: { template: "<div><slot name='toolbar' /></div>" },
        EvalListShell: { template: "<div><slot name='table' /></div>" },
      },
    },
  });
const summary = '[data-test="score-config-list-summary"]';

describe("ScoreConfigList summary strip", () => {
  it("hides the filter chips while there is nothing to filter", () => {
    expect(mountWithToolbar({}).find(summary).exists()).toBe(false);
  });

  it("shows real counts once a row exists", () => {
    const wrapper = mountWithToolbar({ rows: [{ id: "c", name: "c", data_type: "boolean" }] });
    expect(wrapper.get('[data-test="score-config-summary-all"]').text()).toContain("1");
  });

  it("keeps the chips while a search matches nothing, so an active chip stays visible", () => {
    const wrapper = mountWithToolbar({ search: "zzz" });
    expect(wrapper.get('[data-test="score-config-summary-all"]').text()).not.toContain("—");
  });
});

describe("ScoreConfigList cancelled first load", () => {
  const mountEmpty = (cancelled: boolean) =>
    mount(ScoreConfigList, {
      props: { rows: [], allScoreConfigs: [], scorers: [], search: "", cancelled },
      global: {
        stubs: {
          OTable: { template: "<div><slot name='empty' /></div>" },
          EvalListShell: { template: "<div><slot name='table' /></div>" },
        },
      },
    });

  it("shows the cancelled state with its Refresh, not the first-run empty state", async () => {
    const wrapper = mountEmpty(true);
    const state = wrapper.findComponent('[data-test="score-config-cancelled"]');
    expect(state.props("preset")).toBe("page-cancelled");
    expect(wrapper.find('[data-test="score-config-empty-state"]').exists()).toBe(false);
    state.vm.$emit("action", "refresh");
    expect(wrapper.emitted("refresh")).toHaveLength(1);
  });

  it("keeps the first-run empty state when nothing was cancelled", () => {
    const wrapper = mountEmpty(false);
    expect(wrapper.find('[data-test="score-config-cancelled"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="score-config-empty-state"]').exists()).toBe(true);
  });
});
