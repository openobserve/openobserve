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

import { ref, watch } from "vue";
import { createI18n } from "vue-i18n"; // import from runtime only
import { getLanguage } from "../utils/cookies";
import { setBadgeTranslator } from "@/lib/core/Badge/badgeI18n";

// Only the fallback locale (en-us) is bundled into the main chunk. Every other
// language is code-split and loaded on demand via loadLocaleMessages() so we
// don't ship every locale file to every user on first load.
// The other en-US keys load in section chunks with the modules that name them (scripts/localeSplitPlugin.ts).
import enLocale from "./languages/en-US.json?split";
import sectionLoaders from "virtual:locale-section-loaders";
import languageLoaders, { signInSections } from "virtual:locale-text-loaders";
import { loadedLocaleSections, setLocaleSectionSink } from "./sectionRegistry";

// Maps an i18n locale code to its source file name (without extension).
// Exported so tests can assert it stays in sync with the files on disk — an
// unmapped file ships as a chunk nothing can load, and a mapping with no file
// silently falls back to en-us.
export const localeFileMap: Record<string, string> = {
  "en-us": "en-US",
  ar: "ar-SA",
  "zh-cn": "zh-CN",
  "tr-turk": "tr-TR",
  de: "de-DE",
  es: "es-ES",
  fr: "fr-FR",
  it: "it-IT",
  ja: "ja-JP",
  ko: "ko-KR",
  nl: "nl-NL",
  pt: "pt-PT",
  "zh-tw": "zh-TW",
  ru: "ru-RU",
  pl: "pl-PL",
  vi: "vi-VN",
  th: "th-TH",
};

const RTL_LOCALES = new Set(["ar"]);

export const isRtlLocale = (locale: string): boolean => RTL_LOCALES.has(locale);

export const applyDocumentLocale = (locale: string): void => {
  if (typeof document === "undefined") return;
  document.documentElement.lang = localeFileMap[locale] ?? "en-US";
  document.documentElement.dir = isRtlLocale(locale) ? "rtl" : "ltr";
};

export const getLocale = () => {
  const cookieLanguage = getLanguage();
  if (cookieLanguage) {
    return cookieLanguage;
  }
  const language = navigator.language.toLowerCase();
  const locales = Object.keys(localeFileMap);
  for (const locale of locales) {
    if (language === locale || language.startsWith(`${locale}-`)) {
      return locale;
    }
  }

  // Default language is English
  return "en-us";
};

const requestedSections = new Set<string>();

// Backstop for a key no source file names as a literal: fetch its en-US section; rendered text updates on merge.
const loadLateSection = (key: string): void => {
  const section = key.slice(0, key.indexOf("."));
  const load = sectionLoaders[section];
  if (!load || loadedLocaleSections.has(section) || requestedSections.has(section)) return;
  requestedSections.add(section);
  console.error(
    `[i18n] "${key}" was used before its en-US text loaded; loading section "${section}".`,
  );
  load().catch(() => requestedSections.delete(section));
};

const i18n = createI18n({
  locale: getLocale(),
  fallbackLocale: "en-us",
  messages: {
    "en-us": {
      ...enLocale,
    },
  },
  // Called for every locale the lookup misses (e.g. "de" for a key de lacks); only an en-us miss needs a load.
  missing: (_locale: string, key: string) => {
    if (i18n.global.te(key as never, "en-us")) return;
    // This hook replaces vue-i18n's own warning, so a wrong key needs one here.
    if (import.meta.env.DEV) console.warn(`[i18n] no en-US text for "${key}"`);
    loadLateSection(key);
  },
});

