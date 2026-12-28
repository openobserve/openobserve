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

import DOMPurify from "dompurify";
import { guardCss } from "@/utils/dashboard/panelResourceGuard";

// Whole-document selectors map onto the panel container so full-page snippets still render.
const DOCUMENT_SELECTOR = /^(html|body|:root)(?![\w-])/i;

const IFRAME_SANDBOX = "allow-scripts allow-same-origin";

const TARGETABLE_TAGS = new Set(["A", "AREA", "FORM"]);

const refusedIframes = new WeakSet<Element>();

const styledFragments = new WeakSet<DocumentFragment>();

const ESCAPED_VALUE_ENTITY = /&(?:(amp|lt|gt|quot)|#(\d+));/g;

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"' };

/** Each HTML panel's CSS is scoped to an id with this prefix and a random suffix; authored ids and classes may not use it. */
export const PANEL_SCOPE_PREFIX = "o2-html-panel-";

type ScopableRule = CSSRule & {
  style?: CSSStyleDeclaration;
  selectorText?: string;
  cssRules?: CSSRuleList;
  deleteRule?: (index: number) => void;
};

// A private instance keeps the iframe hook out of every other sanitize call in the app.
export const htmlPanelPurifier = DOMPurify(window);

/** True only for an absolute https src on another origin, since allow-same-origin would hand a same-origin frame the parent. */
export const isAllowedIframeSrc = (src: string, pageOrigin: string): boolean => {
  if (!src.startsWith("https://")) return false;
  try {
    return new URL(src).origin !== pageOrigin;
  } catch {
    return false;
  }
};

/** Escape `</`, the only sequence that can end a `<style>` element, so a bare `<` in range media queries keeps working. */
export const escapeStyleText = (cssText: string): string => cssText.replace(/<\//g, "\\3c /");

/** Sanitize panel HTML and scope its CSS under `prefix`, turning each iframe whose src is refused into an empty slot for `onRefusedEmbed`; mount the fragment directly, never through innerHTML. */
export const sanitizeHtmlPanel = (
  html: string,
  prefix: string,
  onRefusedEmbed?: (slot: HTMLElement) => void,
): DocumentFragment => {
  const fragment = htmlPanelPurifier.sanitize(html, {
    ADD_TAGS: ["iframe", "style"],
    ADD_ATTR: ["allowfullscreen", "frameborder", "loading", "target"],
    // without it the parser hoists a top-level style into <head>, which DOMPurify drops
    FORCE_BODY: true,
    RETURN_DOM_FRAGMENT: true,
  });
  // DOMPurify returns null for a frameset document, which has no body
  if (!fragment) return document.createDocumentFragment();

  const styles = Array.from(fragment.querySelectorAll("style"));
  if (styles.some((styleEl) => (styleEl.textContent ?? "").trim() !== "")) {
    styledFragments.add(fragment);
  }
  styles.forEach((styleEl) => {
    // author style blocks can match DOM outside the panel, so they never load off-origin on any dashboard
    styleEl.textContent = escapeStyleText(
      guardCss(scopeCss(decodeEscapedValues(styleEl.textContent || ""), prefix)),
    );
  });

  fragment.querySelectorAll("iframe").forEach((frame) => {
    if (!refusedIframes.has(frame)) return;
    const slot = frame.ownerDocument.createElement("div");
    frame.replaceWith(slot);
    onRefusedEmbed?.(slot);
  });

  return fragment;
};

/** True when `fragment` came from `sanitizeHtmlPanel` with a non-empty author style block (HTML or SVG), judged before scoping. */
export const hasAuthorStyle = (fragment: DocumentFragment): boolean =>
  styledFragments.has(fragment);

/** Drop an authored id or class under the panel scope prefix, so no markup can stand in for another panel's scope. */
export const dropReservedScope = (node: Element): void => {
  const reserved = (name: string) => name.toLowerCase().startsWith(PANEL_SCOPE_PREFIX);
  const id = Element.prototype.getAttribute.call(node, "id");
  if (id !== null && reserved(id)) Element.prototype.removeAttribute.call(node, "id");
  const classes = Element.prototype.getAttribute.call(node, "class")?.split(/\s+/) ?? [];
  if (classes.some(reserved)) {
    const kept = classes.filter((name) => !reserved(name)).join(" ");
    Element.prototype.setAttribute.call(node, "class", kept);
  }
};

// style text is raw, so values escaped by escapeHtmlValue would otherwise stay as literal entities in the CSS
const decodeEscapedValues = (cssText: string): string =>
  cssText.replace(ESCAPED_VALUE_ENTITY, (_, name, code) =>
    name ? NAMED_ENTITIES[name] : String.fromCharCode(Number(code)),
  );

// browsers move declarations written after a nested rule into a child rule that has no selector
const keepTrailingDeclarations = (rule: ScopableRule): void => {
  for (const child of Array.from(rule.cssRules ?? []) as ScopableRule[]) {
    if (!rule.style || !child.style || child.selectorText !== undefined) continue;
    rule.style.cssText = `${rule.style.cssText};${child.style.cssText}`;
  }
};

const prefixSelectors = (rules: CSSRuleList, prefix: string): void => {
  for (const rule of Array.from(rules ?? []) as ScopableRule[]) {
    if (rule?.type === CSSRule.STYLE_RULE && rule?.selectorText) {
      rule.selectorText = rule.selectorText
        .split(",")
        .map((sel: string) => {
          const trimmed = sel?.trim() ?? "";
          return DOCUMENT_SELECTOR.test(trimmed)
            ? trimmed.replace(DOCUMENT_SELECTOR, prefix)
            : `${prefix} ${trimmed}`;
        })
        .join(", ");
      keepTrailingDeclarations(rule);
      // a nested selector is not prefixed, and & or :has() can make it match outside the panel
      for (let i = (rule.cssRules?.length ?? 0) - 1; i >= 0; i--) rule.deleteRule?.(i);
    } else if (rule?.cssRules) {
      // any grouping rule (@media, @supports, @layer, @container, ...) would otherwise apply page-wide
      prefixSelectors(rule.cssRules, prefix);
    }
  }
};

// prototype getter: a form control named "nodeName" shadows the form's own property
const readNodeName = (node: Node): string =>
  String(Object.getOwnPropertyDescriptor(Node.prototype, "nodeName")?.get?.call(node) ?? "");

// a named target could steer a link or form into a panel iframe, past the embed origin check
const keepOnlyBlankTarget = (node: Element): void => {
  if (!TARGETABLE_TAGS.has(readNodeName(node).toUpperCase())) return;
  // prototype calls: a form control named e.g. "getAttribute" shadows the form's own method
  const target = Element.prototype.getAttribute.call(node, "target");
  if (target === null) return;
  if (target.trim().toLowerCase() !== "_blank") {
    Element.prototype.removeAttribute.call(node, "target");
    return;
  }
  Element.prototype.setAttribute.call(node, "target", "_blank");
  Element.prototype.setAttribute.call(node, "rel", "noopener noreferrer");
};

const scopeCss = (cssText: string, prefix: string): string => {
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(cssText);
    prefixSelectors(sheet.cssRules, prefix);
    return Array.from(sheet.cssRules ?? [])
      .map((rule) => rule?.cssText ?? "")
      .join("\n");
  } catch {
    // no constructable stylesheets: @scope still keeps the rules inside the panel
    return `@scope {\n${cssText}\n}`;
  }
};

htmlPanelPurifier.addHook("afterSanitizeAttributes", (node) => {
  keepOnlyBlankTarget(node);
  dropReservedScope(node);
  if (node.nodeName !== "IFRAME") return;
  node.removeAttribute("srcdoc");
  const src = node.getAttribute("src") || "";
  if (src && !isAllowedIframeSrc(src, window.location.origin)) {
    node.removeAttribute("src");
    refusedIframes.add(node);
  }
  node.setAttribute("sandbox", IFRAME_SANDBOX);
});
