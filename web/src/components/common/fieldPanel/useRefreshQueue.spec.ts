// Copyright 2026 OpenObserve Inc.

import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, reactive, ref, type EffectScope } from "vue";
import type { FieldValuesStatus } from "./fieldPanel.types";
import { useRefreshQueue } from "./useRefreshQueue";

describe("useRefreshQueue", () => {
  let scope: EffectScope | undefined;

  afterEach(() => scope?.stop());

  function setup(initial: Record<string, FieldValuesStatus | null>) {
    const statuses = reactive({ ...initial });
    const expandedFields = ref(Object.keys(initial));
    const refresh = vi.fn((name: string) => {
      statuses[name] = "refreshing";
    });
    const cancel = vi.fn((name: string) => {
      statuses[name] = "stale";
    });
    const end = async (name: string, status: FieldValuesStatus | null = null) => {
      statuses[name] = status;
      await nextTick();
    };
    scope = effectScope();
    const queue = scope.run(() =>
      useRefreshQueue({
        expandedFields,
        statusOf: (name) => statuses[name] ?? null,
        refresh,
        cancel,
      }),
    )!;
    const refreshed = () => refresh.mock.calls.map(([name]) => name);
    return { ...queue, statuses, expandedFields, refresh, cancel, end, refreshed };
  }

  it("refreshes old and failed open fields one after another, in list order", async () => {
    const queue = setup({ a: "stale", b: null, c: "failed", d: "stale" });

    queue.refreshAll(["d", "c", "b", "a"]);
    expect(queue.refreshed()).toEqual(["d"]);
    expect(queue.refreshAllState.value.progress).toEqual({ current: 1, total: 3 });

    await queue.end("d");
    expect(queue.refreshed()).toEqual(["d", "c"]);
    expect(queue.refreshAllState.value.progress).toEqual({ current: 2, total: 3 });

    await queue.end("c");
    await queue.end("a");
    expect(queue.refreshed()).toEqual(["d", "c", "a"]);
    expect(queue.refreshAllState.value).toEqual({ open: 4, old: 0, failed: 0, progress: null });
  });

  it("puts open fields missing from the list last", async () => {
    const queue = setup({ hidden: "stale", a: "stale" });

    queue.refreshAll(["a"]);
    expect(queue.refreshed()).toEqual(["a"]);

    await queue.end("a");
    expect(queue.refreshed()).toEqual(["a", "hidden"]);
  });

  it("counts failed fields as old and names how many failed", () => {
    const queue = setup({ a: "stale", b: "failed", c: null });

    expect(queue.refreshAllState.value).toEqual({ open: 3, old: 2, failed: 1, progress: null });
  });

  it("goes on after a field fails", async () => {
    const queue = setup({ a: "stale", b: "stale" });
    queue.refreshAll(["a", "b"]);

    await queue.end("a", "failed");

    expect(queue.refreshed()).toEqual(["a", "b"]);
  });

  it("goes on when a refresh does not start a request", () => {
    const queue = setup({ a: "stale", b: "stale" });
    queue.refresh.mockImplementationOnce(() => {});

    queue.refreshAll(["a", "b"]);

    expect(queue.refreshed()).toEqual(["a", "b"]);
  });

  it("skips a waiting field that is no longer old", async () => {
    const queue = setup({ a: "stale", b: "stale", c: "stale" });
    queue.refreshAll(["a", "b", "c"]);

    await queue.end("b");
    await queue.end("a");

    expect(queue.refreshed()).toEqual(["a", "c"]);
    expect(queue.refreshAllState.value.progress).toEqual({ current: 3, total: 3 });
  });

  it("keeps the total, and the mark, when a waiting field cannot be refreshed", async () => {
    const queue = setup({ a: "stale", b: "stale", c: "stale" });
    queue.refreshAll(["a", "b", "c"]);
    expect(queue.refreshAllState.value.progress).toEqual({ current: 1, total: 3 });
    queue.refresh.mockImplementationOnce(() => {});

    await queue.end("a");
    expect(queue.refreshAllState.value.progress).toEqual({ current: 3, total: 3 });

    await queue.end("c");
    expect(queue.refreshed()).toEqual(["a", "b", "c"]);
    expect(queue.refreshAllState.value).toEqual({ open: 3, old: 1, failed: 0, progress: null });
  });

  it("ignores a second refreshAll while it works", () => {
    const queue = setup({ a: "stale", b: "stale" });
    queue.refreshAll(["a", "b"]);

    queue.refreshAll(["b", "a"]);

    expect(queue.refreshed()).toEqual(["a"]);
  });

  it("stop drops the waiting fields and cancels the running one", async () => {
    const queue = setup({ a: "stale", b: "stale" });
    queue.refreshAll(["a", "b"]);

    queue.stop();
    await nextTick();

    expect(queue.cancel.mock.calls).toEqual([["a"]]);
    expect(queue.refreshed()).toEqual(["a"]);
    expect(queue.refreshAllState.value).toEqual({ open: 2, old: 2, failed: 0, progress: null });
  });

  it("stop cancels nothing when idle", () => {
    const queue = setup({ a: "stale" });

    queue.stop();

    expect(queue.cancel).not.toHaveBeenCalled();
  });

  it("drops a closed waiting field for good, even when it is opened again", async () => {
    const queue = setup({ a: "stale", b: "stale", c: "stale" });
    queue.refreshAll(["a", "b", "c"]);

    queue.expandedFields.value = ["a", "c"];
    await nextTick();
    expect(queue.refreshAllState.value.progress).toEqual({ current: 1, total: 2 });

    queue.expandedFields.value = ["a", "b", "c"];
    await queue.end("a");
    expect(queue.refreshed()).toEqual(["a", "c"]);
  });

  it("moves on when the running field is closed, without counting it", async () => {
    const queue = setup({ a: "stale", b: "stale", c: "stale" });
    queue.refreshAll(["a", "b", "c"]);

    queue.expandedFields.value.splice(0, 1);
    await nextTick();

    expect(queue.refreshed()).toEqual(["a", "b"]);
    expect(queue.refreshAllState.value.progress).toEqual({ current: 1, total: 2 });
  });

  it("ends when every field is closed", async () => {
    const queue = setup({ a: "stale", b: "stale" });
    queue.refreshAll(["a", "b"]);

    queue.expandedFields.value = [];
    await nextTick();

    expect(queue.refreshed()).toEqual(["a"]);
    expect(queue.refreshAllState.value).toEqual({ open: 0, old: 0, failed: 0, progress: null });
  });
});
