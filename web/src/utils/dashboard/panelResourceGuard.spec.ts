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

import { describe, expect, it, vi } from "vitest";
import { guardPanelResources } from "@/utils/dashboard/panelResourceGuard";

const parse = (html: string): DocumentFragment => {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.content;
};

const guard = (template: string, filled: string, onRefusedEmbed?: (slot: HTMLElement) => void) => {
  const fragment = parse(filled);
  guardPanelResources(fragment, parse(template), onRefusedEmbed);
  return fragment;
};

describe("guardPanelResources", () => {
  it("removes an img src that differs from the template and keeps a static one", () => {
    const out = guard(
      '<img id="a" src="https://x.example/p?v=o2qv"><img id="b" src="https://cdn.example/logo.png">',
      '<img id="a" src="https://x.example/p?v=alice"><img id="b" src="https://cdn.example/logo.png">',
    );

    expect(out.querySelector("#a")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#b")?.getAttribute("src")).toBe("https://cdn.example/logo.png");
  });

  it("keeps a same-origin URL even when its value changed", () => {
    const out = guard('<img src="/web/x?v=o2qv">', '<img src="/web/x?v=alice">');

    expect(out.querySelector("img")?.getAttribute("src")).toBe("/web/x?v=alice");
  });

  it("removes a URL whose value moved it off-origin", () => {
    const out = guard('<img src="o2qv">', '<img src="//evil.example/x">');

    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("removes srcset when any candidate is data-derived", () => {
    const out = guard(
      '<img srcset="https://cdn.example/a.png 1x, https://x.example/p?v=o2qv,a 2x">',
      '<img srcset="https://cdn.example/a.png 1x, https://x.example/p?v=alice,a 2x">',
    );

    expect(out.querySelector("img")?.hasAttribute("srcset")).toBe(false);
  });

  it("removes poster, svg image href and xlink:href when data-derived", () => {
    const out = guard(
      '<video poster="https://x.example/o2qv"></video><svg><image href="https://x.example/o2qv"></image><use xlink:href="https://x.example/o2qv#i"></use></svg>',
      '<video poster="https://x.example/alice"></video><svg><image href="https://x.example/alice"></image><use xlink:href="https://x.example/alice#i"></use></svg>',
    );

    expect(out.querySelector("video")?.hasAttribute("poster")).toBe(false);
    expect(out.querySelector("image")?.hasAttribute("href")).toBe(false);
    expect(out.querySelector("use")?.hasAttribute("xlink:href")).toBe(false);
  });

  it("empties off-origin url() in SVG presentation attributes once a value is shown", () => {
    const attrs = ["filter", "mask", "clip-path", "fill", "stroke", "marker-start", "cursor"];
    const rect = (value: string) =>
      `<svg><rect id="d" ${attrs.map((a) => `${a}="url(https://x.example/${value}#f)"`).join(" ")}></rect><rect id="s" marker-end="url(https://cdn.example/m.svg#m)"></rect><rect id="o" marker-end="url(/web/m.svg#m)"></rect></svg>`;
    const out = guard(rect("o2qv"), rect("alice"));

    for (const attr of attrs) expect(out.querySelector("#d")?.getAttribute(attr)).toBe("url()");
    expect(out.querySelector("#s")?.getAttribute("marker-end")).toBe("url()");
    expect(out.querySelector("#o")?.getAttribute("marker-end")).toBe("url(/web/m.svg#m)");
  });

  it("removes data-derived href on feImage, pattern and textPath", () => {
    const svg = (value: string) =>
      `<svg><filter><feImage href="https://x.example/${value}"></feImage></filter><pattern xlink:href="https://x.example/${value}"></pattern><text><textPath href="https://x.example/${value}#p">t</textPath></text></svg>`;
    const out = guard(svg("o2qv"), svg("alice"));

    expect(out.querySelector("feImage")?.hasAttribute("href")).toBe(false);
    expect(out.querySelector("pattern")?.hasAttribute("xlink:href")).toBe(false);
    expect(out.querySelector("textPath")?.hasAttribute("href")).toBe(false);
  });

  it("keeps a data-derived anchor href and always strips ping", () => {
    const out = guard(
      '<a href="https://x.example/?v=o2qv" ping="https://y.example/">t</a>',
      '<a href="https://x.example/?v=alice" ping="https://y.example/">t</a>',
    );

    expect(out.querySelector("a")?.getAttribute("href")).toBe("https://x.example/?v=alice");
    expect(out.querySelector("a")?.hasAttribute("ping")).toBe(false);
  });

  it("empties every off-origin url() in author CSS once a value is shown", () => {
    const out = guard(
      '<style>.a{background:url(https://x.example/?v=o2qv)}.b{background:url("https://cdn.example/s.png")}</style><div style="background:url(\'https://cdn.example/d.png\')">o2qv</div>',
      '<style>.a{background:url(https://x.example/?v=alice)}.b{background:url("https://cdn.example/s.png")}</style><div style="background:url(\'https://cdn.example/d.png\')">alice</div>',
    );

    expect(out.querySelector("style")?.textContent).toBe(
      '.a{background:url()}.b{background:url("")}',
    );
    expect(out.querySelector("div")?.getAttribute("style")).toBe('background:url("")');
  });

  it("leaves a panel untouched when no value is shown", () => {
    const html =
      '<style>.a{background:url(https://cdn.example/s.png)}</style><img src="https://cdn.example/a.png" loading="lazy" srcset="https://cdn.example/b.png 2x"><iframe src="https://embed.example/" name="n"></iframe><video src="https://cdn.example/v.mp4"></video><a href="https://x.example/" ping="https://y.example/">t</a>';
    const onRefusedEmbed = vi.fn();
    const out = guard(html, html, onRefusedEmbed);
    const expected = parse(html);

    expect(Array.from(out.childNodes, (n) => (n as Element).outerHTML)).toEqual(
      Array.from(expected.childNodes, (n) => (n as Element).outerHTML),
    );
    expect(onRefusedEmbed).not.toHaveBeenCalled();
  });

  it("refuses off-origin loads on an element whose other attributes differ", () => {
    const onRefusedEmbed = vi.fn();
    const out = guard(
      '<iframe src="https://embed.example/" name="o2qv"></iframe><img src="https://cdn.example/a.png" title="o2qv"><img id="s" src="https://cdn.example/a.png" title="t">',
      '<iframe src="https://embed.example/" name="alice"></iframe><img src="https://cdn.example/a.png" title="alice"><img id="s" src="https://cdn.example/a.png" title="t">',
      onRefusedEmbed,
    );

    expect(out.querySelector("iframe")).toBeNull();
    expect(onRefusedEmbed).toHaveBeenCalledTimes(1);
    expect(out.querySelector("img:not(#s)")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#s")?.getAttribute("src")).toBe("https://cdn.example/a.png");
  });

  it("matches URLs by position, not by appearing anywhere in the template", () => {
    const out = guard(
      '<img id="g" src="https://x.example/?v=alice"><img id="d" src="https://x.example/?v=o2qv">',
      '<img id="g" src="https://x.example/?v=alice"><img id="d" src="https://x.example/?v=alice">',
    );

    expect(out.querySelector("#g")?.getAttribute("src")).toBe("https://x.example/?v=alice");
    expect(out.querySelector("#d")?.hasAttribute("src")).toBe(false);
  });

  it("refuses every load below a point where the markup shape changed", () => {
    const out = guard(
      '<div><p>o2qv</p><img src="https://cdn.example/a.png"></div>',
      '<div><p>a</p><b>b</b><img src="https://cdn.example/a.png"></div>',
    );

    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("removes a link whose host changed and keeps one whose query changed", () => {
    const out = guard(
      '<a id="h" href="https://o2qv.x.example/">h</a><a id="q" href="https://x.example/?v=o2qv">q</a>',
      '<a id="h" href="https://db-1.x.example/">h</a><a id="q" href="https://x.example/?v=alice">q</a>',
    );

    expect(out.querySelector("#h")?.hasAttribute("href")).toBe(false);
    expect(out.querySelector("#q")?.getAttribute("href")).toBe("https://x.example/?v=alice");
  });

  it("handles deeply nested markup without overflowing the stack", () => {
    const nest = (inner: string) => "<div>".repeat(2000) + inner + "</div>".repeat(2000);
    const out = guard(
      nest('<img src="https://x.example/o2qv">'),
      nest('<img src="https://x.example/alice">'),
    );

    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("sees through CSS escapes, @import strings and image-set()", () => {
    const out = guard(
      '<style>@import "https://x.example/o2qv.css";.a{background:u\\72l(https://x.example/o2qv)}.b{background:image-set("https://x.example/o2qv" 1x)}</style>',
      '<style>@import "https://x.example/alice.css";.a{background:u\\72l(https://x.example/alice)}.b{background:image-set("https://x.example/alice" 1x)}</style>',
    );

    expect(out.querySelector("style")?.textContent).toBe(
      '@import "";.a{background:url()}.b{background:image-set("" 1x)}',
    );
  });

  it("turns every off-origin iframe into a refused-embed slot once a value is shown", () => {
    const onRefusedEmbed = vi.fn();
    const out = guard(
      '<iframe id="d" src="https://x.example/?v=o2qv"></iframe><iframe id="s" src="https://embed.example/"></iframe>',
      '<iframe id="d" src="https://x.example/?v=alice"></iframe><iframe id="s" src="https://embed.example/"></iframe>',
      onRefusedEmbed,
    );

    expect(out.querySelector("iframe")).toBeNull();
    expect(onRefusedEmbed).toHaveBeenCalledTimes(2);
    expect(onRefusedEmbed.mock.calls[0][0].tagName).toBe("DIV");
  });

  it("removes form action and formaction when data-derived", () => {
    const out = guard(
      '<form action="https://x.example/o2qv"><button formaction="https://x.example/o2qv">b</button></form>',
      '<form action="https://x.example/alice"><button formaction="https://x.example/alice">b</button></form>',
    );

    expect(out.querySelector("form")?.hasAttribute("action")).toBe(false);
    expect(out.querySelector("button")?.hasAttribute("formaction")).toBe(false);
  });

  it("removes off-origin media loads once a value is shown, keeping same-origin ones", () => {
    const media =
      '<video id="v" autoplay muted src="https://cdn.example/v.mp4" poster="https://cdn.example/p.png"><source src="https://cdn.example/v.webm"><track src="https://cdn.example/t.vtt"></video><audio src="https://cdn.example/a.mp3"></audio><video id="o" src="/web/v.mp4"></video>';
    const out = guard(`<p>o2qv</p>${media}`, `<p>alice</p>${media}`);

    expect(out.querySelector("#v")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#v")?.hasAttribute("poster")).toBe(false);
    expect(out.querySelector("source")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("track")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("audio")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#o")?.getAttribute("src")).toBe("/web/v.mp4");
  });

  it("keeps a static image only when no ancestor's attributes differ", () => {
    const img = '<img src="https://cdn.example/a.png">';
    const out = guard(
      `<div id="a" title="o2qv">${img}</div><div id="b" title="t">${img}</div>`,
      `<div id="a" title="alice">${img}</div><div id="b" title="t">${img}</div>`,
    );

    expect(out.querySelector("#a img")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#b img")?.getAttribute("src")).toBe("https://cdn.example/a.png");
  });

  it("makes a kept image load one fixed source whatever the layout", () => {
    const pic =
      '<picture><source media="(min-width: 600px)" srcset="https://cdn.example/w.png"><img src="https://cdn.example/a.png" srcset="https://cdn.example/b.png 600w" sizes="50vw" loading="lazy" fetchpriority="low"></picture>';
    const out = guard(`<p>o2qv</p>${pic}`, `<p>alice</p>${pic}`);
    const img = out.querySelector("img");

    expect(out.querySelector("source")).toBeNull();
    expect(img?.getAttribute("src")).toBe("https://cdn.example/a.png");
    expect(img?.hasAttribute("srcset")).toBe(false);
    expect(img?.hasAttribute("sizes")).toBe(false);
    expect(img?.hasAttribute("loading")).toBe(false);
  });
});
