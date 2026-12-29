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

import { describe, expect, it } from "vitest";
import { guardCss } from "./panelResourceGuard";
import { sanitizeHtmlPanel } from "./htmlPanelSanitizer";

describe("panel CSS resources", () => {
  it.each(["#", "@"])("keeps the scan aligned after %surl", (prefix) => {
    const start = `--x:${prefix}url(a ")" );background-image:`;
    const css = start + 'url("//other.example/?v=sample")';
    expect(guardCss(css)).toBe(start + 'url("")');
    expect(guardCss(`.card{${css}}`)).toBe(`.card{${start}url("")}`);
  });

  it("preserves strings in selectors and generated content", () => {
    const css =
      'a[href^="https://docs.example.com"]::after{content:"50%" var(--caption, "https://other.example")}';
    expect(guardCss(css)).toBe(css);
  });

  it("distinguishes dashed class names from custom property declarations", () => {
    const selector = '.--card[href^="https://docs.example.com"]{color:red}';
    const pseudo = '.--card:hover[href^="https://docs.example.com"]{color:red}';
    expect(guardCss(selector + pseudo)).toBe(selector + pseudo);
    expect(guardCss('--card /**/ : "//other.example"')).toBe('--card /**/ : ""');
  });

  it("guards strings in imports, resource functions and reusable custom properties", () => {
    const css =
      '@import/**/"//other.example";.a{--x:"//other.example";background:-webkit-image-set(var(--x), "//other.example" 2x);src:src("//other.example")}';
    expect(guardCss(css)).not.toContain("other.example");
  });

  it("keeps declarations after nested selectors without keeping those selectors", () => {
    const fragment = sanitizeHtmlPanel(
      "<style>.card{color:red;&:hover{color:blue}padding:1px}</style>",
      "#panel",
    );
    const css = fragment.querySelector("style")?.textContent;
    expect(css).toContain("color: red");
    expect(css).toContain("padding: 1px");
    expect(css).not.toContain("hover");
  });
});
