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

const SVG_NS = "http://www.w3.org/2000/svg";

const IMAGE_TAGS = new Set(["img", "input", "image", "feimage"]);

const IMAGE_URL_ATTRS = new Set(["src", "href", "xlink:href", "action", "formaction"]);

const URL_ATTRS = new Set(["src", "poster", "background", "data", "href", "xlink:href"]);

const LINK_TAGS = new Set(["a", "area"]);

const CSS_IDENT_CHAR = /^[A-Za-z0-9_-]$/;

const CSS_HEX = /^[0-9A-Fa-f]$/;

const CSS_NEWLINE = /^[\n\r\f]$/;

const CSS_WHITESPACE = /^[ \t\n\r\f]$/;

type CssToken = { start: number; end: number; value: string; quoted: boolean };

type Twin = Element | null;

type Pairing = { twin: Twin; stable: boolean };

type VariablesData = { values?: { name?: string; type?: string }[] } | null | undefined;

/** False only when no data variable's name occurs in `content`, so the unfilled rendering would equal the filled one. */
export const referencesDataVariable = (content: string, variablesData: VariablesData): boolean =>
  (variablesData?.values ?? []).some(
    (variable) =>
      DATA_VARIABLE_TYPES.includes(variable?.type ?? "") &&
      !!variable.name &&
      content.includes(variable.name),
  );

/** Mask for `processVariableContent`; the token is random per render, so no real value can equal it. */
export const maskDataVariables = (): { types: string[]; token: string } => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { types: DATA_VARIABLE_TYPES, token: `o2qv${hex}` };
};

/** When `filled` differs from `template` (the panel with data variables masked), drop every off-origin load a shown value could steer; otherwise leave it untouched. */
export const guardPanelResources = (
  filled: DocumentFragment,
  template: Node,
  onRefusedEmbed?: (slot: HTMLElement) => void,
): void => {
  const { pairs, differs } = pairByPosition(filled, template);
  if (!differs) return;
  // a shown value can move layout, and layout decides whether frames, media, CSS and lazy images load
  pairs.forEach((pairing, el) => guardElement(el, pairing, onRefusedEmbed));
};

// a value that changed the markup shape leaves every element below the change without a twin
const pairByPosition = (
  filled: Node,
  template: Node,
): { pairs: Map<Element, Pairing>; differs: boolean } => {
  const pairs = new Map<Element, Pairing>();
  let differs = false;
  const pending: [Node, Node | null, boolean][] = [[filled, template, true]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [parent, twinParent, parentStable] = next;
    const nodes = Array.from(parent.childNodes);
    const twins = twinParent ? Array.from(twinParent.childNodes) : [];
    const aligned =
      twins.length === nodes.length && nodes.every((node, i) => sameShape(node, twins[i]));
    differs ||= !aligned;
    nodes.forEach((node, i) => {
      const twin = aligned ? twins[i] : null;
      let stable = parentStable;
      if (isElement(node)) {
        const twinElement = twin !== null && isElement(twin) ? twin : null;
        stable &&= sameAttributes(node, twinElement);
        pairs.set(node, { twin: twinElement, stable });
        differs ||= !stable;
      } else {
        differs ||= twin?.nodeValue !== node.nodeValue;
      }
      pending.push([node, twin, stable]);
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
  { twin, stable }: Pairing,
  onRefusedEmbed?: (slot: HTMLElement) => void,
): void => {
  const tag = el.localName.toLowerCase();
  if (tag === "iframe" && offOriginUrl(el.getAttribute("src") ?? "") !== null) {
    const slot = el.ownerDocument.createElement("div");
    el.replaceWith(slot);
    onRefusedEmbed?.(slot);
    return;
  }
  if (tag === "source" && el.parentElement?.localName === "picture" && hasOffOriginUrl(el)) {
    // the browser picks a source by layout width, which a shown value can change
    el.remove();
    return;
  }
  el.removeAttribute("loading");
  el.removeAttribute("ping");
  if (IMAGE_TAGS.has(tag) && offOriginSrcset(el.getAttribute("srcset"))) {
    el.removeAttribute("srcset");
    el.removeAttribute("sizes");
  }
  if (tag === "style") {
    const css = el.textContent ?? "";
    const guarded = guardCss(css);
    if (guarded !== css) el.textContent = guarded;
  }
  for (const attr of Array.from(el.attributes)) {
    guardAttribute(el, tag, attr, twin, stable);
  }
};

const guardAttribute = (
  el: Element,
  tag: string,
  attr: Attr,
  twin: Twin,
  stable: boolean,
): void => {
  const name = attr.name.toLowerCase();
  if (LINK_TAGS.has(tag) && (name === "href" || name === "xlink:href")) {
    guardLinkHost(el, attr.name, attr.value, twin);
  } else if (name === "style" || (el.namespaceURI === SVG_NS && attr.value.includes("("))) {
    const guarded = guardCss(attr.value);
    if (guarded !== attr.value) el.setAttribute(attr.name, guarded);
  } else if (IMAGE_TAGS.has(tag) || name === "action" || name === "formaction") {
    // an image loads whatever the layout, so only its own and its ancestors' attributes matter
    if (!stable && IMAGE_URL_ATTRS.has(name) && offOriginUrl(attr.value) !== null) {
      el.removeAttribute(attr.name);
    }
  } else if (URL_ATTRS.has(name) && offOriginUrl(attr.value) !== null) {
    el.removeAttribute(attr.name);
  }
};

// a click is needed to follow a link, but the browser may resolve its host ahead of time
const guardLinkHost = (el: Element, name: string, value: string, twin: Twin): void => {
  const url = offOriginUrl(value);
  if (url === null) return;
  const twinValue = twin?.getAttribute(name) ?? null;
  if (twinValue === null || hostOf(twinValue) !== new URL(url).host) el.removeAttribute(name);
};

const hasOffOriginUrl = (el: Element): boolean =>
  offOriginSrcset(el.getAttribute("srcset")) || offOriginUrl(el.getAttribute("src") ?? "") !== null;

const offOriginSrcset = (srcset: string | null): boolean =>
  srcset !== null && srcsetUrls(srcset).some((url) => offOriginUrl(url) !== null);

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
