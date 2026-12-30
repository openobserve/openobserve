// Copyright 2026 OpenObserve Inc.

import { describe, expect, it } from "vitest";
import { effectScope, nextTick, ref } from "vue";

import { usePruneSelection } from "./usePruneSelection";

function setup(selected: string[]) {
  const shown = ref(["a", "b", "c"]);
  const settled = ref(true);
  const selection = ref(selected);
  effectScope().run(() =>
    usePruneSelection(
      selection,
      () => shown.value,
      () => settled.value,
    ),
  );
  return { shown, settled, selection };
}

describe("usePruneSelection", () => {
  it("drops ids that left the visible set and keeps the visible ones", async () => {
    const s = setup(["a", "b"]);
    s.shown.value = ["b", "c"];
    await nextTick();
    expect(s.selection.value).toEqual(["b"]);
  });

  it("does not prune while the data is unsettled, even when the visible set empties", async () => {
    const s = setup(["a", "b"]);
    s.settled.value = false;
    s.shown.value = [];
    await nextTick();
    expect(s.selection.value).toEqual(["a", "b"]);
  });

  it("keeps the selection when the visible set comes back before the load settles", async () => {
    const s = setup(["a", "b"]);
    s.settled.value = false;
    s.shown.value = [];
    await nextTick();
    s.shown.value = ["a", "b", "c"];
    s.settled.value = true;
    await nextTick();
    expect(s.selection.value).toEqual(["a", "b"]);
  });

  it("prunes once the data settles on a smaller visible set", async () => {
    const s = setup(["a", "b"]);
    s.settled.value = false;
    s.shown.value = ["b"];
    await nextTick();
    expect(s.selection.value).toEqual(["a", "b"]);
    s.settled.value = true;
    await nextTick();
    expect(s.selection.value).toEqual(["b"]);
  });

  it("prunes when the data is settled and the visible set changes", async () => {
    const s = setup(["a", "b", "c"]);
    s.shown.value = ["a"];
    await nextTick();
    expect(s.selection.value).toEqual(["a"]);
    s.shown.value = [];
    await nextTick();
    expect(s.selection.value).toEqual([]);
  });

  it("leaves an empty selection alone", async () => {
    const s = setup([]);
    const before = s.selection.value;
    s.shown.value = [];
    await nextTick();
    expect(s.selection.value).toBe(before);
  });

  it("does not reassign the selection when nothing was dropped", async () => {
    const s = setup(["a"]);
    const before = s.selection.value;
    s.shown.value = ["a", "b"];
    await nextTick();
    expect(s.selection.value).toBe(before);
  });
});
