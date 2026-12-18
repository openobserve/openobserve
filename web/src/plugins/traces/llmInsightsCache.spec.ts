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
  it("composes org + stream + agent + the quantized window into a stable string", () => {
    // The window is bucketed to the minute before it enters the key.
    expect(selectionKey("acme", "default", "_stream", 60_000, 120_000)).toBe(
      "acme::default::_stream::60000-120000",
    );
  });

  it("differs by selection and by window bucket", () => {
    const a = selectionKey("acme", "s", "_stream", 60_000, 120_000);
    const b = selectionKey("acme", "s", "o2-ai", 60_000, 120_000); // different agent
    const c = selectionKey("acme", "s", "_stream", 60_000, 180_000); // different window bucket
    expect(new Set([a, b, c]).size).toBe(3);
  });

  it("buckets two nearly-identical windows onto one key", () => {
    // The point of quantizing: a relative range re-anchors to `now` on every
    // mount, and keying on the raw anchors meant no visit could ever hit.
    expect(selectionKey("acme", "s", "_stream", 60_000, 120_100)).toBe(
      selectionKey("acme", "s", "_stream", 60_500, 120_900),
    );
  });

  it("keeps exact bounds for sub-minute windows so disjoint short ranges do not collide", () => {
    const base = 1_700_000_000_000_000;
    const a = selectionKey("acme", "s", "_stream", base, base + 10_000_000);
    const b = selectionKey("acme", "s", "_stream", base + 20_000_000, base + 30_000_000);
    expect(a).not.toBe(b);
  });

  it("never shares a key between orgs for the same stream, agent and window", () => {
    const orgA = selectionKey("org-a", "default", "_stream", 60_000, 120_000);
    const orgB = selectionKey("org-b", "default", "_stream", 60_500, 120_900);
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
