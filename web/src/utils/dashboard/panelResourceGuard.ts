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

import type { InjectionKey, Ref } from "vue";

/** Variable types whose values come from a search run as the viewer, not from the panel author. */
export const DATA_VARIABLE_TYPES = ["query_values"];

/** True while any HTML or Markdown panel of the shown dashboard can print a data variable. */
export const DATA_DASHBOARD_KEY: InjectionKey<Ref<boolean>> = Symbol("dataDashboard");

const SVG_NS = "http://www.w3.org/2000/svg";

const URL_ATTRS = new Set(["src", "poster", "background", "data", "href", "xlink:href"]);

const LINK_TAGS = new Set(["a", "area"]);

const CSS_IDENT_CHAR = /^[A-Za-z0-9_-]$/;

const CSS_HEX = /^[0-9A-Fa-f]$/;

const CSS_NEWLINE = /^[\n\r\f]$/;

const CSS_WHITESPACE = /^[ \t\n\r\f]$/;

// same-origin routes that fetch or redirect to a URL named in the request
const SERVER_FETCH_PATH = /(^|\/)(proxy\/|oauth\/authorize(?![\w-]))/i;

/** Mask for `processVariableContent`: data variables print `token`, and each substitution calls `onUse`. */
export type DataVariableMask = { types: string[]; token: string; onUse: () => void };

type CssToken = { start: number; end: number; value: string; quoted: boolean };

type VariablesData = { values?: { name?: string; type?: string }[] } | null | undefined;

type DashboardPanel = { type?: string; htmlContent?: string; markdownContent?: string };

type DashboardDefinition =
  | {
      variables?: { list?: { name?: string; type?: string }[] };
      tabs?: { panels?: DashboardPanel[] }[];
    }
  | null
  | undefined;

/** Random hex no panel author can predict. */
export const randomHex = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** False only when no data variable's name occurs in `content`, so no data placeholder can be substituted. */
export const referencesDataVariable = (content: string, variablesData: VariablesData): boolean =>
  (variablesData?.values ?? []).some(
    (variable) =>
      DATA_VARIABLE_TYPES.includes(variable?.type ?? "") &&
      !!variable.name &&
      content.includes(variable.name),
  );

/** Panel CSS such as @font-face is page-wide, so once one panel can print a data value every panel of the dashboard is guarded. */
export const dashboardShowsDataValues = (dashboard: DashboardDefinition): boolean => {
  const variables = { values: dashboard?.variables?.list };
  return (dashboard?.tabs ?? []).some((tab) =>
    (tab?.panels ?? []).some((panel) => referencesDataVariable(panelText(panel), variables)),
  );
};

/** Runs `fill` with data variables masked by a token random per call, so no real value can equal it; `usesData` is true once any data placeholder was substituted, whatever its value. */
export const fillMasked = (
  fill: (mask: DataVariableMask) => string | undefined,
): { masked: string; usesData: boolean } => {
  let usesData = false;
  const masked = fill({
    types: DATA_VARIABLE_TYPES,
    token: `o2qv${randomHex()}`,
    onUse: () => {
      usesData = true;
    },
  });
  return { masked: masked ?? "", usesData };
};

/** For a panel that uses a data variable: drop every off-origin automatic load, and every off-origin link whose host is not in `template` (the panel with data variables masked). */
export const guardPanelResources = (
  filled: DocumentFragment,
  template: DocumentFragment,
  onRefusedEmbed?: (slot: HTMLElement) => void,
): void => {
  const linkHosts = new Set(
    Array.from(template.querySelectorAll("a, area")).flatMap((a) =>
      ["href", "xlink:href"].map((name) => hostOf(a.getAttribute(name))),
    ),
  );
  filled.querySelectorAll("*").forEach((el) => guardElement(el, linkHosts, onRefusedEmbed));
};

const panelText = (panel: DashboardPanel | null | undefined): string => {
  if (panel?.type === "html") return panel.htmlContent ?? "";
  return panel?.type === "markdown" ? (panel.markdownContent ?? "") : "";
};

const guardElement = (
  el: Element,
  linkHosts: Set<string | null>,
  onRefusedEmbed?: (slot: HTMLElement) => void,
): void => {
  const tag = el.localName.toLowerCase();
  if (tag === "iframe" && offOriginUrl(el.getAttribute("src") ?? "") !== null) {
    const slot = el.ownerDocument.createElement("div");
    el.replaceWith(slot);
    onRefusedEmbed?.(slot);
    return;
  }
  el.removeAttribute("loading");
  el.removeAttribute("ping");
  if (offOriginSrcset(el.getAttribute("srcset"))) {
    el.removeAttribute("srcset");
    el.removeAttribute("sizes");
  }
  if (tag === "style") {
    const css = el.textContent ?? "";
    const guarded = guardCss(css);
    if (guarded !== css) el.textContent = guarded;
  }
  for (const attr of Array.from(el.attributes)) {
    guardAttribute(el, tag, attr, linkHosts);
  }
};

const guardAttribute = (
  el: Element,
  tag: string,
  attr: Attr,
  linkHosts: Set<string | null>,
): void => {
  const name = attr.name.toLowerCase();
  if (LINK_TAGS.has(tag) && (name === "href" || name === "xlink:href")) {
    // a click is needed to follow a link, but the browser may resolve its host ahead of time
    const url = offOriginUrl(attr.value);
    if (url !== null && !linkHosts.has(new URL(url).host)) el.removeAttribute(attr.name);
  } else if (name === "style" || (el.namespaceURI === SVG_NS && attr.value.includes("("))) {
    const guarded = guardCss(attr.value);
    if (guarded !== attr.value) el.setAttribute(attr.name, guarded);
  } else if (URL_ATTRS.has(name) && offOriginUrl(attr.value) !== null) {
    el.removeAttribute(attr.name);
  }
};

