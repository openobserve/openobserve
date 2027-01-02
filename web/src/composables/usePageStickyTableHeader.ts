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

import { computed, nextTick, ref, type ComponentPublicInstance, type Ref } from "vue";
import { unrefElement, useEventListener, useResizeObserver } from "@vueuse/core";

const SCROLL_BOX = "[data-test=o2-table-scroll-container]";

// Tailwind needs these spelled out.
const STICKY_HEADER =
  "[&_[data-test=o2-table-scroll-container]]:overflow-visible! [&_[data-test=o2-table-scroll-container]>.sticky]:top-[var(--page-sticky-top,0rem)] [&_thead]:top-[var(--page-sticky-top,0rem)]";

/**
 * Keeps an OTable's column names in view while the page scrolls. The page marks its scroller with
 * `data-page-scroller`, sets `--page-sticky-top` on it, and clips (not hides) every box in between.
 */
export default function usePageStickyTableHeader(tableRef: Ref<unknown>) {
  const fits = ref(false);
  const box = computed(
    () =>
      unrefElement(tableRef as Ref<ComponentPublicInstance | null>)?.querySelector?.<HTMLElement>(
        SCROLL_BOX,
      ) ?? null,
  );
  const table = computed(() => box.value?.querySelector<HTMLElement>("table") ?? null);

  // A table wider than the page needs its own sideways scroller, and CSS cannot stick a header
  // past that box, so its header is moved by hand.
  const placeHeader = () => {
    const head = table.value?.querySelector("thead");
    const scroller = box.value?.closest<HTMLElement>("[data-page-scroller]");
    if (!box.value || !head || !scroller) return;
    const boxRect = box.value.getBoundingClientRect();
    const barHeight = parseFloat(
      getComputedStyle(scroller).getPropertyValue("--page-sticky-top") || "0",
    );
    const hidden = scroller.getBoundingClientRect().top + barHeight - boxRect.top;
    const offset = Math.min(hidden, boxRect.height - head.offsetHeight);
    head.style.transform = !fits.value && offset > 0 ? `translateY(${offset}px)` : "";
  };

  useResizeObserver([box, table], () => {
    if (!box.value) return;
    // One unit of slack absorbs sub-pixel rounding of the two widths.
    fits.value = box.value.scrollWidth <= box.value.clientWidth + 1;
    void nextTick(placeHeader);
  });
  useEventListener(
    document,
    "scroll",
    () => {
      if (!fits.value) placeHeader();
    },
    { capture: true, passive: true },
  );

  return computed(() => (fits.value ? STICKY_HEADER : ""));
}
