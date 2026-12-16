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

const ACTIONABLE = "button, a[href], input, select, textarea, [role='button']";

// Hit-test rows above the bottom edge, in CSS pixels: they span the resting tab.
const SAMPLE_ROWS = [4, 16, 28];

const SAMPLE_STEP = 24;

// A bar may end this far above the viewport's bottom, in CSS pixels: the page card's gutter and borders.
const BAR_GUTTER = 16;

// A bottom-anchored ancestor taller than this is the page, not an action bar.
const MAX_BAR_SHARE = 1 / 3;

// The room the tab keeps from a floating window's edge, in CSS pixels.
const WINDOW_GAP = 8;

/** A floating window's drawn box: its inline span as distances from the viewport's end edge, and its top and bottom, in CSS pixels. */
export interface WindowSpan {
  near: number;
  far: number;
  top: number;
  bottom: number;
}

/** Where the tab sits: `shift` toward the start from its resting end offset, `lift` above its resting bottom, in CSS pixels. */
export interface TabPlacement {
  shift: number;
  lift: number;
}

/** How far, in CSS pixels, the tab must rise to clear the actions under it at the viewport's bottom; 0 when none are. */
export function liftOverBottomBar(
  footprint: { left: number; right: number },
  viewportHeight: number,
  elementsAt: (x: number, y: number) => Element[],
  self: Element | null,
): number {
  let top = viewportHeight;
  for (let x = footprint.left; x <= footprint.right; x += SAMPLE_STEP)
    for (const row of SAMPLE_ROWS)
      for (const hit of elementsAt(x, viewportHeight - row)) {
        const control = hit.closest(ACTIONABLE);
        if (!control || self?.contains(control)) continue;
        top = Math.min(top, barOf(control, viewportHeight).top);
      }
  return Math.max(0, viewportHeight - top);
}

/** Slides the tab toward the start past any window that would cover it, lifting it over the bar at each spot; stays put when no spot on screen is clear. */
export function placeTab(
  tab: { end: number; width: number; height: number; inset: number },
  viewport: { width: number; height: number },
  windows: readonly WindowSpan[],
  liftAt: (end: number) => number,
): TabPlacement {
  let end = tab.end;
  let lift = liftAt(end);
  for (let round = 0; round <= windows.length; round += 1) {
    const bottom = viewport.height - tab.inset - lift;
    const box = { near: end, far: end + tab.width, top: bottom - tab.height, bottom };
    const blocking = windows.find((win) => overlaps(win, box));
    if (!blocking) return { shift: end - tab.end, lift };
    end = blocking.far + WINDOW_GAP;
    if (end + tab.width > viewport.width - WINDOW_GAP) break;
    lift = liftAt(end);
  }
  return { shift: 0, lift: liftAt(tab.end) };
}

// The whole bar the control sits in, so the tab clears its border rather than landing on it.
function barOf(control: Element, viewportHeight: number): DOMRect {
  let bar = control.getBoundingClientRect();
  for (let el = control.parentElement; el && el !== document.body; el = el.parentElement) {
    const box = el.getBoundingClientRect();
    if (box.bottom < viewportHeight - BAR_GUTTER || box.height > viewportHeight * MAX_BAR_SHARE)
      break;
    bar = box;
  }
  return bar;
}

function overlaps(win: WindowSpan, box: WindowSpan): boolean {
  return (
    win.near < box.far + WINDOW_GAP &&
    win.far > box.near - WINDOW_GAP &&
    win.top < box.bottom + WINDOW_GAP &&
    win.bottom > box.top - WINDOW_GAP
  );
}
