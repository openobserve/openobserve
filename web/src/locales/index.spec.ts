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

import { describe, it, expect, vi, beforeEach } from "vitest";
import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getLanguage } from "@/utils/cookies";

vi.mock("@/utils/cookies", () => ({
  getLanguage: vi.fn(),
  setLanguage: vi.fn(),
}));

import {
  getNumberLocale,
  APP_LOCALE_TO_BCP47,
  NUMBER_LOCALE_TAGS,
  localeFromUnit,
  resolveNumberLocale,
  toLocaleUnit,
  toSupportedNumberLocale,
} from "@/locales/numberFormat";
import i18n, {
  applyDocumentLocale,
  getLocale,
  isRtlLocale,
  loadLazyLocaleBlocks,
  loadLocaleMessages,
  localeFileMap,
} from "@/locales";
import enMessages from "@/locales/languages/en-US.json";
import enSecurityMessages from "@/locales/languages/security/en-US.json";
import entryMessages from "@/locales/languages/en-US.json?split";
import sectionLoaders from "virtual:locale-section-loaders";

const withNavigatorLanguage = (language: string, assertion: () => void) => {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, "language");
  Object.defineProperty(navigator, "language", { value: language, configurable: true });
  try {
    assertion();
  } finally {
    if (descriptor) {
      Object.defineProperty(navigator, "language", descriptor);
    } else {
      Reflect.deleteProperty(navigator, "language");
    }
  }
};

describe("locale registry stays in sync", () => {
  // locales/index.ts code-splits via import.meta.glob("./languages/*.json"), so
  // the files on disk decide what gets built. Nothing else enforces that the
  // registries agree, and every way they can drift fails silently:
  //   - file with no localeFileMap entry -> chunk built that nothing can load
  //     (hi.json sat unreachable this way for ~2 years)
  //   - localeFileMap entry with no file -> loadLocaleMessages() no-ops and the
  //     UI quietly renders English
  //   - localeFileMap entry missing from APP_LOCALE_TO_BCP47 -> numbers format
  //     as en-US while the rest of the UI is translated
  const languagesDir = resolve(dirname(fileURLToPath(import.meta.url)), "languages");

  it("has exactly one localeFileMap entry per language file on disk", () => {
    const onDisk = readdirSync(languagesDir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    const mapped = Object.values(localeFileMap)
      .map((f) => `${f}.json`)
      .sort();
    expect(onDisk).toEqual(mapped);
  });

  it("has a Security namespace file for every locale it can load", () => {
    const onDisk = readdirSync(resolve(languagesDir, "security"))
      .filter((f) => f.endsWith(".json"))
      .sort();
    const mapped = Object.values(localeFileMap)
      .map((f) => `${f}.json`)
      .sort();
    expect(onDisk).toEqual(mapped);
  });

  it("formats numbers for every locale it can load", () => {
    expect(Object.keys(APP_LOCALE_TO_BCP47).sort()).toEqual(Object.keys(localeFileMap).sort());
  });

  it("restores every en-US message once the blocks left out of the entry load", async () => {
    expect(entryMessages).not.toHaveProperty("serviceVersions");
    expect(entryMessages).not.toHaveProperty("autoresolve");
    expect(entryMessages).not.toHaveProperty("starterPacks");
    expect(entryMessages).not.toHaveProperty("aiToolset");
    expect(entryMessages).not.toHaveProperty("aiMemory");
    expect(entryMessages).not.toHaveProperty("alertCalibration");
    expect(entryMessages).not.toHaveProperty("statusPages");
    expect(entryMessages).not.toHaveProperty("slackApp");
    expect(entryMessages).not.toHaveProperty("deviceSources");
    expect(entryMessages).not.toHaveProperty("cicdSources");
    expect(entryMessages).not.toHaveProperty("dbmSources");
    expect(entryMessages).not.toHaveProperty("correlation");
    expect(entryMessages).not.toHaveProperty("telemetryAdvisor");
    expect(entryMessages).not.toHaveProperty("secrets");
    expect(entryMessages).not.toHaveProperty("alerts");
    expect(entryMessages).not.toHaveProperty("alertStarter");
    // setupTests merges the whole file, so start again from what the entry ships.
    i18n.global.setLocaleMessage("en-us", structuredClone(entryMessages) as never);
    expect(i18n.global.getLocaleMessage("en-us")).not.toEqual(enMessages);
    await loadLazyLocaleBlocks();
    for (const load of Object.values(sectionLoaders)) await load!();
    expect(i18n.global.getLocaleMessage("en-us")).toEqual(enMessages);
    i18n.global.mergeLocaleMessage("en-us", enSecurityMessages);
  });
});

describe("getNumberLocale (locale format unit)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("maps app language codes to valid BCP-47 tags", () => {
    const cases: Array<[string, string]> = [
      ["en-us", "en-US"],
      ["ar", "ar-SA-u-nu-latn"],
      ["tr-turk", "tr-TR"],
      ["zh-cn", "zh-CN"],
      ["zh-tw", "zh-TW"],
      ["fr", "fr-FR"],
      ["es", "es-ES"],
      ["de", "de-DE"],
      ["it", "it-IT"],
      ["ja", "ja-JP"],
      ["ko", "ko-KR"],
      ["nl", "nl-NL"],
      ["pt", "pt-PT"],
    ];
    for (const [appCode, bcp47] of cases) {
      (getLanguage as any).mockReturnValue(appCode);
      expect(getNumberLocale()).toBe(bcp47);
    }
  });

  it("falls back to en-US for an unmapped language", () => {
    (getLanguage as any).mockReturnValue("xx-unknown");
    expect(getNumberLocale()).toBe("en-US");
  });

  it("produces Intl-formatted separators per locale", () => {
    (getLanguage as any).mockReturnValue("de");
    const de = new Intl.NumberFormat(getNumberLocale(), {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(1234567.89);
    expect(de).toBe("1.234.567,89");

    (getLanguage as any).mockReturnValue("en-us");
    const en = new Intl.NumberFormat(getNumberLocale(), {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(1234567.89);
    expect(en).toBe("1,234,567.89");
  });

  it("keeps Western digits for the Arabic UI", () => {
    (getLanguage as any).mockReturnValue("ar");
    const ar = new Intl.NumberFormat(getNumberLocale(), { useGrouping: false }).format(1234567890);

    expect(ar).toBe("1234567890");
  });
});

describe("panel-chosen number locale", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getLanguage as any).mockReturnValue("de");
  });

  it("canonicalizes supported tags", () => {
    expect(toSupportedNumberLocale("cs-cz")).toBe("cs-CZ");
    expect(toSupportedNumberLocale("  hi-IN ")).toBe("hi-IN");
  });

  it.each([null, undefined, "", "   ", "xx-ZZ", "not a locale!!"])("rejects %j", (tag) => {
    expect(toSupportedNumberLocale(tag)).toBeNull();
  });

  it("accepts every offered locale", () => {
    for (const tag of NUMBER_LOCALE_TAGS) {
      expect(toSupportedNumberLocale(tag)).toBe(tag);
    }
  });

  it("uses a supported chosen locale over the UI language", () => {
    expect(resolveNumberLocale("cs-CZ")).toBe("cs-CZ");
  });

  it.each([null, undefined, "", "xx-ZZ"])("treats %j as Auto (UI language)", (tag) => {
    expect(resolveNumberLocale(tag)).toBe("de-DE");
  });

  it("offers every UI-language locale plus locales with no UI translation", () => {
    for (const tag of Object.values(APP_LOCALE_TO_BCP47)) {
      expect(NUMBER_LOCALE_TAGS).toContain(tag);
    }
    expect(NUMBER_LOCALE_TAGS).toEqual(expect.arrayContaining(["cs-CZ", "hi-IN"]));
    expect(new Set(NUMBER_LOCALE_TAGS).size).toBe(NUMBER_LOCALE_TAGS.length);
  });

  it("round-trips a locale through a pinned unit value", () => {
    expect(toLocaleUnit("cs-CZ")).toBe("locale:cs-CZ");
    expect(localeFromUnit(toLocaleUnit("ar-SA-u-nu-latn"))).toBe("ar-SA-u-nu-latn");
  });

  it.each(["locale", "bytes", "custom", "", null, undefined])(
    "finds no pinned locale in the unit %j",
    (unit) => {
      expect(localeFromUnit(unit)).toBeNull();
    },
  );
});

