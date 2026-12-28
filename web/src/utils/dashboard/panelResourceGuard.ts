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

/** True while the shown dashboard needs every HTML and Markdown panel guarded. */
export const GUARDED_DASHBOARD_KEY: InjectionKey<Ref<boolean>> = Symbol("guardedDashboard");

const SVG_NS = "http://www.w3.org/2000/svg";

const URL_ATTRS = new Set(["src", "poster", "background", "data", "href", "xlink:href"]);

const LINK_TAGS = new Set(["a", "area"]);

const CSS_IDENT_CHAR = /^[A-Za-z0-9_-]$/;

const CSS_HEX = /^[0-9A-Fa-f]$/;

const CSS_NEWLINE = /^[\n\r\f]$/;

const CSS_WHITESPACE = /^[ \t\n\r\f]$/;

const CSS_BLOCK_ENDS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

const CSS_ATTR_NUMBER = /^\(\s*[\w-]+\s+(%|px|r?em|ch|vw|vh|deg|m?s|fr)\s*[,)]/i;

const CSS_ATTR_PLAIN = /^\(\s*[\w-]+\s*[,)]/;

const PERCENT_ASCII = /%([0-7][0-9a-f])/gi;

const STYLE_TAG = /<style/i;

// same-origin routes that fetch or redirect to a URL named in the request
const SERVER_FETCH_PATH = /(^|\/)(proxy\/|oauth\/authorize(?![\w-]))/i;

type CssToken = { start: number; end: number; url: string | null; blank: string };

type VariablesData = { values?: { name?: string; type?: string }[] } | null | undefined;

type DashboardDefinition =
  | {
      variables?: { list?: { type?: string }[] };
      tabs?: { panels?: { type?: string; htmlContent?: string }[] }[];
    }
  | null
  | undefined;

/** Random hex no panel author can predict. */
export const randomHex = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** Records into `usesData` whether `processVariableContent` substituted a data variable, whatever its value. */
export const trackDataUse = (variablesData: VariablesData) => {
  // any scope's entry counts, since precedence may pick a different scope's value
  const dataNames = new Set(
    (variablesData?.values ?? [])
      .filter((variable) => DATA_VARIABLE_TYPES.includes(variable?.type ?? ""))
      .map((variable) => variable.name),
  );
  const use = {
    usesData: false,
    onSubstitute: (name: string) => {
      if (dataNames.has(name)) use.usesData = true;
    },
  };
  return use;
};

/** True when the dashboard defines a data variable, whose value the app shows outside any panel, or any HTML panel has a style block, whose names and rules are page-global. */
export const dashboardGuardsPanels = (dashboard: DashboardDefinition): boolean =>
  (dashboard?.variables?.list ?? []).some((variable) =>
    DATA_VARIABLE_TYPES.includes(variable?.type ?? ""),
  ) ||
  (dashboard?.tabs ?? []).some((tab) =>
    (tab?.panels ?? []).some(
      (panel) => panel?.type === "html" && STYLE_TAG.test(panel?.htmlContent ?? ""),
    ),
  );

/** Drop every off-origin automatic load; links stay, since following one needs a click. */
export const guardPanelResources = (
  filled: DocumentFragment,
  onRefusedEmbed?: (slot: HTMLElement) => void,
): void => {
  filled.querySelectorAll("*").forEach((el) => guardElement(el, onRefusedEmbed));
};

const guardElement = (el: Element, onRefusedEmbed?: (slot: HTMLElement) => void): void => {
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
    guardAttribute(el, tag, attr);
  }
};

const guardAttribute = (el: Element, tag: string, attr: Attr): void => {
  const name = attr.name.toLowerCase();
  if (LINK_TAGS.has(tag) && (name === "href" || name === "xlink:href")) return;
  if (URL_ATTRS.has(name)) {
    if (offOriginUrl(attr.value) !== null) el.removeAttribute(attr.name);
  } else if (name === "style" || (el.namespaceURI === SVG_NS && attr.value.includes("("))) {
    const guarded = guardCss(attr.value);
    if (guarded !== attr.value) el.setAttribute(attr.name, guarded);
  }
};

const offOriginSrcset = (srcset: string | null): boolean =>
  srcset !== null && srcsetUrls(srcset).some((url) => offOriginUrl(url) !== null);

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
  // decodeURIComponent throws on a literal %, which would hide what the rest decodes to
  for (let i = 0; i < 3; i++) {
    target = target.replace(PERCENT_ASCII, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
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

/** Empty every off-origin URL in CSS text, including strings, since @import, image-set() and url() all load from one. */
export const guardCss = (css: string): string => {
  let out = "";
  let last = 0;
  for (const token of findCssUrls(css)) {
    if (token.url !== null && offOriginUrl(token.url) === null) continue;
    out += css.slice(last, token.start) + token.blank;
    last = token.end;
  }
  return last === 0 ? css : out + css.slice(last);
};

// must split tokens exactly as browsers do: one misread token hides every URL after it
const findCssUrls = (css: string): CssToken[] => {
  const tokens: CssToken[] = [];
  const openBlocks: string[] = [];
  let property = "";
  let atDeclarationStart = true;
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    const block = openBlocks[openBlocks.length - 1];
    const inDeclarations = block === undefined || block === "{";
    if (css.startsWith("/*", i)) {
      const end = css.indexOf("*/", i + 2);
      i = end < 0 ? css.length : end + 2;
      continue;
    }
    if (CSS_WHITESPACE.test(ch)) {
      i++;
      continue;
    }
    const startsDeclaration = atDeclarationStart;
    atDeclarationStart = false;
    if (ch === '"' || ch === "'") {
      const str = readCssString(css, i);
      // an attribute selector and a bare content string never load
      const isText = block === "[" || (inDeclarations && property === "content");
      if (!isText) tokens.push({ start: i, end: str.end, url: str.value, blank: '""' });
      i = str.end;
    } else if (css.startsWith("<!--", i)) {
      i += 4;
    } else if (ch === "#" || ch === "@") {
      i = readCssIdent(css, i + 1).end;
    } else if (isIdentChar(ch) || ch === "\\") {
      const ident = readCssIdent(css, i);
      const name = ident.name.toLowerCase();
      const url =
        name === "url" && css[ident.end] === "(" ? readUnquotedUrl(css, ident.end + 1) : null;
      if (url) tokens.push({ start: i, end: url.end, url: url.value, blank: "url()" });
      if (name === "attr" && css[ident.end] === "(") {
        const args = css.slice(ident.end);
        const isBareContent = inDeclarations && property === "content";
        // any other form can turn an attribute's text into an image URL this scan never sees
        const isSafe = CSS_ATTR_NUMBER.test(args) || (isBareContent && CSS_ATTR_PLAIN.test(args));
        if (!isSafe) tokens.push({ start: i, end: ident.end, url: null, blank: "blocked-attr" });
      }
      if (startsDeclaration && css[ident.end] === ":") property = name;
      i = Math.max(url?.end ?? ident.end, i + 1);
    } else {
      if (ch in CSS_BLOCK_ENDS) openBlocks.push(ch);
      else if (block !== undefined && ch === CSS_BLOCK_ENDS[block]) openBlocks.pop();
      if (ch === "{" || ch === "}" || (ch === ";" && inDeclarations)) {
        property = "";
        atDeclarationStart = true;
      }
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
