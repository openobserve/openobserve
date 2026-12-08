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

import { defineAsyncComponent, defineComponent, h, type Component } from "vue";
import type { Router } from "vue-router";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import { loadLazyLocaleBlocks } from "@/locales";

type Loader = () => Promise<unknown>;

export const PageSkeleton = defineComponent({
  name: "RoutePageSkeleton",
  render: () =>
    h(
      OPageLayout,
      { "data-test": "route-page-skeleton", "aria-busy": "true" },
      {
        title: () => h(OSkeleton, { type: "text", class: "h-6 w-48" }),
        default: () =>
          h("div", { class: "flex flex-col gap-3" }, [
            h(OSkeleton, { class: "h-8 w-full" }),
            ...Array.from({ length: 6 }, () => h(OSkeleton, { class: "h-9 w-full" })),
          ]),
      },
    ),
});

const PageLoadError = defineComponent({
  name: "RoutePageLoadError",
  render: () => h(OEmptyState, { preset: "load-error", onAction: () => window.location.reload() }),
});

/** Same test vue-router uses to tell a lazy loader from a component. */
const isLazyLoader = (c: unknown): c is Loader =>
  typeof c === "function" && !("displayName" in c) && !("props" in c) && !("__vccOpts" in c);

let markFirstPage: () => void = () => {};
const firstPageLoaded = new Promise<void>((resolve) => (markFirstPage = resolve));

/** Resolves once the first page's own chunk has loaded (or failed); extras wait for it so they never compete with it. */
export const whenFirstPageLoaded = (router: Router): Promise<void> =>
  router
    .isReady()
    .then(() =>
      router.currentRoute.value.matched.some((r) => loaderOf(r.components?.default))
        ? firstPageLoaded
        : undefined,
    )
    // Extras (dialogs, palette) translate with keys outside the core set.
    .then(() => loadLazyLocaleBlocks().catch(() => {}))
    .then(() => new Promise<void>((resolve) => requestAnimationFrame(() => setTimeout(resolve))));

const loaderOf = (c: unknown) => (c as { __asyncLoader?: Loader } | null)?.__asyncLoader;

/** The page chunk together with the full en-US messages, so a page never renders a raw key. */
export const withMessages =
  (loader: Loader): Loader =>
  () =>
    Promise.all([loader(), loadLazyLocaleBlocks()]).then(([page]) => page);

/** Wraps a lazy page so the route commits at once and a page frame shows while the chunk streams in. */
export const lazyPage = (loader: Loader): Component =>
  Object.assign(
    defineAsyncComponent({
      loader: () => (withMessages(loader)() as Promise<Component>).finally(markFirstPage),
      loadingComponent: PageSkeleton,
      errorComponent: PageLoadError,
      delay: 0,
      // Outside any <Suspense>, so the skeleton always renders.
      suspensible: false,
    }),
    { __pageLoader: loader },
  );

/** Downloads a wrapped page's chunks without marking it loaded, so a page still gated on org settings is ready when they land. */
export const prefetchPageChunk = (c: unknown): void => {
  void (c as { __pageLoader?: Loader } | null)?.__pageLoader?.().catch(() => {});
};

/** Loads a route component (wrapped or plain lazy) and returns the real page component. */
export const loadPageComponent = async (c: unknown): Promise<unknown> => {
  const pageLoader = (c as { __pageLoader?: Loader } | null)?.__pageLoader;
  if (pageLoader) {
    const mod: any = await withMessages(pageLoader)();
    return mod?.default ?? mod;
  }
  const asyncLoader = loaderOf(c);
  if (asyncLoader) return asyncLoader();
  if (isLazyLoader(c)) {
    const mod: any = await c();
    return mod?.default ?? mod;
  }
  return c;
};

/** Wraps every lazy route component in the tree. */
export const wrapLazyRoutes = (records: any[]): void => {
  for (const r of records) {
    if (isLazyLoader(r.component)) r.component = lazyPage(r.component);
    if (r.children) wrapLazyRoutes(r.children);
  }
};

/** Makes every lazy route component outside the layout (login, public pages) wait for the full messages too. */
export const withMessagesRoutes = (records: any[]): void => {
  for (const r of records) {
    if (isLazyLoader(r.component)) r.component = withMessages(r.component);
    if (r.children) withMessagesRoutes(r.children);
  }
};