describe("navigator language detection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (getLanguage as any).mockReturnValue(undefined);
  });

  it.each([
    ["de-DE", "de"],
    ["fr-IT", "fr"],
    ["zh-TW", "zh-tw"],
    ["ar-SA", "ar"],
    ["ar-EG", "ar"],
    ["en-DE", "en-us"],
    ["en-IT", "en-us"],
  ])("resolves %s to %s", (language, expected) => {
    withNavigatorLanguage(language, () => expect(getLocale()).toBe(expected));
  });

  it.each([
    ["de-DE", "de-DE"],
    ["fr-IT", "fr-FR"],
    ["en-DE", "en-US"],
    ["en-IT", "en-US"],
  ])("formats %s with %s", (language, expected) => {
    withNavigatorLanguage(language, () => expect(getNumberLocale()).toBe(expected));
  });
});

describe("document locale", () => {
  it("identifies only registered RTL locales", () => {
    expect(isRtlLocale("ar")).toBe(true);
    expect(isRtlLocale("en-us")).toBe(false);
  });

  it.each([
    ["ar", "ar-SA", "rtl"],
    ["fr", "fr-FR", "ltr"],
    ["unknown", "en-US", "ltr"],
  ])("applies %s to the document", (locale, language, direction) => {
    applyDocumentLocale(locale);
    expect(document.documentElement.lang).toBe(language);
    expect(document.documentElement.dir).toBe(direction);
  });
});

describe("untranslated keys fall back to en-US", () => {
  it("shows English for a filterBar key the locale file lacks and keeps its translated ones", async () => {
    await loadLocaleMessages("de");
    // The translation bot fills every key in time, so the test removes one to model a key not yet translated.
    const loaded = i18n.global.getLocaleMessage("de") as any;
    const filterBar = { ...loaded.filterBar };
    delete filterBar.addFilter;
    i18n.global.setLocaleMessage("de", { ...loaded, filterBar });
    try {
      const t = (key: string, params?: Record<string, unknown>) =>
        (i18n.global as any).t(key, params ?? {}, { locale: "de" });
      expect(t("filterBar.addFilter")).toBe("Add filter");
      expect(t("filterBar.validation.regexLength", { max: 5 })).toBe(
        "Verwenden Sie für das Muster höchstens 5 Zeichen.",
      );
    } finally {
      i18n.global.setLocaleMessage("de", loaded);
    }
  });
});

describe("brand names", () => {
  it("resolve as links in a lazily loaded locale, inside params and plurals", async () => {
    await loadLocaleMessages("de");
    const global = i18n.global as any;
    expect(global.getLocaleMessage("de")).not.toHaveProperty("brand");
    global.mergeLocaleMessage("de", {
      brandProbe:
        "@:{'brand.autobot'} hat {count} Zeile. | @:{'brand.autobot'} hat {count} Zeilen.",
    });
    expect(global.t("brandProbe", { count: 3 }, { locale: "de", plural: 3 })).toBe(
      `${enMessages.brand.autobot} hat 3 Zeilen.`,
    );
  });
});
