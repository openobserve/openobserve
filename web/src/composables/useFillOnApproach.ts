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

import { onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";

export interface ApproachingRows {
  /** `fill` renders the row before it returns when `now` is set. */
  observe(row: Element, fill: (now?: boolean) => void): void;
  unobserve(row: Element): void;
}

/**
 * Fills each row of a long list once, shortly before anything needs it: scrolling, Tab, copy, find, print.
 * `scroller` scrolls the rows and `list` holds them. `findOpened` can outlive the list.
 */
export function useFillOnApproach(
  scroller: Ref<HTMLElement | null>,
  list: Ref<HTMLElement | null>,
  findOpened: Ref<boolean> = ref(false),
) {
  const waiting = new Map<Element, (now?: boolean) => void>();
  let observer: IntersectionObserver | undefined;

  // The scroller has to be the root: a clipping box outside it would cut the margin off.
  watch(
    scroller,
    (root) => {
      observer?.disconnect();
      observer = undefined;
      if (!root) return;
      // eslint-disable-next-line local/no-hardcoded-px -- IntersectionObserver margins take px only
      observer = new IntersectionObserver(onIntersect, { root, rootMargin: "1000px 0px" });
      for (const row of waiting.keys()) observer.observe(row);
    },
    { immediate: true, flush: "post" },
  );
  watch(
    list,
    (element, previous) => {
      previous?.removeEventListener("focusin", onFocusin);
      element?.addEventListener("focusin", onFocusin);
    },
    { immediate: true, flush: "post" },
  );

  function onIntersect(entries: IntersectionObserverEntry[]) {
    for (const entry of entries) if (entry.isIntersecting) fill(entry.target);
  }

  function unobserve(row: Element) {
    waiting.delete(row);
    observer?.unobserve(row);
  }

  function fill(row: Element, now = false) {
    const run = waiting.get(row);
    unobserve(row);
    run?.(now);
  }

  function fillAll() {
    for (const row of [...waiting.keys()]) fill(row);
  }

  // A waiting row holds nothing to focus, so Tab would jump over it.
  function fillAround(focused: Node) {
    const isAfter = (from: Node, row: Node) =>
      !!(from.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING);
    let previous: Element | undefined;
    let next: Element | undefined;
    for (const row of waiting.keys()) {
      if (isAfter(focused, row)) {
        if (!next || isAfter(row, next)) next = row;
      } else if (!previous || isAfter(previous, row)) previous = row;
    }
    if (previous) fill(previous);
    if (next) fill(next);
  }

  function onFocusin({ target }: FocusEvent) {
    fillAround(target as Node);
  }

  function onScreen(): boolean {
    const box = scroller.value?.getBoundingClientRect();
    return !!box && box.height > 0 && box.bottom > 0 && box.top < window.innerHeight;
  }

  function onKeydown(event: KeyboardEvent) {
    // The list can have changed since the focus came. This is done before the browser moves it.
    const focused = document.activeElement;
    if (event.key === "Tab" && focused && list.value?.contains(focused)) fillAround(focused);
    const find =
      (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f";
    // An editor that opens its own find has already prevented the browser's.
    if (find && !event.defaultPrevented && onScreen()) {
      findOpened.value = true;
      fillAll();
    }
  }

  // The browser reads the selection right after this, in Firefox even before a microtask runs.
  function onCopy(event: ClipboardEvent) {
    const selection = document.getSelection();
    if (event.defaultPrevented || !selection) return;
    for (let i = 0; i < selection.rangeCount; i++) {
      const range = selection.getRangeAt(i);
      for (const row of [...waiting.keys()]) {
        // New content would push the edge of the selection out of a row that holds it.
        const holdsEdge = row.contains(range.startContainer) || row.contains(range.endContainer);
        if (!holdsEdge && range.intersectsNode(row)) fill(row, true);
      }
    }
  }

  onMounted(() => {
    window.addEventListener("beforeprint", fillAll);
    window.addEventListener("copy", onCopy);
    window.addEventListener("keydown", onKeydown);
  });
  onBeforeUnmount(() => {
    window.removeEventListener("beforeprint", fillAll);
    window.removeEventListener("copy", onCopy);
    window.removeEventListener("keydown", onKeydown);
    list.value?.removeEventListener("focusin", onFocusin);
    observer?.disconnect();
  });

  const rows: ApproachingRows = {
    observe(row, run) {
      // Nothing tells when the find bar closes, so rows that come later are filled too.
      if (findOpened.value) return run();
      waiting.set(row, run);
      observer?.observe(row);
    },
    unobserve,
  };
  return { rows, fillAll };
}
