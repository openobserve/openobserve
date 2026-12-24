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

import { computed, ref, type ComputedRef } from "vue";

const MAIN_SELECTOR = "main[data-test='main-content']";

const MAIN_RETRY_FRAMES = 10;

const mainWidth = /* @__PURE__ */ ref(0);

let mainObserver: ResizeObserver | null = null;

let observed: Element | null = null;

/** The page column's live width in px; 0 until `<main>` is measured. */
export function useMainWidth(): ComputedRef<number> {
  observeMain();
  return computed(() => mainWidth.value);
}

/** Lets a spec start without the page's observer; never called by app code. */
export function resetMainWidthForTests(): void {
  mainObserver?.disconnect();
  mainObserver = null;
  observed = null;
  mainWidth.value = 0;
}

// `<main>` mounts with the layout; a reader set up before it retries for a few frames, and the next reader tries again.
function observeMain(retries = MAIN_RETRY_FRAMES): void {
  if (typeof window === "undefined" || typeof ResizeObserver === "undefined") return;
  const main = document.querySelector(MAIN_SELECTOR);
  if (!main) {
    if (retries > 0)
      requestAnimationFrame(() => {
        if (!observed) observeMain(retries - 1);
      });
    return;
  }
  if (main === observed) return;
  mainObserver ??= new ResizeObserver((entries) => {
    const entry = entries[entries.length - 1];
    if (entry) mainWidth.value = Math.round(entry.contentRect.width);
  });
  if (observed) mainObserver.unobserve(observed);
  observed = main;
  mainObserver.observe(main);
  mainWidth.value = Math.round(main.getBoundingClientRect().width);
}
