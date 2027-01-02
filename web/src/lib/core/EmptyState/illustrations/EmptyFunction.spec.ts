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
import i18n from "@/locales";
import EmptyFunction from "./EmptyFunction.vue";

describe("EmptyFunction", () => {
  // It also fronts the empty variables and prompts lists.
  it("has a label that does not name functions", () => {
    const label = mount(EmptyFunction, { global: { plugins: [i18n] } }).attributes("aria-label");
    expect(label).toBe("Nothing created yet");
  });
});
