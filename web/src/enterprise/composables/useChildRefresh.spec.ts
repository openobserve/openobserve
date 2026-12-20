// @vitest-environment jsdom
// Tests for useChildRefresh — the shared header refresh-button wiring
// extracted from AgentBehaviorPage.vue (and duplicated across the other
// AI host pages). Covers:
//   • lastRunAt mirrors the child's lastRunAt
//   • isLoading reflects child.loading
//   • isLoading is true while a refresh is in flight
//   • refresh() calls onBeforeRefresh before child.refresh
//   • refresh() is re-entrant-guarded (no-op while already refreshing)
//   • isRefreshing toggles across the refresh lifecycle
//   • cancel() stops the child and ends the loading state, whatever the
//     cancelled refresh does afterwards
//   • a refresh that fails without being cancelled rejects to the caller

import { describe, it, expect, vi } from "vitest";
import { ref, nextTick } from "vue";
import { useChildRefresh } from "./useChildRefresh";

describe("useChildRefresh", () => {
  it("mirrors lastRunAt from the child ref", () => {
    const childRef = ref({ refresh: vi.fn(), lastRunAt: 123, loading: false });
    const { lastRunAt } = useChildRefresh(childRef as any);
    expect(lastRunAt.value).toBe(123);
  });

  it("lastRunAt is null when child is absent", () => {
    const childRef = ref(null);
    const { lastRunAt } = useChildRefresh(childRef as any);
    expect(lastRunAt.value).toBeNull();
  });

  it("isLoading is true when child.loading is true", () => {
    const childRef = ref({ refresh: vi.fn(), lastRunAt: null, loading: true });
    const { isLoading } = useChildRefresh(childRef as any);
    expect(isLoading.value).toBe(true);
  });

  it("isLoading is false when child.loading is false and not refreshing", () => {
    const childRef = ref({ refresh: vi.fn(), lastRunAt: null, loading: false });
    const { isLoading } = useChildRefresh(childRef as any);
    expect(isLoading.value).toBe(false);
  });

  it("isLoading is true while refresh() is in flight, even if child.loading is false", async () => {
    let resolveRefresh: () => void = () => {};
    const childRefreshPromise = new Promise<void>((resolve) => {
      resolveRefresh = resolve;
    });
    const childRef = ref({
      refresh: vi.fn(() => childRefreshPromise),
      lastRunAt: null,
      loading: false,
    });
    const { isLoading, refresh, isRefreshing } = useChildRefresh(childRef as any);

    const refreshCall = refresh();
    await nextTick();
    expect(isRefreshing.value).toBe(true);
    expect(isLoading.value).toBe(true);

    resolveRefresh();
    await refreshCall;

    expect(isRefreshing.value).toBe(false);
    expect(isLoading.value).toBe(false);
  });

  it("refresh() calls onBeforeRefresh before child.refresh", async () => {
    const callOrder: string[] = [];
    const childRef = ref({
      refresh: vi.fn(async () => {
        callOrder.push("child.refresh");
      }),
      lastRunAt: null,
      loading: false,
    });
    const onBeforeRefresh = vi.fn(() => {
      callOrder.push("onBeforeRefresh");
    });
    const { refresh } = useChildRefresh(childRef as any, { onBeforeRefresh });

    await refresh();

    expect(callOrder).toEqual(["onBeforeRefresh", "child.refresh"]);
    expect(onBeforeRefresh).toHaveBeenCalledTimes(1);
    expect(childRef.value.refresh).toHaveBeenCalledTimes(1);
  });

  it("refresh() works without onBeforeRefresh provided", async () => {
    const childRef = ref({ refresh: vi.fn(), lastRunAt: null, loading: false });
    const { refresh } = useChildRefresh(childRef as any);

    await expect(refresh()).resolves.toBeUndefined();
    expect(childRef.value.refresh).toHaveBeenCalledTimes(1);
  });

  it("refresh() is a no-op re-entry guard while already refreshing", async () => {
    let resolveRefresh: () => void = () => {};
    const childRefreshPromise = new Promise<void>((resolve) => {
      resolveRefresh = resolve;
    });
    const refreshFn = vi.fn(() => childRefreshPromise);
    const childRef = ref({ refresh: refreshFn, lastRunAt: null, loading: false });
    const { refresh, isRefreshing } = useChildRefresh(childRef as any);

    const firstCall = refresh();
    await nextTick();
    expect(isRefreshing.value).toBe(true);

    // second call while refreshing should be a no-op
    const secondCall = refresh();
    await secondCall;

    expect(refreshFn).toHaveBeenCalledTimes(1);

    resolveRefresh();
    await firstCall;
    expect(isRefreshing.value).toBe(false);
  });

  it("does not throw when child.refresh is undefined", async () => {
    const childRef = ref({ lastRunAt: null, loading: false } as any);
    const { refresh, isRefreshing } = useChildRefresh(childRef as any);

    await expect(refresh()).resolves.toBeUndefined();
    expect(isRefreshing.value).toBe(false);
  });

  it("cancel() stops the child's load and ends the loading state", async () => {
    const childRef = ref({
      refresh: vi.fn(() => new Promise<void>(() => {})),
      cancel: vi.fn(),
      lastRunAt: null,
      loading: false,
    });
    const { isLoading, refresh, cancel } = useChildRefresh(childRef);

    void refresh();
    await nextTick();
    expect(isLoading.value).toBe(true);

    cancel();

    expect(childRef.value.cancel).toHaveBeenCalledTimes(1);
    expect(isLoading.value).toBe(false);
  });

  it("a cancelled refresh that settles later does not end the next refresh's loading state", async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const refreshFn = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const childRef = ref({ refresh: refreshFn, cancel: vi.fn(), lastRunAt: null, loading: false });
    const { isLoading, refresh, cancel } = useChildRefresh(childRef);

    const cancelled = refresh();
    await nextTick();
    cancel();
    const next = refresh();
    await nextTick();
    expect(refreshFn).toHaveBeenCalledTimes(2);

    first.resolve();
    await cancelled;
    expect(isLoading.value).toBe(true);

    second.resolve();
    await next;
    expect(isLoading.value).toBe(false);
  });

  it("a cancelled refresh that fails afterwards does not reject", async () => {
    const childLoad = Promise.withResolvers<void>();
    const childRef = ref({
      refresh: vi.fn(() => childLoad.promise),
      cancel: vi.fn(),
      lastRunAt: null,
      loading: false,
    });
    const { isLoading, refresh, cancel } = useChildRefresh(childRef);

    const cancelled = refresh();
    await nextTick();
    cancel();
    childLoad.reject(new Error("aborted"));

    await expect(cancelled).resolves.toBeUndefined();
    expect(isLoading.value).toBe(false);
  });

  it("cancel() ends the loading state for a child that cannot cancel", async () => {
    const childRef = ref({
      refresh: vi.fn(() => new Promise<void>(() => {})),
      lastRunAt: null,
      loading: false,
    });
    const { isLoading, refresh, cancel } = useChildRefresh(childRef);

    void refresh();
    await nextTick();
    expect(isLoading.value).toBe(true);

    cancel();

    expect(isLoading.value).toBe(false);
  });

  it("a refresh that fails without being cancelled rejects and ends the loading state", async () => {
    const childLoad = Promise.withResolvers<void>();
    const childRef = ref({
      refresh: vi.fn(() => childLoad.promise),
      lastRunAt: null,
      loading: false,
    });
    const { isLoading, refresh } = useChildRefresh(childRef);

    const failed = refresh();
    await nextTick();
    expect(isLoading.value).toBe(true);
    childLoad.reject(new Error("search failed"));

    await expect(failed).rejects.toThrow("search failed");
    expect(isLoading.value).toBe(false);
  });
});
