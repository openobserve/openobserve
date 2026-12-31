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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computed, ref } from "vue";

import { resetMainWidthForTests } from "@/composables/useMainWidth";
import useNarrowPage from "@/composables/useNarrowPage";

const lgUp = ref(true);
vi.mock("@/composables/useBreakpoint", () => ({
  default: () => ({ lgUp: computed(() => lgUp.value) }),
}));

let measured: ResizeObserverCallback = () => {};
class MockResizeObserver {
  constructor(cb: ResizeObserverCallback) {
    measured = cb;
  }
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}

function addMain(width: number): void {
  const main = document.createElement("main");
  main.setAttribute("data-test", "main-content");
  main.getBoundingClientRect = () => ({ width }) as DOMRect;
  document.body.append(main);
}

describe("useNarrowPage", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    resetMainWidthForTests();
    lgUp.value = true;
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("is false on a laptop whose page column is wide", () => {
    addMain(1200);
    expect(useNarrowPage().value).toBe(false);
  });

  it("follows the page column as the assistant opens and closes beside it", () => {
    addMain(1200);
    const narrow = useNarrowPage();
    const resize = (width: number) =>
      measured([{ contentRect: { width } } as ResizeObserverEntry], {} as ResizeObserver);
    resize(700);
    expect(narrow.value).toBe(true);
    resize(1200);
    expect(narrow.value).toBe(false);
  });

  it("is true below lg whatever the column measures", () => {
    addMain(1000);
    lgUp.value = false;
    expect(useNarrowPage().value).toBe(true);
  });

  it("stays wide until the column has been measured", () => {
    expect(useNarrowPage().value).toBe(false);
  });
});
