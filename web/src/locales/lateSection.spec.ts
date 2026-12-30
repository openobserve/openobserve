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

import { computed } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n, { warmLocaleSections } from "@/locales";
import { loadedLocaleSections } from "@/locales/sectionRegistry";
import enMessages from "@/locales/languages/en-US.json";
import sectionLoaders from "virtual:locale-section-loaders";

describe("en-US section text used before its chunk loaded", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    i18n.global.mergeLocaleMessage("en-us", enMessages);
  });

  it("loads the section, warns once, and the key then resolves to its text", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    const { dbm: _dbm, ...rest } = i18n.global.getLocaleMessage("en-us") as Record<string, unknown>;
    i18n.global.setLocaleMessage("en-us", rest as never);

    expect(i18n.global.t("dbm.common.reload")).toBe("dbm.common.reload");
    expect(i18n.global.t("dbm.common.reload")).toBe("dbm.common.reload");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('"dbm.common.reload"');
    // The e2e fixture finds late labels by this start of the message (enhanced-baseFixtures.js).
    expect(warn.mock.calls[0][0]).toMatch(/^\[i18n\] /);

    // A label already on screen changes by itself.
    const label = computed(() => i18n.global.t("dbm.common.reload"));
    expect(label.value).toBe("dbm.common.reload");
    await vi.waitFor(() => expect(label.value).toBe("Refresh"));
    await vi.waitFor(() => expect(i18n.global.t("dbm.common.reload")).toBe("Refresh"));
  });

  it("tries the section again after a failed download", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { secrets: _secrets, ...rest } = i18n.global.getLocaleMessage("en-us") as Record<
      string,
      unknown
    >;
    i18n.global.setLocaleMessage("en-us", rest as never);
    const load = vi.spyOn(sectionLoaders, "secrets").mockRejectedValue(new Error("offline"));

    i18n.global.t("secrets.tabSecrets");
    await new Promise((resolve) => setTimeout(resolve));
    i18n.global.t("secrets.tabSecrets");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("warns a developer about a key that no en-US text has", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    i18n.global.t("noSuchSection.typo");
    expect(warn.mock.calls.flat().join()).toContain('"noSuchSection.typo"');
  });

  it("loads nothing when another language misses a key the en-US text already has", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(i18n.global.t("alerts.header", {}, { locale: "de" })).toBe(
      (enMessages as { alerts: { header: string } }).alerts.header,
    );
    expect(warn).not.toHaveBeenCalled();
    expect(loadedLocaleSections.has("alerts")).toBe(false);
  });

  it("does nothing for a key outside the split sections", () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(i18n.global.t("noSuchSection.key")).toBe("noSuchSection.key");
    expect(warn).not.toHaveBeenCalled();
  });
});

// Without it a warm-up waits only for the idle moment, which these tests control.
Reflect.deleteProperty(globalThis, "PerformanceObserver");

describe("warmLocaleSections", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("loads every section chunk only once the browser is idle", async () => {
    let idle: (() => void) | undefined;
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => {
      idle = cb;
      return 1;
    });
    warmLocaleSections();
    expect(loadedLocaleSections.has("alerts")).toBe(false);
    idle!();
    await vi.waitFor(() => expect(loadedLocaleSections.has("alerts")).toBe(true));
    expect(loadedLocaleSections.has("dbm")).toBe(true);
  });

  it("waits for the page's own downloads, although the browser is idle", () => {
    vi.useFakeTimers();
    try {
      const idle = vi.fn();
      vi.stubGlobal("requestIdleCallback", idle);
      vi.stubGlobal(
        "PerformanceObserver",
        class {
          observe() {}
          disconnect() {}
        },
      );
      warmLocaleSections();
      expect(idle).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1000);
      expect(idle).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps at most two section fetches in flight", async () => {
    let inFlight = 0;
    let peak = 0;
    for (const name of Object.keys(sectionLoaders))
      vi.spyOn(sectionLoaders, name).mockImplementation(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight -= 1;
      });
    let idle: (() => void) | undefined;
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => {
      idle = cb;
      return 1;
    });
    warmLocaleSections();
    idle!();
    await vi.waitFor(() =>
      expect(sectionLoaders[Object.keys(sectionLoaders).at(-1)!]).toHaveBeenCalled(),
    );
    expect(peak).toBe(2);
  });

  it("goes on to the next section after one fails to download", async () => {
    vi.stubGlobal("requestIdleCallback", (cb: () => void) => (cb(), 1));
    const loads = Object.keys(sectionLoaders).map((name) =>
      vi.spyOn(sectionLoaders, name).mockRejectedValue(new Error("offline")),
    );
    warmLocaleSections();
    await vi.waitFor(() => loads.forEach((load) => expect(load).toHaveBeenCalledTimes(1)));
  });

  it("starts on a timer in a browser without idle callbacks", () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("requestIdleCallback", undefined);
      const loads = Object.keys(sectionLoaders).map((name) =>
        vi.spyOn(sectionLoaders, name).mockResolvedValue(undefined),
      );
      warmLocaleSections();
      expect(loads.some((load) => load.mock.calls.length)).toBe(false);
      vi.advanceTimersByTime(1500);
      expect(loads.some((load) => load.mock.calls.length)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips the fetch under Save-Data", () => {
    const idle = vi.fn();
    vi.stubGlobal("requestIdleCallback", idle);
    vi.stubGlobal("navigator", { ...navigator, connection: { saveData: true } });
    warmLocaleSections();
    expect(idle).not.toHaveBeenCalled();
  });
});

describe("section registry", () => {
  it("queues a section that loads before the i18n instance and merges it once one exists", async () => {
    vi.resetModules();
    const registry = await import("./sectionRegistry");
    registry.addLocaleSection("demo", { demo: { a: "A" } });
    const merged: unknown[] = [];
    registry.setLocaleSectionSink((messages) => merged.push(messages));
    registry.addLocaleSection("demo2", { demo2: { b: "B" } });
    expect(merged).toEqual([{ demo: { a: "A" } }, { demo2: { b: "B" } }]);
    expect([...registry.loadedLocaleSections]).toEqual(["demo", "demo2"]);
  });
});
