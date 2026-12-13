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

/** Variable types whose values come from a search run as the viewer, not from the panel author. */
export const DATA_VARIABLE_TYPES = ["query_values"];

const URL_ATTRS = new Set(["src", "poster", "background", "data", "action", "formaction"]);

const HREF_ATTRS = new Set(["href", "xlink:href"]);

const LINK_TAGS = new Set(["a", "area"]);

const CSS_IDENT_CHAR = /^[A-Za-z0-9_-]$/;

const CSS_HEX = /^[0-9A-Fa-f]$/;

const CSS_NEWLINE = /^[\n\r\f]$/;

const CSS_WHITESPACE = /^[ \t\n\r\f]$/;

type CssToken = { start: number; end: number; value: string; quoted: boolean };

type Twin = Element | null;

/** Drop each off-origin load in `filled` whose element differs from its twin at the same position in `template`, the panel with data variables unfilled; a refused iframe becomes an empty slot for `onRefusedEmbed`. */
export const guardPanelResources = (
  filled: DocumentFragment,
  template: Node,
  onRefusedEmbed?: (slot: HTMLElement) => void,
): void => {
  const { pairs, differs } = pairByPosition(filled, template);
  if (differs) {
    // author selectors can match a shown value, which makes CSS loads and frame layout depend on it
    const cssMatchesData = filled.querySelector("style") !== null;
    pairs.forEach((twin, el) => guardElement(el, twin, cssMatchesData, onRefusedEmbed));
    // lazy loading starts when layout, which a shown value can move, reaches the element
    filled.querySelectorAll("[loading]").forEach((el) => el.removeAttribute("loading"));
  }
  // ping sends a request on click to a target the user never sees
  filled.querySelectorAll("[ping]").forEach((el) => el.removeAttribute("ping"));
};

// a value that changed the markup shape leaves every element below the change without a twin
const pairByPosition = (
  filled: Node,
  template: Node,
): { pairs: Map<Element, Twin>; differs: boolean } => {
  const pairs = new Map<Element, Twin>();
  let differs = false;
  const pending: [Node, Node | null][] = [[filled, template]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [parent, twinParent] = next;
    const nodes = Array.from(parent.childNodes);
    const twins = twinParent ? Array.from(twinParent.childNodes) : [];
    const aligned =
      twins.length === nodes.length && nodes.every((node, i) => sameShape(node, twins[i]));
    differs ||= !aligned;
    nodes.forEach((node, i) => {
      const twin = aligned ? twins[i] : null;
      if (isElement(node)) {
        const twinElement = twin !== null && isElement(twin) ? twin : null;
        pairs.set(node, twinElement);
        differs ||= !sameAttributes(node, twinElement);
      } else {
        differs ||= twin?.nodeValue !== node.nodeValue;
      }
      pending.push([node, twin]);
    });
  }
  return { pairs, differs };
};

const isElement = (node: Node): node is Element => node.nodeType === Node.ELEMENT_NODE;

const sameShape = (a: Node, b: Node): boolean =>
  a.nodeType === b.nodeType &&
  (!isElement(a) ||
    (isElement(b) && a.localName === b.localName && a.namespaceURI === b.namespaceURI));

const sameAttributes = (el: Element, twin: Twin): boolean =>
  twin !== null &&
  el.attributes.length === twin.attributes.length &&
  Array.from(el.attributes).every(
    (attr) => twin.getAttributeNS(attr.namespaceURI, attr.localName) === attr.value,
  );

const guardElement = (
  el: Element,
  twin: Twin,
  cssMatchesData: boolean,
  onRefusedEmbed?: (slot: HTMLElement) => void,
): void => {
  const refuseUrls = !sameAttributes(el, twin);
  const refuseCss = refuseUrls || cssMatchesData;
  let refused = false;
  for (const attr of Array.from(el.attributes)) {
    const name = attr.name.toLowerCase();
    if (LINK_TAGS.has(el.localName) && HREF_ATTRS.has(name)) {
      guardLinkHost(el, attr.name, attr.value, twin);
    } else {
      refused = guardAttribute(el, name, attr.value, refuseUrls, refuseCss) || refused;
    }
  }
  if (el.localName === "style" && cssMatchesData) {
    const css = el.textContent ?? "";
    const guarded = guardCss(css);
    if (guarded !== css) el.textContent = guarded;
  }
  const framesOffOrigin = offOriginUrl(el.getAttribute("src") ?? "") !== null;
  if (el.localName === "iframe" && (refused || (cssMatchesData && framesOffOrigin))) {
    const slot = el.ownerDocument.createElement("div");
    el.replaceWith(slot);
    onRefusedEmbed?.(slot);
  }
};

// a click is needed to follow a link, but the browser may resolve its host ahead of time
const guardLinkHost = (el: Element, name: string, value: string, twin: Twin): void => {
  const url = offOriginUrl(value);
  if (url === null) return;
  const twinValue = twin?.getAttribute(name) ?? null;
  if (twinValue === null || hostOf(twinValue) !== new URL(url).host) el.removeAttribute(name);
};

const guardAttribute = (
  el: Element,
  name: string,
  value: string,
  refuseUrls: boolean,
  refuseCss: boolean,
): boolean => {
  const isUrlAttr = URL_ATTRS.has(name) || HREF_ATTRS.has(name) || name === "srcset";
  // SVG presentation attributes such as filter, mask and fill load url() like CSS does
  if (name === "style" || (!isUrlAttr && value.includes("("))) {
    const guarded = refuseCss ? guardCss(value) : value;
    if (guarded !== value) el.setAttribute(name, guarded);
    return false;
  }
  if (!isUrlAttr || !refuseUrls) return false;
  const urls = name === "srcset" ? srcsetUrls(value) : [value];
  if (!urls.some((url) => offOriginUrl(url) !== null)) return false;
  el.removeAttribute(name);
  return true;
};

const hostOf = (raw: string): string | null => {
  try {
    return new URL(raw.trim(), document.baseURI).host;
  } catch {
    return null;
  }
};

const offOriginUrl = (raw: string): string | null => {
  try {
    const url = new URL(raw.trim(), document.baseURI);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin === window.location.origin ? null : url.href;
  } catch {
    return null;
  }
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