const offOriginSrcset = (srcset: string | null): boolean =>
  srcset !== null && srcsetUrls(srcset).some((url) => offOriginUrl(url) !== null);

const hostOf = (raw: string | null): string | null => {
  try {
    return raw === null ? null : new URL(raw.trim(), document.baseURI).host;
  } catch {
    return null;
  }
};

const offOriginUrl = (raw: string): string | null => {
  try {
    const url = new URL(raw.trim(), document.baseURI);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin !== window.location.origin || reachesOtherHost(url) ? url.href : null;
  } catch {
    return null;
  }
};

const reachesOtherHost = (url: URL): boolean => {
  let target = url.pathname + url.search;
  try {
    for (let i = 0; i < 3; i++) target = decodeURIComponent(target);
  } catch {
    return true;
  }
  return SERVER_FETCH_PATH.test(target) || target.includes("://");
};

// candidate URLs as the browser parses them, plus every comma/space-split piece so no parse mismatch slips through
const srcsetUrls = (srcset: string): string[] => {
  const urls = srcset.split(/[\s,]+/).filter(Boolean);
  let i = 0;
  while (i < srcset.length) {
    while (i < srcset.length && /[\s,]/.test(srcset[i])) i++;
    const start = i;
    while (i < srcset.length && !/\s/.test(srcset[i])) i++;
    const url = srcset.slice(start, i);
    if (url) urls.push(url.replace(/,+$/, ""));
    if (url.endsWith(",")) continue;
    let depth = 0;
    while (i < srcset.length && (srcset[i] !== "," || depth > 0)) {
      if (srcset[i] === "(") depth++;
      else if (srcset[i] === ")") depth--;
      i++;
    }
  }
  return urls;
};

// every CSS string counts as a URL, since @import, image-set() and url() all load from one
const guardCss = (css: string): string => {
  let out = "";
  let last = 0;
  for (const token of findCssUrls(css)) {
    if (offOriginUrl(token.value) === null) continue;
    out += css.slice(last, token.start) + (token.quoted ? '""' : "url()");
    last = token.end;
  }
  return last === 0 ? css : out + css.slice(last);
};

const findCssUrls = (css: string): CssToken[] => {
  const tokens: CssToken[] = [];
  let i = 0;
  while (i < css.length) {
    if (css.startsWith("/*", i)) {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? css.length : end + 2;
    } else if (css[i] === '"' || css[i] === "'") {
      const str = readCssString(css, i);
      tokens.push({ start: i, end: str.end, value: str.value, quoted: true });
      i = str.end;
    } else if (isIdentChar(css[i]) || css[i] === "\\") {
      const ident = readCssIdent(css, i);
      const url =
        ident.name.toLowerCase() === "url" && css[ident.end] === "("
          ? readUnquotedUrl(css, ident.end + 1)
          : null;
      if (url) tokens.push({ start: i, end: url.end, value: url.value, quoted: false });
      i = Math.max(url?.end ?? ident.end, i + 1);
    } else {
      i++;
    }
  }
  return tokens;
};

const isIdentChar = (ch: string): boolean => CSS_IDENT_CHAR.test(ch) || ch.charCodeAt(0) > 0x7f;

const readCssEscape = (css: string, start: number): { char: string; end: number } => {
  let i = start + 1;
  if (i >= css.length) return { char: "�", end: i };
  if (!CSS_HEX.test(css[i])) return { char: css[i], end: i + 1 };
  let hex = "";
  while (i < css.length && hex.length < 6 && CSS_HEX.test(css[i])) hex += css[i++];
  if (css.startsWith("\r\n", i)) i += 2;
  else if (CSS_WHITESPACE.test(css[i] ?? "")) i++;
  const code = parseInt(hex, 16);
  const valid = code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
  return { char: valid ? String.fromCodePoint(code) : "�", end: i };
};

const readCssString = (css: string, start: number): { value: string; end: number } => {
  const quote = css[start];
  let value = "";
  let i = start + 1;
  while (i < css.length && css[i] !== quote && !CSS_NEWLINE.test(css[i])) {
    if (css[i] !== "\\") {
      value += css[i++];
    } else if (CSS_NEWLINE.test(css[i + 1] ?? "")) {
      i += css.startsWith("\r\n", i + 1) ? 3 : 2;
    } else {
      const esc = readCssEscape(css, i);
      value += esc.char;
      i = esc.end;
    }
  }
  return { value, end: css[i] === quote ? i + 1 : i };
};

const readCssIdent = (css: string, start: number): { name: string; end: number } => {
  let name = "";
  let i = start;
  while (i < css.length) {
    if (isIdentChar(css[i])) {
      name += css[i++];
    } else if (css[i] === "\\" && !CSS_NEWLINE.test(css[i + 1] ?? "\n")) {
      const esc = readCssEscape(css, i);
      name += esc.char;
      i = esc.end;
    } else {
      break;
    }
  }
  return { name, end: i };
};

// a quoted argument makes url( an ordinary function, whose string the main scan already reads
const readUnquotedUrl = (css: string, start: number): { value: string; end: number } | null => {
  let i = start;
  while (CSS_WHITESPACE.test(css[i] ?? "")) i++;
  if (i >= css.length || css[i] === '"' || css[i] === "'") return null;
  let value = "";
  while (i < css.length && css[i] !== ")") {
    if (css[i] === "\\" && !CSS_NEWLINE.test(css[i + 1] ?? "\n")) {
      const esc = readCssEscape(css, i);
      value += esc.char;
      i = esc.end;
    } else {
      value += css[i++];
    }
  }
  return { value: value.trim(), end: Math.min(i + 1, css.length) };
};
