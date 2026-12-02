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

/** The minimised chats' tab, the target a minimise flies into and a restore grows out of. */
export const MINIMISED_TAB_SELECTOR = "[data-test='assistant-minimised-focus']";

const MINIMISE_MS = 280;
const RESTORE_MS = 200;
const FADE_MS = 120;
const PULSE_MS = 600;
const PULSE_REDUCED_MS = 300;
const LANDING_TTL_MS = 1000;
const EASE_IN = "cubic-bezier(0.55, 0, 1, 0.45)";
const EASE_OUT = "cubic-bezier(0.22, 1, 0.36, 1)";

/** The tab's resting box in rem, used before the tab exists (the first minimise). */
const TAB_REST_REM = { long: 3.5, short: 1.5, bottomInset: 6, lift: 0.5 };

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

// A restore records where its chat was picked from, so the window grows out of that spot.
const restoreOrigins = new Map<string, Box>();

// One flight per element: a new one finishes the old instead of stacking on it.
const flights = new WeakMap<Element, Animation>();

// Set when a flight lands, so only a chat that just flew in pulses the tab, never one loaded in.
let landedAt = 0;

export function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function boxOf(rect: DOMRect | Box): Box {
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

/** The tab's box on screen, or where it will appear when no chat is minimised yet. */
export function tabBox(): Box {
  const tab = document.querySelector(MINIMISED_TAB_SELECTOR);
  if (tab) return boxOf(tab.getBoundingClientRect());
  const rem = 16;
  const { long, short, bottomInset, lift } = TAB_REST_REM;
  const rtl = getComputedStyle(document.documentElement).direction === "rtl";
  const width = long * rem;
  const end = bottomInset * rem;
  const left = rtl ? end : window.innerWidth - end - width;
  return { left, top: window.innerHeight - (short + lift) * rem, width, height: short * rem };
}

function onScreen(box: Box): boolean {
  const right = box.left + box.width;
  const bottom = box.top + box.height;
  return box.width > 0 && box.height > 0 && right > 0 && bottom > 0 && box.left < window.innerWidth;
}

// Moves and scales the element's own box onto the target's, from its centre.
function towards(from: Box, to: Box): string {
  const dx = to.left + to.width / 2 - (from.left + from.width / 2);
  const dy = to.top + to.height / 2 - (from.top + from.height / 2);
  const sx = Math.max(to.width / Math.max(from.width, 1), 0.01);
  const sy = Math.max(to.height / Math.max(from.height, 1), 0.01);
  // eslint-disable-next-line local/no-hardcoded-px -- unit for measured client-pixel deltas
  return `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
}

function fly(
  el: HTMLElement,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
): Animation | null {
  if (typeof el.animate !== "function") return null;
  flights.get(el)?.finish();
  const animation = el.animate(keyframes, options);
  flights.set(el, animation);
  return animation;
}

async function settle(animation: Animation | null): Promise<void> {
  if (!animation) return;
  try {
    await animation.finished;
  } catch {
    // A cancelled flight settles too, so the state change it gates still happens.
  }
}

/** Shrinks the element into the tab; it holds the end frame until `release` is called. */
export async function flyIntoTab(el: HTMLElement): Promise<{ release: () => void }> {
  const from = boxOf(el.getBoundingClientRect());
  const reduced = prefersReducedMotion();
  const target = tabBox();
  // No tab on screen (nav hidden, narrow screen): shrink and fade where it stands.
  const inPlace = !onScreen(target);
  const animation = fly(
    el,
    reduced
      ? [{ opacity: 1 }, { opacity: 0 }]
      : [
          { transform: "none", opacity: 1, borderRadius: "0.75rem" },
          { opacity: 0.9, offset: 0.6 },
          {
            transform: inPlace ? "scale(0.9)" : towards(from, target),
            opacity: 0,
            borderRadius: "2rem",
          },
        ],
    { duration: reduced ? FADE_MS : MINIMISE_MS, easing: EASE_IN, fill: "forwards" },
  );
  el.inert = true;
  await settle(animation);
  landedAt = Date.now();
  return {
    release: () => {
      animation?.cancel();
      el.inert = false;
    },
  };
}

/** Remembers where a chat is being restored from, for the window that mounts next. */
export function noteRestoreOrigin(
  sid: string,
  from: DOMRect | Box,
  opts: { keep?: boolean } = {},
): void {
  if (opts.keep && restoreOrigins.has(sid)) return;
  restoreOrigins.set(sid, boxOf(from));
}

/** Grows a freshly shown window out of where its chat was restored from. */
export function growFromOrigin(sid: string, el: HTMLElement): void {
  const origin = restoreOrigins.get(sid);
  restoreOrigins.delete(sid);
  if (!origin) return;
  const to = boxOf(el.getBoundingClientRect());
  const reduced = prefersReducedMotion();
  const from = onScreen(origin) ? towards(to, origin) : "scale(0.9)";
  fly(
    el,
    reduced
      ? [{ opacity: 0 }, { opacity: 1 }]
      : [
          { transform: from, opacity: 0, borderRadius: "2rem" },
          { transform: "none", opacity: 1, borderRadius: "0.75rem" },
        ],
    { duration: reduced ? FADE_MS : RESTORE_MS, easing: EASE_OUT },
  );
}

/** The tab rings once when a chat just flew into it, and says so; one already minimised on load does not. */
export function pulseTab(el: Element | null): boolean {
  const landed = Date.now() - landedAt < LANDING_TTL_MS;
  landedAt = 0;
  if (!landed || !(el instanceof HTMLElement)) return false;
  const reduced = prefersReducedMotion();
  const ring = (share: number) =>
    `color-mix(in srgb, var(--color-assistant-primary) ${share}%, transparent)`;
  fly(
    el,
    reduced
      ? [{ boxShadow: `0 0 0 0.25rem ${ring(70)}` }, { boxShadow: `0 0 0 0.25rem ${ring(0)}` }]
      : [
          { boxShadow: `0 0 0 0 ${ring(70)}`, transform: "scale(1)" },
          { transform: "scale(1.08)", offset: 0.3 },
          { boxShadow: `0 0 0 0.5rem ${ring(0)}`, transform: "scale(1)" },
        ],
    { duration: reduced ? PULSE_REDUCED_MS : PULSE_MS, easing: "ease-out" },
  );
  return true;
}

/** The count rolls in from the direction it moved. */
export function tickCount(el: Element | null, up: boolean): void {
  if (!(el instanceof HTMLElement)) return;
  const reduced = prefersReducedMotion();
  fly(
    el,
    reduced
      ? [{ opacity: 0 }, { opacity: 1 }]
      : [
          { transform: `translateY(${up ? 0.5 : -0.5}rem)`, opacity: 0 },
          { transform: "none", opacity: 1 },
        ],
    { duration: reduced ? FADE_MS : 200, easing: EASE_OUT },
  );
}

/** A panel row folds away: height and opacity, then `done`. */
export function collapseRow(el: Element, done: () => void): void {
  if (!(el instanceof HTMLElement) || typeof el.animate !== "function") return done();
  const reduced = prefersReducedMotion();
  const animation = el.animate(
    reduced
      ? [{ opacity: 1 }, { opacity: 0 }]
      : [
          // eslint-disable-next-line local/no-hardcoded-px -- unit for the row's measured pixel height
          { height: `${el.offsetHeight}px`, opacity: 1 },
          { height: "0", opacity: 0, paddingTop: "0", paddingBottom: "0" },
        ],
    { duration: reduced ? FADE_MS : 200, easing: EASE_IN },
  );
  void settle(animation).then(done);
}
