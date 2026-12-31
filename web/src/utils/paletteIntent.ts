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

import { watch } from "vue";
import type { LocationQuery, LocationQueryValue, Router } from "vue-router";

let intentSerial = 0;
/** A fresh nonce per pick, so a repeat pick of the same destination still changes the URL. */
export const newPaletteIntent = () => `${Date.now().toString(36)}-${++intentSerial}`;

type Replacer = Pick<Router, "replace"> | undefined;

/** Drops the nonce a Command K option pick carries, once the page has read it. */
export function clearPaletteIntent(router: Replacer, query: () => LocationQuery) {
  if (typeof query().palette_intent !== "string") return;
  const rest = { ...query() };
  delete rest.palette_intent;
  void router?.replace({ query: rest });
}

/** Re-runs on a repeat pick that only changes the nonce; `routeName` ignores a pick that leaves. */
export function watchPaletteOption(
  router: Replacer,
  query: () => LocationQuery,
  param: string,
  apply: (
    _value: LocationQueryValue | LocationQueryValue[] | undefined,
    _previous: LocationQueryValue | LocationQueryValue[] | undefined,
  ) => void,
  options: { immediate?: boolean; routeName: () => unknown },
) {
  const own = options.routeName();
  return watch(
    () => [query()[param], query().palette_intent] as const,
    ([value, intent], old) => {
      if (options.routeName() !== own) return;
      const [previous, previousIntent] = old ?? [];
      // Dropping the nonce below is no new pick, and a navigation touching neither is none either.
      if (old && value === previous && (intent === undefined || intent === previousIntent)) return;
      apply(value, previous);
      clearPaletteIntent(router, query);
    },
    options,
  );
}

/** The nonce tells a Command K `action=add` pick from the page's own Add button. */
export function watchPaletteAdd(
  router: Replacer,
  query: () => LocationQuery,
  open: () => void,
  options: { routeName: () => unknown; action?: string },
) {
  const own = options.routeName();
  const wanted = options.action ?? "add";
  return watch(
    () => [query().action, query().palette_intent] as const,
    ([action, intent]) => {
      if (action !== wanted || typeof intent !== "string") return;
      if (options.routeName() !== own) return;
      open();
      const { action: _action, palette_intent: _intent, ...rest } = query();
      void router?.replace({ query: rest });
    },
    { immediate: true },
  );
}

/** A create or import pick on a page whose form is open is turned back, so the form and the URL keep agreeing. */
export function blockPaletteCreateWhile(
  router: Pick<Router, "beforeEach"> | undefined,
  isOpen: () => boolean,
  onBlocked: () => void,
  options: { routeName: () => unknown },
): () => void {
  const own = options.routeName();
  return (
    router?.beforeEach((to, from) => {
      if (to.name !== own || from.name !== own) return;
      const { action, palette_intent: intent } = to.query;
      if (action !== "add" && action !== "import") return;
      // The page's own follow-up navigation for an accepted pick repeats the nonce already on the URL.
      if (typeof intent !== "string" || intent === from.query.palette_intent) return;
      if (!isOpen()) return;
      onBlocked();
      return from.fullPath;
    }) ?? (() => {})
  );
}
