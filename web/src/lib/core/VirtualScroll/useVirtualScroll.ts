// Copyright 2026 OpenObserve Inc.

import {
  computed,
  onBeforeUnmount,
  onMounted,
  ref,
  toValue,
  watch,
  watchEffect,
  type MaybeRefOrGetter,
  type Ref,
} from "vue";
import { useVirtualizer } from "@tanstack/vue-virtual";

export interface UseVirtualScrollOptions {
  /** Reactive array of items to virtualize. */
  items: Ref<any[]>;
  /** Ref to the component's own scroll container (used when no external scrollTarget). */
  parentRef: Ref<HTMLElement | null>;
  /** Optional external scroll container. Overrides parentRef for scroll listening. */
  scrollTarget?: Ref<HTMLElement | null | undefined>;
  /** Estimated item height in px. @default 40 */
  estimateSize?: number;
  /** Extra items rendered outside the visible viewport. @default 5 */
  overscan?: number;
  /**
   * When true, enables per-element DOM measurement via ResizeObserver +
   * measureElement, so items with variable heights are tracked correctly.
   * When false (default), all items use the static estimateSize.
   * Passed as a Ref so toggling at runtime is reactive.
   */
  dynamicRowHeight?: Ref<boolean>;
  /** Keep the scroll element's offset stable while measured row heights change (a delegated scroller also holds content above the list). */
  preserveScrollOffsetOnRowResize?: MaybeRefOrGetter<boolean>;
  /** Stable key per item so dynamic heights stay bound to the item across sort/filter/prepend. */
  getItemKey?: (index: number) => string | number;
}

export function pxToRem(px: number): string {
  const rootPx =
    typeof window !== "undefined" && typeof getComputedStyle === "function"
      ? parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
      : 16;
  return `${px / rootPx}rem`;
}

/**
 * Thin composable wrapping @tanstack/vue-virtual for generic list virtualization.
 *
 * Mirrors the pattern of `useTableVirtualization` but works with any `T[]`
 * instead of TanStack Table `Row<T>[]`.
 */
export function useVirtualScroll(options: UseVirtualScrollOptions) {
  const {
    items,
    parentRef,
    scrollTarget,
    estimateSize = 40,
    overscan = 5,
    preserveScrollOffsetOnRowResize,
    getItemKey,
  } = options;

  const dynamicRowHeight = options.dynamicRowHeight ?? ref(false);

  const scrollMargin = ref(0);
  let marginResizeObserver: ResizeObserver | null = null;

  /**
   * Recompute scrollMargin when using an external scroll target.
   * scrollMargin = distance from the top of the scroll container to the top
   * of this component's container — required for correct virtualizer offsets.
   */
  function updateScrollMargin() {
    const target = scrollTarget?.value;
    const parent = parentRef.value;
    if (!target || !parent) {
      scrollMargin.value = 0;
      return;
    }
    const parentRect = parent.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const next = parentRect.top - targetRect.top + target.scrollTop;
    if (next !== scrollMargin.value) {
      scrollMargin.value = next;
    }
  }

  function observeMarginLayout() {
    marginResizeObserver?.disconnect();
    marginResizeObserver = null;
    const target = scrollTarget?.value;
    const parent = parentRef.value;
    if (!target || !parent || typeof ResizeObserver === "undefined") return;
    marginResizeObserver = new ResizeObserver(() => updateScrollMargin());
    marginResizeObserver.observe(target);
    if (target.firstElementChild && target.firstElementChild !== parent) {
      marginResizeObserver.observe(target.firstElementChild);
    }
    if (parent.parentElement && parent.parentElement !== target) {
      marginResizeObserver.observe(parent.parentElement);
    }
  }

  onMounted(() => {
    updateScrollMargin();
    observeMarginLayout();
  });

  onBeforeUnmount(() => {
    marginResizeObserver?.disconnect();
    marginResizeObserver = null;
  });

  // Track both parentRef (may mount asynchronously after loading) and scrollTarget.
  if (scrollTarget) {
    watch(
      [parentRef, scrollTarget],
      () => {
        updateScrollMargin();
        observeMarginLayout();
      },
      { flush: "post" },
    );
  }

  const virtualizerOptions = computed(() => {
    const base: Record<string, any> = {
      count: items.value.length,
      getScrollElement: () => (scrollTarget?.value as HTMLElement | null) ?? parentRef.value,
      estimateSize: () => estimateSize,
      overscan,
      scrollMargin: scrollMargin.value,
      ...(getItemKey ? { getItemKey } : {}),
    };

    if (dynamicRowHeight.value && typeof window !== "undefined") {
      base.indexAttribute = "data-virtual-index";
      base.measureElement = (element: HTMLElement) => element.getBoundingClientRect().height;
    }

    return base as any;
  });

  const virtualizer = useVirtualizer(virtualizerOptions);

  // TanStack shifts scrollTop by every remeasure delta above the viewport; on a shared scroller that drags the whole page
  watchEffect(() => {
    virtualizer.value.shouldAdjustScrollPositionOnItemSizeChange = toValue(
      preserveScrollOffsetOnRowResize,
    )
      ? () => false
      : undefined;
  });

  const virtualItems = computed(() => virtualizer.value.getVirtualItems());
  const totalSize = computed(() => virtualizer.value.getTotalSize());
  /** Visible-only range (no overscan) as reported by the virtualizer. */
  const visibleRange = computed(() => virtualizer.value.range);

  // Re-measure when dynamicRowHeight toggles so the virtualizer
  // recalculates item positions with the new estimateSize strategy.
  watch(dynamicRowHeight, () => {
    virtualizer.value.measure();
  });

  // Re-measure when the items array is replaced with new data
  // so the virtualizer picks up any height changes.
  watch(items, () => {
    virtualizer.value.measure();
  });

  function scrollToIndex(
    index: number,
    options?: Parameters<typeof virtualizer.value.scrollToIndex>[1],
  ) {
    virtualizer.value.scrollToIndex(index, options);
  }

  function scrollToTop() {
    virtualizer.value.scrollToIndex(0);
  }

  function measure() {
    virtualizer.value.measure();
  }

  function measureElement(node: any) {
    if (!dynamicRowHeight.value) return;
    virtualizer.value.measureElement(node);
  }
  return {
    virtualItems,
    totalSize,
    visibleRange,
    scrollMargin,
    updateScrollMargin,
    scrollToIndex,
    scrollToTop,
    measure,
    measureElement,
  };
}
