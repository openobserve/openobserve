import { watch } from "vue";
import type { LocationQuery, LocationQueryValue, Router } from "vue-router";

let intentSerial = 0;
/** A fresh nonce for a Command K pick, so a repeat pick of the same destination still changes the URL. */
export const newPaletteIntent = () => `${Date.now().toString(36)}-${++intentSerial}`;

type Replacer = Pick<Router, "replace"> | undefined;

/** Drops the nonce a Command K option pick carries, once the page has read it. */
export function clearPaletteIntent(router: Replacer, query: () => LocationQuery) {
  if (typeof query().palette_intent !== "string") return;
  const rest = { ...query() };
  delete rest.palette_intent;
  void router?.replace({ query: rest });
}

/** Runs `apply` when `param` changes, and again on a repeat pick that leaves the param as it was, which only changes the nonce. `routeName` pins the host's own route, so a pick that leaves the page is ignored. */
export function watchPaletteOption(
  router: Replacer,
  query: () => LocationQuery,
  param: string,
  apply: (
    _value: LocationQueryValue | LocationQueryValue[] | undefined,
    _previous: LocationQueryValue | LocationQueryValue[] | undefined,
  ) => void,
  options: { immediate?: boolean; routeName?: () => unknown } = {},
) {
  const own = options.routeName?.();
  return watch(
    () => [query()[param], query().palette_intent] as const,
    ([value, intent], old) => {
      if (options.routeName && options.routeName() !== own) return;
      const [previous, previousIntent] = old ?? [];
      // Dropping the nonce below is no new pick, and a navigation touching neither is none either.
      if (old && value === previous && (intent === undefined || intent === previousIntent)) return;
      apply(value, previous);
      clearPaletteIntent(router, query);
    },
    options,
  );
}
