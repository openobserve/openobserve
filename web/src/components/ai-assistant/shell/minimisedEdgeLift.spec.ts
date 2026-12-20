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

import { afterEach, describe, expect, it } from "vitest";

import { liftOverBottomBar, placeTab, type WindowSpan } from "./minimisedEdgeLift";

const VIEWPORT = 800;

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  box: DOMRect,
  parent: Element = document.body,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.getBoundingClientRect = () => box;
  parent.append(el);
  return el;
}

// Hit-tests the given elements by their boxes, topmost (last added) first.
const hitTest =
  (elements: Element[]) =>
  (x: number, y: number): Element[] =>
    elements
      .filter((el) => {
        const box = el.getBoundingClientRect();
        return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
      })
      .reverse();

const FOOTPRINT = { left: 980, right: 1184 };

afterEach(() => {
  document.body.innerHTML = "";
});

describe("liftOverBottomBar", () => {
  it("rises above a page footer whose action sits under the tab", () => {
    const footer = node("div", rect(0, 750, 1280, 50));
    const cancel = node("button", rect(1040, 759, 78, 32), footer);
    const self = node("nav", rect(1100, 768, 84, 24));
    expect(liftOverBottomBar(FOOTPRINT, VIEWPORT, hitTest([footer, cancel, self]), self)).toBe(50);
  });

  it("stays at rest when nothing actionable is under the tab", () => {
    const footer = node("div", rect(0, 750, 1280, 50));
    node("button", rect(1200, 759, 60, 32), footer);
    expect(liftOverBottomBar(FOOTPRINT, VIEWPORT, hitTest([footer]), null)).toBe(0);
  });

  it("ignores its own tab and panel", () => {
    const self = node("nav", rect(1100, 768, 84, 24));
    const own = node("button", rect(1100, 768, 84, 24), self);
    expect(liftOverBottomBar(FOOTPRINT, VIEWPORT, hitTest([self, own]), self)).toBe(0);
  });

  it("clears only the control when it does not sit in a bar along the bottom edge", () => {
    const content = node("div", rect(0, 0, 1280, VIEWPORT));
    const pager = node("button", rect(1100, 770, 32, 24), content);
    expect(liftOverBottomBar(FOOTPRINT, VIEWPORT, hitTest([content, pager]), null)).toBe(30);
  });

  it("rises above a table footer that ends in the page card's gutter, not just its pager button", () => {
    const table = node("div", rect(0, 300, 1280, 492));
    const footer = node("div", rect(0, 750, 1280, 42), table);
    const next = node("button", rect(1100, 758, 28, 28), footer);
    expect(liftOverBottomBar(FOOTPRINT, VIEWPORT, hitTest([table, footer, next]), null)).toBe(50);
  });

  it("clears only the control when its card ends above the page card's gutter", () => {
    const card = node("div", rect(900, 560, 380, 222));
    const action = node("button", rect(1100, 748, 28, 28), card);
    expect(liftOverBottomBar(FOOTPRINT, VIEWPORT, hitTest([card, action]), null)).toBe(52);
  });
});

describe("placeTab", () => {
  const TAB = { end: 96, width: 56, height: 24, inset: 8 };
  const SCREEN = { width: 1280, height: 800 };
  // A window in the bottom-end corner, 28 rem wide and inset 0.5 rem.
  const CORNER: WindowSpan = { near: 8, far: 456, top: 216, bottom: 792 };

  it("rests where it is when no window covers its spot", () => {
    const placed = placeTab(TAB, SCREEN, [{ ...CORNER, bottom: 400 }], () => 0);
    expect(placed).toEqual({ shift: 0, lift: 0 });
  });

  it("steps toward the start past a window over its spot, lifting over the bar there", () => {
    const liftAt = (end: number) => (end === 96 ? 0 : 12);
    expect(placeTab(TAB, SCREEN, [CORNER], liftAt)).toEqual({ shift: 368, lift: 12 });
  });

  it("steps past a second window that sits beside the first", () => {
    const beside: WindowSpan = { near: 470, far: 900, top: 400, bottom: 792 };
    expect(placeTab(TAB, SCREEN, [beside, CORNER], () => 0)).toEqual({ shift: 812, lift: 0 });
  });

  it("stays put when no spot on screen is clear", () => {
    const wide: WindowSpan = { near: 8, far: 1240, top: 216, bottom: 792 };
    expect(placeTab(TAB, SCREEN, [wide], () => 4)).toEqual({ shift: 0, lift: 4 });
  });
});
