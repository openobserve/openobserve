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

import { Marked, Tokenizer, type MarkedExtension } from "marked";
import DOMPurify from "dompurify";
import { SAFE_HTML_TAGS } from "@/utils/safeHtml";
import { memoizePayload, utf8Bytes } from "./memoizePayload";

const safeHtmlTags = new Set(SAFE_HTML_TAGS);
const htmlTag = /<\/?([a-zA-Z][\w:-]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/g;
const htmlTagAtPosition = new RegExp(htmlTag.source, "y");

function startsWithSafeTag(source: string): boolean {
  const name = /^ {0,3}<\/?([a-zA-Z][\w:-]*)(?=[\s/>])/.exec(source)?.[1];
  return !!name && safeHtmlTags.has(name.toLowerCase());
}

function replaceUnknownTags(html: string, replace: (tag: string) => string): string {
  // Match quoted attributes with their outer tag so embedded markup stays literal.
  return html.replace(htmlTag, (tag, name: string) =>
    safeHtmlTags.has(name.toLowerCase()) ? tag : replace(tag),
  );
}

function maskHtmlPrefix(source: string, length: number): string {
  const prefix = source.slice(0, length);
  const parts: string[] = [];
  let offset = 0;
  for (let index = prefix.indexOf("<"); index !== -1;) {
    htmlTagAtPosition.lastIndex = index;
    const match = htmlTagAtPosition.exec(source);
    if (!match) {
      index = prefix.indexOf("<", index + 1);
      continue;
    }
    const end = index + match[0].length;
    if (!safeHtmlTags.has(match[1].toLowerCase())) {
      parts.push(source.slice(offset, index), "x".repeat(match[0].length));
      offset = end;
    }
    index = prefix.indexOf("<", end);
  }
  // A quoted unknown tag can extend beyond the prefix; include it atomically.
  parts.push(source.slice(offset, Math.max(length, offset)));
  return parts.join("");
}

function escapeUnknownTags(html: string): string {
  return replaceUnknownTags(html, (tag) => tag.replace(/</g, "&lt;").replace(/>/g, "&gt;"));
}

const options: MarkedExtension = {
  gfm: true,
  breaks: false,
  // Unknown wrappers use inline parsing so their Markdown still renders.
  tokenizer: {
    html(source) {
      if (!startsWithSafeTag(source)) return;
      const native = Tokenizer.prototype.html.call(this, source);
      if (!native) return;
      let length = Math.min(source.length, native.raw.length + 1);
      for (;;) {
        const masked = maskHtmlPrefix(source, length);
        const token = Tokenizer.prototype.html.call(this, masked);
        if (!token) return;
        if (token.raw.length < masked.length || masked.length === source.length) {
          token.raw = token.text = source.slice(0, token.raw.length);
          return token;
        }
        // Grow only when a masked terminator extends this block, with linear total scanning.
        length = Math.min(source.length, masked.length * 2);
      }
    },
  },
  renderer: {
    html: ({ text }) => escapeUnknownTags(text),
    // Marked skips text escaping inside raw pre/code elements.
    text: (token) => ("escaped" in token && token.escaped ? escapeUnknownTags(token.text) : false),
  },
};
const markdown = new Marked(options);

/** Stands where a message's own HTML starts; Marked makes no such element itself. */
const OWN_HTML = "<wbr>";
const markdownText = new Marked({
  ...options,
  renderer: {
    ...options.renderer,
    html({ text }) {
      const shown = escapeUnknownTags(text);
      return shown.includes("<") ? OWN_HTML : shown;
    },
  },
});

const sanitizedMarkdown = memoizePayload(
  (content) => DOMPurify.sanitize(markdown.parse(content) as string),
  { valueBytes: (html) => utf8Bytes(html) },
);

/** Render an LLM message as sanitized HTML while preserving unknown tags as text. */
export function renderMarkdown(content: string | null | undefined): string {
  return typeof content === "string" && content ? sanitizedMarkdown(content) : "";
}

/** Anything that Markdown or HTML could read as more than plain text. */
const MARKUP = /!\[|:-|[-\\`*_[\]<>#|~&=+\0]|^[ \t]*\d+[.)]/m;
/** The longest such markup that needs more than one character: a list number and its indent. */
const MARKUP_CHARS = 16;
/** Longer messages are not parsed for their start. */
const PARSED_CHARS = 8_000;

/** The same sanitizer as `renderMarkdown`, but its result stays outside the page. */
function sanitized(html: string): DocumentFragment {
  return DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true });
}

function shownText(shown: DocumentFragment): string {
  shown.querySelectorAll("img").forEach((image) => image.replaceWith(image.alt));
  shown.querySelectorAll("br").forEach((lineBreak) => lineBreak.replaceWith("\n"));
  return shown.textContent!.trim().replace(/\n\s*\n/g, "\n");
}

/** The start of a message up to the first possible markup: shown by `renderMarkdown` in any case. */
export function plainStart(content: string, length: number): string {
  // A comment anywhere can make the sanitizer drop the text before it.
  if (/<[!?]/.test(content)) return "";
  // Looks past the cut, which can be inside the markup.
  const markup = content.slice(0, length + MARKUP_CHARS).search(MARKUP);
  return content.slice(0, markup < 0 ? length : Math.min(markup, length));
}

/**
 * The first `length` characters of what `renderMarkdown` shows, read from the same parser. It ends
 * where the message brings its own HTML, which could hide the text in it.
 */
export function renderedStart(content: string, length: number): string {
  if (content.length > PARSED_CHARS || !MARKUP.test(content)) return plainStart(content, length);
  const shown = sanitized(markdownText.parse(content) as string);
  const ownHtml = shown.querySelector(OWN_HTML.slice(1, -1));
  if (!ownHtml) return shownText(shown).slice(0, length);
  const rest = document.createRange();
  rest.setStartBefore(ownHtml);
  rest.setEndAfter(shown.lastChild!);
  rest.deleteContents();
  const text = shownText(shown);
  // The sanitizer can drop that too.
  const squash = (value: string) => value.replace(/\s+/g, "");
  const full = shownText(sanitized(markdown.parse(content) as string));
  return squash(full).startsWith(squash(text)) ? text.slice(0, length) : "";
}
