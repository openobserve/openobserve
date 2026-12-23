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

import { describe, it, expect, vi, afterEach } from "vitest";
import { purgeAllQueries, purgeOrgQueries } from "@/composables/query/queryClient";
import { MEDIUM_STALE_TIME } from "@/composables/query/cachePolicy";
import { clearInsightsCaches, selectionKey, createSelectionCache } from "./llmInsightsCache";

describe("selectionKey", () => {
  const S = 1_000_000;
  const NOON = Date.UTC(2026, 9, 12, 12) * 1000;
  const key = (start: number, end: number, isRelative: boolean) =>
    selectionKey("acme", "s", "_stream", start, end, isRelative);

  it("composes org + stream + agent + the window into a stable string", () => {
    expect(selectionKey("acme", "default", "_stream", 60_500, 120_900, false)).toBe(
      "acme::default::_stream::60500-120900",
    );
  });

  it("differs by selection and by window bucket", () => {
    const a = selectionKey("acme", "s", "_stream", 60_000, 120_000, true);
    const b = selectionKey("acme", "s", "o2-ai", 60_000, 120_000, true); // different agent
    const c = selectionKey("acme", "s", "_stream", 60_000, 180_000, true); // different window bucket
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("keeps two picked windows apart although they round to the same minutes", () => {
    // 12:00:01-12:01:01 and 12:00:59-12:01:59 have two seconds in common.
    expect(key(NOON + S, NOON + 61 * S, false)).not.toBe(key(NOON + 59 * S, NOON + 119 * S, false));
  });

  it("shares one key between two visits to a relative window within a minute", () => {
    // It ends at "now" on every visit, so its raw bounds would never hit.
    expect(key(NOON + S, NOON + 61 * S, true)).toBe(key(NOON + 59 * S, NOON + 119 * S, true));
  });

  it("keeps a picked window on whole minutes apart from the relative one that rounds to them", () => {
    expect(key(NOON, NOON + 60 * S, false)).not.toBe(key(NOON + S, NOON + 61 * S, true));
  });

  it("keeps exact bounds for relative windows under a minute, so disjoint ones do not collide", () => {
    expect(key(NOON, NOON + 10 * S, true)).not.toBe(key(NOON + 20 * S, NOON + 30 * S, true));
  });

  it("never shares a key between orgs for the same stream, agent and window", () => {
    const orgA = selectionKey("org-a", "default", "_stream", 60_000, 120_000, true);
    const orgB = selectionKey("org-b", "default", "_stream", 60_500, 120_900, true);
    expect(orgA).not.toBe(orgB);

    const cache = createSelectionCache<number>();
    cache.set(orgA, 42);
    expect(cache.has(orgB)).toBe(false);
    expect(cache.get(orgB)).toBeUndefined();
  });
});

describe("createSelectionCache", () => {
  afterEach(() => {
    vi.useRealTimers();
    clearInsightsCaches();
  });

  it("stores and retrieves by key", () => {
    const cache = createSelectionCache<number>();
    expect(cache.has("k")).toBe(false);
    cache.set("k", 42);
    expect(cache.has("k")).toBe(true);
    expect(cache.get("k")).toBe(42);
  });

  it("caches empty/falsy values too (so 'no rows' isn't a miss)", () => {
    const cache = createSelectionCache<any[]>();
    cache.set("empty", []);
    expect(cache.has("empty")).toBe(true);
    expect(cache.get("empty")).toEqual([]);
  });

  it("evicts the oldest entry (FIFO) once over the 60-entry bound", () => {
    const cache = createSelectionCache<number>();
    for (let i = 0; i < 60; i++) cache.set(`k${i}`, i);
    expect(cache.has("k0")).toBe(true);
    cache.set("k60", 60); // 61st distinct key → evicts the oldest (k0)
    expect(cache.has("k0")).toBe(false);
    expect(cache.has("k1")).toBe(true);
    expect(cache.has("k60")).toBe(true);
  });

  it("re-setting an existing key does not evict", () => {
    const cache = createSelectionCache<number>();
    for (let i = 0; i < 60; i++) cache.set(`k${i}`, i);
    cache.set("k0", 999); // update, not insert → no eviction
    expect(cache.has("k0")).toBe(true);
    expect(cache.get("k0")).toBe(999);
    expect(cache.has("k1")).toBe(true);
  });

  it("expires entries after the default 5-minute TTL", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const cache = createSelectionCache<string>();
    cache.set("k1", "v1");

    vi.advanceTimersByTime(MEDIUM_STALE_TIME - 1);
    expect(cache.get("k1")).toBe("v1");

    vi.advanceTimersByTime(1);
    expect(cache.has("k1")).toBe(false);
    expect(cache.get("k1")).toBeUndefined();
  });

  it("prunes expired entries before evicting live entries when full", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const cache = createSelectionCache<number>(1_000);
    for (let i = 0; i < 30; i++) cache.set(`old-${i}`, i);
    vi.advanceTimersByTime(600);
    for (let i = 0; i < 30; i++) cache.set(`new-${i}`, i + 30);

    vi.advanceTimersByTime(500);
    cache.set("fresh", 99);

    expect(cache.get("old-0")).toBeUndefined();
    expect(cache.get("new-0")).toBe(30);
    expect(cache.get("fresh")).toBe(99);
  });

  it("clears entries on logout and org-switch query purges", () => {
    const cache = createSelectionCache<string>();
    cache.set("a", "1");
    purgeAllQueries();
    expect(cache.get("a")).toBeUndefined();

    cache.set("b", "2");
    purgeOrgQueries("org-1");
    expect(cache.get("b")).toBeUndefined();
  });

  it("evicts the least-recently-used entry when get() refreshes an older key", () => {
    const cache = createSelectionCache<number>();
    for (let i = 0; i < 60; i++) cache.set(`k${i}`, i);
    expect(cache.get("k0")).toBe(0);
    cache.set("k60", 60);
    expect(cache.has("k0")).toBe(true);
    expect(cache.has("k1")).toBe(false);
    expect(cache.has("k60")).toBe(true);
  });

  it("rejects stale writes whose captured generation predates a clear or purge", () => {
    const cache = createSelectionCache<string>();
    const gen1 = cache.getGeneration();
    cache.clear();
    cache.set("stale", "old", gen1);
    expect(cache.get("stale")).toBeUndefined();

    const gen2 = cache.getGeneration();
    purgeAllQueries();
    cache.set("stale-purge", "old", gen2);
    expect(cache.get("stale-purge")).toBeUndefined();
    cache.set("fresh", "ok", cache.getGeneration());
    expect(cache.get("fresh")).toBe("ok");
  });
});
