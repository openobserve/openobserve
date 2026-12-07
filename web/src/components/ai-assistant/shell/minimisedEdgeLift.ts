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

// A bottom-anchored ancestor taller than this is the page, not an action bar.
const MAX_BAR_SHARE = 1 / 3;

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

// The whole bar the control sits in, so the tab clears its border rather than landing on it.
function barOf(control: Element, viewportHeight: number): DOMRect {
  let bar = control.getBoundingClientRect();
  for (let el = control.parentElement; el && el !== document.body; el = el.parentElement) {
    const box = el.getBoundingClientRect();
    if (box.bottom < viewportHeight - 1 || box.height > viewportHeight * MAX_BAR_SHARE) break;
    bar = box;
  }
  return bar;
}
