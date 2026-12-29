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

import { tokenize, TokenType } from "@csstools/css-tokenizer";
import type { InjectionKey, Ref } from "vue";

/** Variable types whose values come from a search run as the viewer, not from the panel author. */
export const DATA_VARIABLE_TYPES = ["query_values"];

/** True while the shown dashboard needs every HTML and Markdown panel guarded. */
export const GUARDED_DASHBOARD_KEY: InjectionKey<Ref<boolean>> = Symbol("guardedDashboard");

const SVG_NS = "http://www.w3.org/2000/svg";

const URL_ATTRS = new Set(["src", "poster", "background", "data", "href", "xlink:href"]);

const LINK_TAGS = new Set(["a", "area"]);

const CSS_RESOURCE_FUNCTIONS = new Set(["url", "src", "image-set", "-webkit-image-set", "image"]);

const STYLE_TAG = /<style/i;

// Same-origin routes can fetch or redirect to a URL named in the request.
const SERVER_FETCH_PATH = /(^|\/)(proxy\/|oauth\/authorize(?![\w-]))/i;

/** Mask for `processVariableContent`: data variables print `token`, and each substitution calls `onUse`. */
export type DataVariableMask = { types: string[]; token: string; onUse: () => void };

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

/** False only when no data variable's name occurs in `content`, so no data placeholder can be substituted. */
export const referencesDataVariable = (content: string, variablesData: VariablesData): boolean =>
  (variablesData?.values ?? []).some(
    (variable) =>
      DATA_VARIABLE_TYPES.includes(variable?.type ?? "") &&
      !!variable.name &&
      content.includes(variable.name),
  );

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

/** Without the app’s DNS prefetch policy, a link can resolve a data-derived host before a click. */
export const guardPanelResources = (
  filled: DocumentFragment,
  template: DocumentFragment,
  onRefusedEmbed?: (slot: HTMLElement) => void,
): void => {
  const prefetchOff = document.head.querySelector(
    'meta[http-equiv="x-dns-prefetch-control"][content="off"]',
  );
  const linkHosts = prefetchOff
    ? null
    : new Set(
        Array.from(template.querySelectorAll("a, area")).flatMap((a) =>
          ["href", "xlink:href"].map((name) => hostOf(a.getAttribute(name))),
        ),
      );
  filled.querySelectorAll("*").forEach((el) => guardElement(el, linkHosts, onRefusedEmbed));
};

const guardElement = (
  el: Element,
  linkHosts: Set<string | null> | null,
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
  linkHosts: Set<string | null> | null,
): void => {
  const name = attr.name.toLowerCase();
  if (LINK_TAGS.has(tag) && (name === "href" || name === "xlink:href")) {
    if (!linkHosts) return;
    const url = offOriginUrl(attr.value);
    if (url !== null && !linkHosts.has(new URL(url).host)) el.removeAttribute(attr.name);
  } else if (URL_ATTRS.has(name)) {
    if (offOriginUrl(attr.value) !== null) el.removeAttribute(attr.name);
  } else if (name === "style" || (el.namespaceURI === SVG_NS && attr.value.includes("("))) {
    const guarded = guardCss(attr.value);
    if (guarded !== attr.value) el.setAttribute(attr.name, guarded);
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
    for (let i = 0; i < 3 && target.includes("%"); i++) {
      // A decoded literal percent must not prevent decoding other, nested escapes.
      target = decodeURIComponent(target.replace(/%(?![a-f0-9]{2})/gi, "%25"));
    }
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

export const guardCss = (css: string): string => {
  let out = "";
  let last = 0;
  let importing = false;
  let declarationStart = true;
  let customName = false;
  let customProperty = false;
  const functions: boolean[] = [];
  for (const [type, , start, end, data] of tokenize({ css })) {
    if (type === TokenType.Whitespace || type === TokenType.Comment) continue;
    const boundary =
      type === TokenType.Semicolon || type === TokenType.OpenCurly || type === TokenType.CloseCurly;
    // A custom property can supply a quoted image-set candidate through var().
    if (boundary) customProperty = false;
    else if (customName && type === TokenType.Colon) customProperty = true;
    customName = declarationStart && type === TokenType.Ident && data.value.startsWith("--");
    declarationStart = boundary;

    const inResource = functions.at(-1) ?? false;
    if (type === TokenType.Function || type === TokenType.OpenParen) {
      functions.push(
        inResource ||
          (type === TokenType.Function && CSS_RESOURCE_FUNCTIONS.has(data.value.toLowerCase())),
      );
    } else if (type === TokenType.CloseParen) {
      functions.pop();
    } else if (
      type === TokenType.URL ||
      (type === TokenType.String && (importing || inResource || customProperty))
    ) {
      if (offOriginUrl(data.value) !== null) {
        out += css.slice(last, start) + (type === TokenType.String ? '""' : "url()");
        last = end + 1;
      }
    }
    importing = type === TokenType.AtKeyword && data.value.toLowerCase() === "import";
  }
  return last === 0 ? css : out + css.slice(last);
};
