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

import {
  useRouter,
  type RouteLocationNormalizedLoaded,
  type RouteLocationRaw,
  type Router,
} from "vue-router";

const resolveFollowingRedirects = (router: Router, path: string) => {
  let route = router.resolve(path);
  // A redirect record (IAM, Settings) renders its target child, so that child's chunk is what the click needs.
  for (let hops = 0; hops < 3; hops++) {
    const redirect = route.matched[route.matched.length - 1]?.redirect;
    if (!redirect) break;
    const from = route as unknown as RouteLocationNormalizedLoaded;
    const target = typeof redirect === "function" ? redirect(from, from) : redirect;
    route = router.resolve(target as RouteLocationRaw);
  }
  return route;
};

// A lazy record holds its loader until vue-router swaps in the loaded component.
const loadChunk = (c: unknown) => (typeof c === "function" && !("displayName" in c) ? c() : c);

/** Loads the chunks a route will render, read from the router itself so it never drifts from the route table. */
export default function useRoutePrefetch() {
  const router = useRouter();

  const prefetchRoute = (path: string): Promise<unknown> => {
    try {
      const { matched } = resolveFollowingRedirects(router, path);
      return Promise.allSettled(
        matched.flatMap((r) => [
          loadChunk(r.components?.default),
          ...(r.meta.prefetch ?? []).map((load) => load()),
        ]),
      );
    } catch {
      return Promise.resolve();
    }
  };

  return { prefetchRoute };
}
