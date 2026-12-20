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

import type { PageArea, WindowRect } from "@/composables/assistant";

/** Cascade step and the gap a window keeps from what it steps around, in rem. */
const STEP_REM = 2;
const GAP_REM = 0.5;
const CASCADE_STEPS = 6;

function overlap(a: WindowRect, b: WindowRect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function within(rect: WindowRect, area: PageArea): WindowRect {
  const x = Math.min(Math.max(rect.x, area.start), Math.max(area.end - rect.w, area.start));
  const y = Math.min(Math.max(rect.y, area.top), Math.max(area.bottom - rect.h, area.top));
  return { ...rect, x, y };
}

function candidates(start: WindowRect, obstacles: WindowRect[], area: PageArea): WindowRect[] {
  const { w, h } = start;
  const out: WindowRect[] = [start];
  for (let k = 1; k <= CASCADE_STEPS; k++) {
    out.push({ ...start, x: start.x - k * STEP_REM, y: start.y - k * STEP_REM });
    out.push({ ...start, x: start.x + k * STEP_REM, y: start.y + k * STEP_REM });
  }
  const left = area.start;
  const right = area.end - w;
  const top = area.top;
  const low = area.bottom - h;
  out.push(
    { ...start, x: right, y: low },
    { ...start, x: left, y: low },
    { ...start, x: right, y: top },
    { ...start, x: left, y: top },
    { ...start, x: (left + right) / 2, y: low },
    { ...start, x: (left + right) / 2, y: top },
  );
  // Beside each obstacle: before and after it on both axes.
  for (const o of obstacles) {
    out.push(
      { ...start, x: o.x - w - GAP_REM, y: o.y },
      { ...start, x: o.x + o.w + GAP_REM, y: o.y },
      { ...start, x: o.x, y: o.y - h - GAP_REM },
      { ...start, x: o.x, y: o.y + o.h + GAP_REM },
    );
  }
  return out.map((rect) => within(rect, area));
}

/** The remembered spot when it is clear, else the first clear candidate, else the one that covers least. */
export function freeSpot(start: WindowRect, obstacles: WindowRect[], area: PageArea): WindowRect {
  let best = within(start, area);
  let bestScore = Number.POSITIVE_INFINITY;
  for (const rect of candidates(start, obstacles, area)) {
    const score = obstacles.reduce((sum, o) => sum + overlap(rect, o), 0);
    if (score === 0) return rect;
    if (score < bestScore) {
      best = rect;
      bestScore = score;
    }
  }
  return best;
}

/** A client rect in the windows' rem frame, measured from the inline start. */
export function remRect(rect: DOMRect, rtl: boolean): WindowRect {
  const x = rtl ? window.innerWidth - rect.right : rect.left;
  return { x: x / 16, y: rect.top / 16, w: rect.width / 16, h: rect.height / 16 };
}
