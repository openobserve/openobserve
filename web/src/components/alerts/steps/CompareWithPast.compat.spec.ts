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

import { describe, it, expect } from "vitest";
import { mount } from "@vue/test-utils";
import CompareWithPast from "./CompareWithPast.vue";
import i18n from "@/locales";

const mountWith = (offSet: string) =>
  mount(CompareWithPast, {
    global: { plugins: [i18n] },
    props: { multiTimeRange: [{ offSet, uuid: "u1" }], selectedTab: "sql" },
  });

// The backend splits the last char as the unit (h, d, w, M; anything else = minutes)
// and parses the rest as a number, defaulting to 1.
const cases: [string, number, string][] = [
  ["30s", 30, "m"],
  ["15m", 15, "m"],
  ["2h", 2, "h"],
  ["1d", 1, "d"],
  ["7d", 7, "d"],
  ["1w", 1, "w"],
  ["1M", 1, "M"],
  ["90x", 90, "m"],
  ["1.5h", 1, "h"],
  ["abc", 1, "m"],
];

describe("CompareWithPast offset compatibility", () => {
  it.each(cases)("%s is shown as the backend reads it", (code, amount, unit) => {
    const vm = mountWith(code).vm as any;
    expect(vm.parseOffset(code)).toEqual({ amount, unit });
  });

  it.each(cases)("%s is not rewritten unless edited", (code) => {
    const w = mountWith(code);
    expect(w.emitted("update:multiTimeRange")).toBeUndefined();
  });

  it("writes the edited amount and unit", () => {
    const w = mountWith("30s");
    const vm = w.vm as any;
    vm.setOffset(0, 45, "m");
    vm.setOffset(0, 2, "h");
    const emits = w.emitted("update:multiTimeRange") as any[][];
    expect(emits[0][0][0].offSet).toBe("45m");
    expect(emits[1][0][0].offSet).toBe("2h");
  });
});
