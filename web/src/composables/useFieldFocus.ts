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

import { onScopeDispose } from "vue";
import { useRoute, useRouter } from "vue-router";
import { watchPaletteOption } from "@/utils/paletteIntent";

/** How long a section gets to render the field a Command K pick names. */
export const FIELD_WAIT_MS = 3000;
export const FIELD_HIGHLIGHT_MS = 2000;

const HIGHLIGHT = "ring-2 ring-inset ring-focus-ring-accent".split(" ");
const FOCUSED_ATTR = "data-field-focused";

const reducedMotion = () => !!window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
const find = (slug: string) =>
  [...document.querySelectorAll<HTMLElement>("[data-field]")].find(
    (el) => el.dataset.field === slug,
  ) ?? null;

/**
 * Scrolls to and highlights the `[data-field]` element named by `?field=` once the section
 * has rendered it, then drops `field` and the pick's nonce from the URL.
 */
export function useFieldFocus(shell: string) {
  const route = useRoute();
  const router = useRouter();
  let cancelWait: (() => void) | undefined;
  let release: (() => void) | undefined;

  const unhighlight = () => {
    release?.();
    release = undefined;
  };

  const highlight = (el: HTMLElement) => {
    el.scrollIntoView?.({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
    el.classList.add(...HIGHLIGHT);
    el.setAttribute(FOCUSED_ATTR, "");
    const timer = setTimeout(unhighlight, FIELD_HIGHLIGHT_MS);
    release = () => {
      clearTimeout(timer);
      el.classList.remove(...HIGHLIGHT);
      el.removeAttribute(FOCUSED_ATTR);
    };
  };

  // Only the pick that still owns the URL may clear it; a later pick has replaced it.
  const clearQuery = (slug: string) => {
    const { field, palette_intent: _intent, ...rest } = route.query ?? {};
    if (field !== slug) return;
    void router.replace({ query: rest });
  };

  const whenRendered = (slug: string, found: (_el: HTMLElement) => void) => {
    const existing = find(slug);
    if (existing) {
      found(existing);
      return undefined;
    }
    const observer = new MutationObserver(() => {
      const el = find(slug);
      if (el) finish(el);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-field"],
    });
    const timer = setTimeout(() => finish(null), FIELD_WAIT_MS);
    const cancel = () => {
      observer.disconnect();
      clearTimeout(timer);
    };
    const finish = (el: HTMLElement | null) => {
      cancel();
      if (el) found(el);
      else clearQuery(slug);
    };
    return cancel;
  };

  const apply = (value: unknown) => {
    if (typeof value !== "string" || !value) return;
    cancelWait?.();
    unhighlight();
    cancelWait = whenRendered(value, (el) => {
      cancelWait = undefined;
      highlight(el);
      clearQuery(value);
    });
  };

  // `field` and the nonce are cleared together below, so the watcher gets no router to clear the nonce itself.
  watchPaletteOption(undefined, () => route.query ?? {}, "field", apply, {
    immediate: true,
    routeName: () => (route.matched?.some((record) => record.name === shell) ? shell : route.name),
  });

  onScopeDispose(() => {
    cancelWait?.();
    unhighlight();
  });
}
