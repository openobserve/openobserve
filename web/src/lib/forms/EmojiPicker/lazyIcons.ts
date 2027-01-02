// Copyright 2026 OpenObserve Inc.

import { defineAsyncComponent, h, type Component } from "vue";

// Takes the icon's size classes while its chunk loads, so the row does not shift when it arrives.
const IconSpace = () => h("svg");

/** Icons that share one chunk, fetched when the first of them renders. */
export const lazyIcons = <Key extends string>(load: () => Promise<Record<Key, Component>>) => {
  let chunk: Promise<Record<Key, Component>> | null = null;
  const loadOnce = () =>
    (chunk ??= load().catch((error) => {
      // Kept, a rejected promise would leave every icon blank until the page reloads.
      chunk = null;
      throw error;
    }));
  return (key: Key): Component =>
    defineAsyncComponent({
      loader: () => loadOnce().then((icons) => icons[key]),
      loadingComponent: IconSpace,
      delay: 0,
    });
};
