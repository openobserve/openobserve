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
import { defineComponent, type Component } from "vue";
import store from "@/test/unit/helpers/store";

vi.mock("@/types/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/types/i18n")>();
  return { ...actual, useI18nTyped: () => ({ t: (key: string) => key }) };
});

vi.mock("@/lib/vue-shortcut-manager", () => ({ useShortcuts: vi.fn() }));

import EvalJobList from "./EvalJobList.vue";
import ScorerList from "./ScorerList.vue";
import ScoreConfigList from "./ScoreConfigList.vue";

const OTableStub = defineComponent({
  name: "OTable",
  props: { data: { type: Array, default: () => [] } },
  template: `<div><template v-for="(row, i) in data" :key="i"><slot name="cell-actions" :row="row" /></template></div>`,
});

const row = { id: "r1", name: "r1", status: "paused", version: 1, scoreConfigs: [] };

const cases: [string, Component, Record<string, unknown>, string[]][] = [
  [
    "EvalJobList",
    EvalJobList,
    { rows: [row], search: "" },
    ["onlineEvals.actions.activate", "onlineEvals.actions.edit", "onlineEvals.actions.delete"],
  ],
  [
    "ScorerList",
    ScorerList,
    { rows: [row], allScorers: [row], jobs: [], scoreConfigs: [], providers: [], search: "" },
    ["onlineEvals.actions.edit", "onlineEvals.actions.export", "onlineEvals.actions.delete"],
  ],
  [
    "ScoreConfigList",
    ScoreConfigList,
    { rows: [row], allScoreConfigs: [row], scorers: [], search: "" },
    ["onlineEvals.actions.edit", "onlineEvals.actions.export", "onlineEvals.actions.delete"],
  ],
];

describe("AI list row actions", () => {
  it.each(cases)(
    "%s names each icon action by aria-label and tooltip",
    (_name, component, props, labels) => {
      const wrapper = mount(component, {
        props,
        global: {
          plugins: [store],
          stubs: {
            OTable: OTableStub,
            EvalListShell: { template: "<div><slot name='table' /></div>" },
          },
        },
      });
      const buttons = wrapper
        .findAllComponents({ name: "OButton" })
        .filter((button) => button.props("size") === "icon-sm");
      expect(buttons.map((button) => button.attributes("aria-label"))).toEqual(labels);
      for (const button of buttons) {
        expect(button.attributes("title")).toBeUndefined();
        expect(button.findComponent({ name: "OTooltip" }).props("content")).toBe(
          button.attributes("aria-label"),
        );
      }
    },
  );
});
