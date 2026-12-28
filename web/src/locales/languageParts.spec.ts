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

const english = vi.hoisted(() => ({ login: vi.fn(), pageB: vi.fn() }));
vi.mock("virtual:locale-section-loaders", () => ({ default: english }));

const german = vi.hoisted(() => ({ first: vi.fn(), rest: vi.fn() }));
vi.mock("virtual:locale-text-loaders", () => ({
  default: { "de-DE": { first: () => german.first(), rest: () => german.rest() } },
  signInSections: ["login"],
}));

// Fresh modules per test: which text has loaded is module state.
const openApp = async (path: string, sectionsAlreadyHere: string[] = []) => {
  window.history.replaceState(null, "", path);
  vi.spyOn(navigator, "language", "get").mockReturnValue("de-DE");
  vi.resetModules();
  const { addLocaleSection } = await import("@/locales/sectionRegistry");
  for (const section of sectionsAlreadyHere) addLocaleSection(section, {});
  const locales = await import("@/locales");
  const global = locales.default.global as any;
  // What the build appends to a page's lazy import.
  const openPage = (section: string) => {
    addLocaleSection(section, { [section]: { title: "English" } });
    return Promise.resolve("page").then((globalThis as any).__localeTextReady) as Promise<string>;
  };
  return { ...locales, openPage, t: (key: string) => global.t(key) as string };
};

describe("another language's text, in two parts", () => {
  beforeEach(() => {
    german.first.mockReset().mockResolvedValue({ default: { login: { title: "Anmelden" } } });
    german.rest.mockReset().mockResolvedValue({ default: { pageB: { title: "Seite B" } } });
    english.login.mockReset().mockResolvedValue(undefined);
    english.pageB.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it("opens the sign-in page with the first part only", async () => {
    const { loadLocaleMessages, openPage, t } = await openApp("/web/login");
    await loadLocaleMessages("de");
    await openPage("login");
    expect(t("login.title")).toBe("Anmelden");
    expect(german.rest).not.toHaveBeenCalled();
  });

  it("starts both parts at once on any other page, and shows the app before the rest is here", async () => {
    german.rest.mockReturnValue(new Promise(() => {}));
    const { loadLocaleMessages, t } = await openApp("/web/logs");
    const first = loadLocaleMessages("de");
    expect(german.rest).toHaveBeenCalledOnce();
    await first;
    expect(t("login.title")).toBe("Anmelden");
  });

  it("holds a page until the rest has arrived, so it never shows English first", async () => {
    let arrive = (_text: unknown) => {};
    german.rest.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    const { loadLocaleMessages, openPage, t } = await openApp("/web/login");
    await loadLocaleMessages("de");

    // Signing in opens the next page while the address is still the sign-in page's.
    const opened = vi.fn();
    const page = openPage("pageB").then(opened);
    await new Promise((resolve) => setTimeout(resolve));
    expect(opened).not.toHaveBeenCalled();

    arrive({ default: { pageB: { title: "Seite B" } } });
    await page;
    expect(opened).toHaveBeenCalledWith("page");
    expect(t("pageB.title")).toBe("Seite B");
  });

  it("also asks for the rest for a section that loaded before this file did", async () => {
    await openApp("/web/login", ["login"]);
    expect(german.rest).not.toHaveBeenCalled();
    await openApp("/web/login", ["pageB"]);
    expect(german.rest).toHaveBeenCalledOnce();
  });

  it("opens the page in English when the rest fails, and asks again on the next page", async () => {
    german.rest.mockRejectedValueOnce(new Error("offline"));
    const { loadLocaleMessages, openPage, t } = await openApp("/web/logs");
    await loadLocaleMessages("de");
    await expect(openPage("pageA")).resolves.toBe("page");
    await openPage("pageB");
    expect(german.rest).toHaveBeenCalledTimes(2);
    expect(t("pageB.title")).toBe("Seite B");
  });

  it("fetches the rest first once the sign-in page is idle", async () => {
    const order: string[] = [];
    vi.stubGlobal("requestIdleCallback", (run: () => void) => run());
    german.rest.mockImplementation(async () => {
      order.push("rest");
      return { default: { pageB: { title: "Seite B" } } };
    });
    english.pageB.mockImplementation(async () => void order.push("pageB"));
    const { loadLocaleMessages, warmLocaleSections, t } = await openApp("/web/login");
    await loadLocaleMessages("de");
    warmLocaleSections();
    await vi.waitFor(() => expect(order).toEqual(["rest", "pageB"]));
    expect(t("pageB.title")).toBe("Seite B");
  });
});
