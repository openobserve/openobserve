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

import { describe, expect, it, beforeEach, vi } from "vitest";

// The composable memoises its matchMedia listeners at module scope, so each
// case re-imports it fresh (resetModules) with matchMedia stubbed to a chosen
// width. The stub reads the min-width from the query and compares to `width`.
const mockMatchMedia = (width: number) => {
  vi.stubGlobal("matchMedia", (query: string) => {
    const m = query.match(/min-width:\s*([\d.]+)rem/);
    const minPx = m ? parseFloat(m[1]) * 16 : 0;
    return {
      matches: width >= minPx,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
  });
};

const load = async () => (await import("./useBreakpoint")).default;

describe("useBreakpoint", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  it("should report mobile below the md breakpoint (< 768px)", async () => {
    mockMatchMedia(375);
    const bp = (await load())();
    expect(bp.isMobile.value).toBe(true);
    expect(bp.isTablet.value).toBe(false);
    expect(bp.isDesktop.value).toBe(false);
  });

  it("should report tablet between md and lg (768–1023px)", async () => {
    mockMatchMedia(768);
    const bp = (await load())();
    expect(bp.isMobile.value).toBe(false);
    expect(bp.isTablet.value).toBe(true);
    expect(bp.isDesktop.value).toBe(false);
  });

  it("should report desktop at or above the lg breakpoint (>= 1024px)", async () => {
    mockMatchMedia(1280);
    const bp = (await load())();
    expect(bp.isMobile.value).toBe(false);
    expect(bp.isTablet.value).toBe(false);
    expect(bp.isDesktop.value).toBe(true);
  });

  it.each([
    [768, true, false, false],
    [1100, true, true, false],
    [1280, true, true, true],
  ])("should expose mdUp, lgUp and xlUp matching the tier at %ipx", async (w, md, lg, xl) => {
    mockMatchMedia(w);
    const bp = (await load())();
    expect([bp.mdUp.value, bp.lgUp.value, bp.xlUp.value]).toEqual([md, lg, xl]);
  });

  it("should report xl2Up from the 2xl breakpoint (>= 1536px)", async () => {
    mockMatchMedia(1535);
    expect((await load())().xl2Up.value).toBe(false);
    vi.resetModules();
    mockMatchMedia(1536);
    expect((await load())().xl2Up.value).toBe(true);
  });

  it("should not throw when matchMedia() returns a falsy value", async () => {
    // Reproduces vi.resetAllMocks() in a consuming spec's beforeEach: it strips
    // the global matchMedia stub's implementation, so calling it returns
    // undefined instead of a MediaQueryList (DomainManagement.spec.ts hit this
    // via ODrawer calling useBreakpoint() during setup).
    vi.stubGlobal("matchMedia", () => undefined);
    const bp = (await load())();
    expect(() => bp.isMobile.value).not.toThrow();
    // Falls back to the desktop-like default rather than crashing.
    expect(bp.isDesktop.value).toBe(true);
  });
});
