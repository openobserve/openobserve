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
import { loadPageComponent, whenFirstPageLoaded } from "@/router/lazyPage";

/** Pages most people open first; the rest of the menu follows in menu order. */
const WARM_FIRST = ["/logs", "/dashboards", "/metrics", "/traces", "/alerts"];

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

const slowConnection = () => {
  const c = (navigator as { connection?: { saveData?: boolean; effectiveType?: string } })
    .connection;
  return !!c?.saveData || c?.effectiveType === "slow-2g" || c?.effectiveType === "2g";
};

const whenIdle = () =>
  new Promise<void>((resolve) =>
    typeof requestIdleCallback === "function"
      ? requestIdleCallback(() => resolve(), { timeout: 3000 })
      : setTimeout(resolve, 200),
  );

/** Loads the chunks a route will render, read from the router itself so it never drifts from the route table. */
export default function useRoutePrefetch() {
  const router = useRouter();

  const prefetchRoute = (path: string): Promise<unknown> => {
    try {
      const { matched } = resolveFollowingRedirects(router, path);
      return Promise.allSettled(matched.map((r) => loadPageComponent(r.components?.default)));
    } catch {
      return Promise.resolve();
    }
  };

  /** One route at a time in idle time, so the current page keeps the network and the main thread. */
  const warmUpRoutes = async (getLinks: () => string[]) => {
    const done = new Set<string>();
    // The current page's own chunks and a painted frame come first, so warming never competes with startup.
    await whenFirstPageLoaded(router);
    await prefetchRoute(router.currentRoute.value.fullPath);
    for (;;) {
      await whenIdle();
      if (slowConnection()) return;
      const links = getLinks();
      const next = [...WARM_FIRST.filter((l) => links.includes(l)), ...links].find(
        (l) => !done.has(l),
      );
      if (!next) return;
      done.add(next);
      await prefetchRoute(next);
    }
  };

  return { prefetchRoute, warmUpRoutes };
}
