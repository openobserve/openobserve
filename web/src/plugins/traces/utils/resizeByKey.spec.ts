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
import { ref } from "vue";
import { resizeByKey } from "./resizeByKey";

const OPTIONS = {
  min: 20,
  max: 80,
  step: 5,
  keys: ["ArrowLeft", "ArrowRight"] as [string, string],
};

const press = (key: string, start: number) => {
  const event = new KeyboardEvent("keydown", { key, cancelable: true });
  const stop = vi.spyOn(event, "stopPropagation");
  const size = ref(start);
  resizeByKey(event, size, OPTIONS);
  return { size: size.value, handled: event.defaultPrevented, stopped: stop.mock.calls.length > 0 };
};

describe("resizeByKey", () => {
  it.each([
    ["ArrowLeft", 50, 45],
    ["ArrowRight", 50, 55],
    ["ArrowLeft", 22, 20],
    ["ArrowRight", 78, 80],
    ["Home", 50, 20],
    ["End", 50, 80],
  ])("%s takes %i to %i and keeps the key from the page shortcuts", (key, start, size) => {
    expect(press(key, start)).toEqual({ size, handled: true, stopped: true });
  });

  it.each(["ArrowUp", "j", "Tab"])("leaves %s alone", (key) => {
    expect(press(key, 50)).toEqual({ size: 50, handled: false, stopped: false });
  });
});
