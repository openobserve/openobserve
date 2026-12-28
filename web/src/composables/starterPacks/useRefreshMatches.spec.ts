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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope } from "vue";

const finder = vi.hoisted(() => ({
  ok: false,
  gate: null as null | Promise<void>,
  checks: 0,
  records: {} as Record<string, Array<{ status: string; items: unknown[] }>>,
}));
vi.mock("./useFindMore", async () => {
  const { ref } = await import("vue");
  return {
    useFindMore: () => {
      const state = ref("idle");
      const result = ref<unknown>(null);
      const check = async () => {
        finder.checks += 1;
        await finder.gate;
        state.value = finder.ok ? "ready" : "error";
        result.value = finder.ok ? { checkedAt: 1, sources: [], dismissed: 0 } : null;
      };
      return { state, result, check };
    },
  };
});
vi.mock("./useInstallRecords", () => ({
  useInstallRecords: () => ({ list: async (id: string) => finder.records[id] ?? [] }),
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/types/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/types/i18n")>()),
  useI18nTyped: () => ({ t: (key: string) => key }),
}));

import { toast } from "@/lib/feedback/Toast/useToast";

import { resetBrowserMatches, useBrowserMatches } from "./useBrowserMatches";
import { runFullCheck, startPackCheck } from "./packChecks";
import { resetRefreshMatches, useRefreshMatches } from "./useRefreshMatches";
import { loadCatalogFixture } from "@/test/unit/helpers/starterPacksCatalog";

loadCatalogFixture();

describe("useRefreshMatches", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.localStorage.clear();
    resetBrowserMatches();
    resetRefreshMatches();
    Object.assign(finder, { gate: null, checks: 0, records: {} });
  });
  afterEach(() => vi.useRealTimers());

  it("stops its clock when its owner goes away, so a remount per org leaks no timer", () => {
    const before = vi.getTimerCount();
    const scope = effectScope();
    scope.run(() => useRefreshMatches("org"));
    expect(vi.getTimerCount()).toBe(before + 1);
    scope.stop();
    expect(vi.getTimerCount()).toBe(before);
  });

  it("says a failed check in its own state instead of a toast, and clears it on the next good one", async () => {
    vi.useRealTimers();
    const scope = effectScope();
    const checker = scope.run(() => useRefreshMatches("org"))!;
    finder.ok = false;
    expect(await checker.refresh()).toBe(false);
    expect(checker.failed.value).toBe(true);
    expect(toast).not.toHaveBeenCalled();
    finder.ok = true;
    expect(await checker.refresh()).toBe(true);
    expect(checker.failed.value).toBe(false);
    scope.stop();
  });

  describe("one check at a time in an org (C7)", () => {
    beforeEach(() => vi.useRealTimers());

    it("joins the check another surface started, and shows it running there too", async () => {
      finder.ok = true;
      let finish = () => {};
      finder.gate = new Promise<void>((resolve) => (finish = resolve));
      const scope = effectScope();
      const [left, right] = scope.run(() => [useRefreshMatches("org"), useRefreshMatches("org")])!;
      const both = [left.refresh(), right.refresh()];
      expect(right.running.value).toBe(true);
      finish();
      expect(await Promise.all(both)).toEqual([true, true]);
      expect([finder.checks, left.running.value, right.running.value]).toEqual([1, false, false]);
      scope.stop();
    });

    it("waits for a surface's own pack checks, and holds the next ones back", async () => {
      const order: string[] = [];
      const endHome = await startPackCheck("org");
      const full = runFullCheck("org", async () => {
        order.push("full");
        return true;
      });
      const next = startPackCheck("org").then((end) => (order.push("pack"), end()));
      const elsewhere = await startPackCheck("other");
      elsewhere();
      expect(order).toEqual([]);
      endHome();
      await Promise.all([full, next]);
      expect(order).toEqual(["full", "pack"]);
    });
  });

  it("saves every stopped setup", async () => {
    finder.ok = true;
    const stopped = [{ status: "incomplete", items: [] }];
    finder.records = {
      kubernetes: stopped,
      hosts: [{ status: "complete", items: [] }],
      docker: stopped,
    };
    const scope = effectScope();
    await scope.run(() => useRefreshMatches("org"))!.refresh();
    const copy = useBrowserMatches("org").copy.value!;
    expect(copy.installedPackIds).toEqual(["hosts"]);
    expect(copy.interrupted.map(({ packId }) => packId)).toEqual(["kubernetes", "docker"]);
    scope.stop();
  });
});