/** Fetches all other text when the first screen is idle, so a menu click does not wait for it. */
export const warmLocaleSections = (): void => {
  if (navigator.connection?.saveData) return;
  const queue = [() => loadRestOfLanguage(activeLocale()), ...Object.values(sectionLoaders)];
  // Two at a time, so the fetches leave most connections to the page that is still loading.
  const next = (): Promise<void> => {
    const load = queue.shift();
    return load ? load().then(next, next) : Promise.resolve();
  };
  const run = () => {
    void next();
    void next();
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(run, { timeout: 3000 });
  else setTimeout(run, 1500);
};

// Wire the badge registry's i18n resolver (OTag labelKey → translated text)
// without coupling the low-level OTag component to this module graph.
setBadgeTranslator((key: string) => i18n.global.t(key as never));

const activeLocale = (): string => {
  const active: unknown = i18n.global.locale;
  return String(
    typeof active === "string" ? active : (active as { value?: unknown } | null)?.value,
  );
};

/** BCP 47 tag of the active UI language, for Intl date formatting outside a component. */
export const getIntlLocale = (): string => localeFileMap[activeLocale()] ?? "en-US";

const restLoads = new Map<string, Promise<void>>();

/** Fetches what a language's first part leaves out. Never rejects: a page without it shows English. */
const loadRestOfLanguage = (locale: string): Promise<void> => {
  const load = languageLoaders[localeFileMap[locale]]?.rest;
  if (!load) return Promise.resolve();
  let pending = restLoads.get(locale);
  if (!pending) {
    pending = load().then(
      (text) => i18n.global.mergeLocaleMessage(locale, text.default as never),
      () => void restLoads.delete(locale),
    );
    restLoads.set(locale, pending);
  }
  return pending;
};

// The build appends this to every lazy import of app code (scripts/localeSplitPlugin.ts).
(globalThis as { __localeTextReady?: <T>(page: T) => Promise<T> }).__localeTextReady = async (
  page,
) => {
  await Promise.all(restLoads.values());
  return page;
};

setLocaleSectionSink((messages, section) => {
  i18n.global.mergeLocaleMessage("en-us", messages as never);
  // The first page after the sign-in page asks for the rest here, before it can show.
  if (!signInSections.includes(section)) void loadRestOfLanguage(activeLocale());
});

type LocaleMessageSchema = Parameters<typeof i18n.global.setLocaleMessage>[1];

/**
 * Loads and registers a locale's text for the first screen. No-op when the locale is already
 * loaded (e.g. the bundled en-us fallback) or unknown (the fallback then handles missing keys).
 */
export const loadLocaleMessages = async (locale: string): Promise<void> => {
  const availableLocales: readonly string[] = i18n.global.availableLocales;
  if (availableLocales.includes(locale)) {
    return;
  }
  const load = languageLoaders[localeFileMap[locale]]?.first;
  if (!load) {
    return;
  }
  // Only the sign-in page can do without the rest, so any other page starts it now.
  if (!/\/login\/?$/.test(window.location.pathname)) void loadRestOfLanguage(locale);
  const text = await load();
  // Merge, not set: a Security load may have merged its namespace into this locale first.
  i18n.global.mergeLocaleMessage(locale, text.default as never);
};

// The `siem` namespace ships as its own chunk per locale so the entry does not carry it.
const securityLoaders = import.meta.glob<{ default: LocaleMessageSchema }>(
  "./languages/security/*.json",
);
const securityLoads = new Map<string, Promise<void>>();
let securityRequested = false;

/** Bumped after each Security merge, so a computed that resolves `siem.*` outside render re-runs. */
export const securityMessagesRevision = ref(0);

const loadSecurityLocale = (locale: string): Promise<void> => {
  const cached = securityLoads.get(locale);
  if (cached) return cached;
  const file = localeFileMap[locale];
  const loader = file && securityLoaders[`./languages/security/${file}.json`];
  if (!loader) return Promise.resolve();
  // The base locale goes first: merging into an unloaded locale would make loadLocaleMessages skip it.
  const pending = loadLocaleMessages(locale)
    .then(loader)
    .then((messages) => {
      i18n.global.mergeLocaleMessage(locale, messages.default);
      securityMessagesRevision.value += 1;
    })
    .catch((error: unknown) => {
      securityLoads.delete(locale);
      throw error;
    });
  securityLoads.set(locale, pending);
  return pending;
};

/** Loads the Security (`siem.*`) messages for the locale and the en-us fallback; cached per locale. */
export const loadSecurityMessages = async (locale: string = activeLocale()): Promise<void> => {
  securityRequested = true;
  await Promise.all([loadSecurityLocale("en-us"), loadSecurityLocale(locale)]);
};

watch(activeLocale, (locale) => {
  if (securityRequested) loadSecurityMessages(locale).catch(() => {});
});

export default i18n;
