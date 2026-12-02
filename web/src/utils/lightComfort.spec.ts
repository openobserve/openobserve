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

import { beforeEach, describe, expect, it } from "vitest";
import {
  applyLightComfort,
  comfortActive,
  getComfortMode,
  isNightHour,
  setComfortMode,
} from "./lightComfort";

const at = (hour: number) => new Date(2026, 11, 1, hour, 0, 0);

describe("lightComfort", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove("comfort");
  });

  it("treats 19:00 to 06:59 as night", () => {
    expect([6, 7, 18, 19, 23, 0].map((h) => isNightHour(at(h)))).toEqual([
      true,
      false,
      false,
      true,
      true,
      true,
    ]);
  });

  it("is on only for 'on', or for 'auto' at night", () => {
    expect(comfortActive("off", at(22))).toBe(false);
    expect(comfortActive("on", at(12))).toBe(true);
    expect(comfortActive("auto", at(12))).toBe(false);
    expect(comfortActive("auto", at(22))).toBe(true);
  });

  it("defaults to off and ignores junk in storage", () => {
    expect(getComfortMode()).toBe("off");
    localStorage.setItem("lightComfort", "bogus");
    expect(getComfortMode()).toBe("off");
  });

  it("toggles the root class from the stored mode", () => {
    setComfortMode("on");
    applyLightComfort();
    expect(document.documentElement.classList.contains("comfort")).toBe(true);
    setComfortMode("off");
    applyLightComfort();
    expect(document.documentElement.classList.contains("comfort")).toBe(false);
  });
});
