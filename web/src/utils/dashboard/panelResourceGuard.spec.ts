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
import {
  dashboardGuardsPanels,
  fillMasked,
  guardPanelResources,
} from "@/utils/dashboard/panelResourceGuard";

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

describe("fillMasked", () => {
  it("reports data use from the substitution, whatever the value", () => {
    const used = fillMasked((mask) => {
      mask.onUse();
      return `x${mask.token}`;
    });
    const unused = fillMasked(() => "x");

    expect(used.usesData).toBe(true);
    expect(used.masked).toMatch(/^xo2qv[0-9a-f]{32}$/);
    expect(unused).toEqual({ masked: "x", usesData: false });
  });
});

describe("dashboardGuardsPanels", () => {
  const VARIABLES = {
    list: [
      { name: "region", type: "query_values" },
      { name: "c", type: "custom" },
    ],
  };

  it("is true when the dashboard defines a query_values variable, even one no panel references", () => {
    expect(dashboardGuardsPanels({ variables: VARIABLES })).toBe(true);
  });

  it("is false without a query_values variable", () => {
    expect(dashboardGuardsPanels({ variables: { list: [{ type: "custom" }] } })).toBe(false);
    expect(dashboardGuardsPanels({})).toBe(false);
    expect(dashboardGuardsPanels(undefined)).toBe(false);
  });

  const withPanels = (...panels: Record<string, string>[]) => ({
    variables: { list: [{ type: "custom" }] },
    tabs: [{ panels: [{ type: "html", htmlContent: "<p>plain</p>" }] }, { panels }],
  });

  it("is true when an HTML panel on any tab has a style block, in any case or inside SVG", () => {
    expect(
      dashboardGuardsPanels(withPanels({ type: "html", htmlContent: "<style>p{}</style>" })),
    ).toBe(true);
    expect(
      dashboardGuardsPanels(withPanels({ type: "html", htmlContent: "<STYLE>p{}</STYLE>" })),
    ).toBe(true);
    expect(
      dashboardGuardsPanels(
        withPanels({ type: "html", htmlContent: "<svg><style>.s{fill:red}</style></svg>" }),
      ),
    ).toBe(true);
  });

  it("is false when no HTML panel has a style block, since Markdown panels drop style", () => {
    expect(
      dashboardGuardsPanels(
        withPanels(
          { type: "html", htmlContent: '<div style="color:red">inline only</div>' },
          { type: "line" },
          { type: "html" },
          { type: "markdown", markdownContent: "<style>p{}</style>" },
        ),
      ),
    ).toBe(false);
    expect(dashboardGuardsPanels({ tabs: [{}, { panels: [] }] })).toBe(false);
  });
});

describe("guardPanelResources", () => {
  it("removes every off-origin img src, static ones included", () => {
    const out = guard(
      '<img id="a" src="https://x.example/p?v=o2qv"><img id="b" src="https://cdn.example/logo.png">',
      '<img id="a" src="https://x.example/p?v=alice"><img id="b" src="https://cdn.example/logo.png">',
    );

    expect(out.querySelector("#a")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#b")?.hasAttribute("src")).toBe(false);
  });

  it("keeps a same-origin URL even when its value changed", () => {
    const out = guard('<img src="/web/x?v=o2qv">', '<img src="/web/x?v=alice">');

    expect(out.querySelector("img")?.getAttribute("src")).toBe("/web/x?v=alice");
  });

  it("treats a same-origin URL that names another URL or the fetch proxy as off-origin", () => {
    const filled =
      '<img id="p" src="/proxy/default/https://x.example/a">' +
      '<img id="q" src="/web/x?next=HTTPS://x.example/a">' +
      '<img id="e" src="/web/x?next=https%3A%2F%2Fx.example">' +
      '<img id="d" src="/web/x?next=https%253A%252F%252Fx.example">' +
      '<img id="o" src="/oauth/authorize?state=a">' +
      '<img id="k" src="/web/proxy.png?v=a">';
    const out = guard(filled, filled);

    for (const id of ["p", "q", "e", "d", "o"]) {
      expect(out.querySelector(`#${id}`)?.hasAttribute("src")).toBe(false);
    }
    expect(out.querySelector("#k")?.getAttribute("src")).toBe("/web/proxy.png?v=a");
  });

  it("keeps literal percentages without hiding encoded proxy paths", () => {
    const html = '<img id="ok" src="/web/a.png?v=50%25"><img id="bad" src="/%2570roxy/x?v=50%25">';
    const out = guard(html, html);

    expect(out.querySelector("#ok")?.getAttribute("src")).toBe("/web/a.png?v=50%25");
    expect(out.querySelector("#bad")?.hasAttribute("src")).toBe(false);
  });

  it("checks SVG resource URLs containing parentheses before presentation attributes", () => {
    const html =
      '<svg><image href="https://other.example/(?v=x"/><use xlink:href="//other.example/(x"/><image href="/web/(a).png"/></svg>';
    const out = guard(html, html);

    expect(out.querySelector("image")?.hasAttribute("href")).toBe(false);
    expect(out.querySelector("use")?.hasAttribute("xlink:href")).toBe(false);
    expect(out.querySelectorAll("image")[1]?.getAttribute("href")).toBe("/web/(a).png");
  });

  it("removes a URL whose value moved it off-origin", () => {
    const out = guard('<img src="o2qv">', '<img src="//evil.example/x">');

    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("removes srcset when any candidate is off-origin", () => {
    const out = guard(
      '<img srcset="/web/a.png 1x, https://x.example/p?v=o2qv,a 2x">',
      '<img srcset="/web/a.png 1x, https://x.example/p?v=alice,a 2x">',
    );

    expect(out.querySelector("img")?.hasAttribute("srcset")).toBe(false);
  });

  it("removes off-origin poster, input image, svg image, feImage, use, pattern and textPath URLs", () => {
    const html =
      '<video poster="https://x.example/p"></video><input type="image" src="https://x.example/i"><svg><image href="https://x.example/i"></image><use xlink:href="https://x.example/u#i"></use><filter><feImage href="https://x.example/f"></feImage></filter><pattern xlink:href="https://x.example/p"></pattern><text><textPath href="https://x.example/t#p">t</textPath></text></svg>';
    const out = guard(html, html);

    expect(out.querySelector("video")?.hasAttribute("poster")).toBe(false);
    expect(out.querySelector("input")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("image")?.hasAttribute("href")).toBe(false);
    expect(out.querySelector("use")?.hasAttribute("xlink:href")).toBe(false);
    expect(out.querySelector("feImage")?.hasAttribute("href")).toBe(false);
    expect(out.querySelector("pattern")?.hasAttribute("xlink:href")).toBe(false);
    expect(out.querySelector("textPath")?.hasAttribute("href")).toBe(false);
  });

  it("removes off-origin picture sources and keeps same-origin ones", () => {
    const pic =
      '<picture><source id="d" media="(min-width: 600px)" srcset="https://cdn.example/w.png" sizes="50vw"><source id="o" srcset="/web/w.png"><img src="https://cdn.example/a.png" srcset="https://cdn.example/b.png 600w" loading="lazy"></picture>';
    const out = guard(pic, pic);
    const img = out.querySelector("img");

    expect(out.querySelector("#d")?.hasAttribute("srcset")).toBe(false);
    expect(out.querySelector("#d")?.hasAttribute("sizes")).toBe(false);
    expect(out.querySelector("#o")?.getAttribute("srcset")).toBe("/web/w.png");
    expect(img?.hasAttribute("src")).toBe(false);
    expect(img?.hasAttribute("srcset")).toBe(false);
    expect(img?.hasAttribute("loading")).toBe(false);
  });

  it("empties off-origin url() in SVG presentation attributes", () => {
    const attrs = ["filter", "mask", "clip-path", "fill", "stroke", "marker-start", "cursor"];
    const rect = (value: string) =>
      `<svg><rect id="d" ${attrs.map((a) => `${a}="url(https://x.example/${value}#f)"`).join(" ")}></rect><rect id="s" marker-end="url(https://cdn.example/m.svg#m)"></rect><rect id="o" marker-end="url(/web/m.svg#m)"></rect></svg>`;
    const out = guard(rect("o2qv"), rect("alice"));

    for (const attr of attrs) expect(out.querySelector("#d")?.getAttribute(attr)).toBe("url()");
    expect(out.querySelector("#s")?.getAttribute("marker-end")).toBe("url()");
    expect(out.querySelector("#o")?.getAttribute("marker-end")).toBe("url(/web/m.svg#m)");
  });

  it("keeps an anchor href with a value in its query and always strips ping", () => {
    const out = guard(
      '<a href="https://x.example/?v=o2qv" ping="https://y.example/">t</a>',
      '<a href="https://x.example/?v=alice" ping="https://y.example/">t</a>',
    );

    expect(out.querySelector("a")?.getAttribute("href")).toBe("https://x.example/?v=alice");
    expect(out.querySelector("a")?.hasAttribute("ping")).toBe(false);
  });

  it("empties every off-origin url() in author CSS", () => {
    const out = guard(
      '<style>.a{background:url(https://x.example/?v=o2qv)}.b{background:url("https://cdn.example/s.png")}</style><div style="background:url(\'https://cdn.example/d.png\')">o2qv</div>',
      '<style>.a{background:url(https://x.example/?v=alice)}.b{background:url("https://cdn.example/s.png")}</style><div style="background:url(\'https://cdn.example/d.png\')">alice</div>',
    );

    expect(out.querySelector("style")?.textContent).toBe(
      '.a{background:url()}.b{background:url("")}',
    );
    expect(out.querySelector("div")?.getAttribute("style")).toBe('background:url("")');
  });

  it("guards a panel even when the filled markup equals the masked one", () => {
    const html =
      '<style>.a{background:url(https://cdn.example/s.png)}</style><img src="https://cdn.example/a.png" srcset="https://cdn.example/b.png 2x"><iframe src="https://embed.example/"></iframe><video src="https://cdn.example/v.mp4"></video><a href="https://x.example/" ping="https://y.example/">t</a>';
    const onRefusedEmbed = vi.fn();
    const out = guard(html, html, onRefusedEmbed);

    expect(out.querySelector("style")?.textContent).toBe(".a{background:url()}");
    expect(out.querySelector("img")?.attributes).toHaveLength(0);
    expect(out.querySelector("iframe")).toBeNull();
    expect(onRefusedEmbed).toHaveBeenCalledTimes(1);
    expect(out.querySelector("video")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("a")?.getAttribute("href")).toBe("https://x.example/");
    expect(out.querySelector("a")?.hasAttribute("ping")).toBe(false);
  });

  it("removes a link whose host is not in the masked panel and keeps one whose query changed", () => {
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

  it("turns every off-origin iframe into a refused-embed slot", () => {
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

  it("keeps form action and formaction, which need a click", () => {
    const out = guard(
      '<form action="https://x.example/o2qv"><button formaction="https://x.example/o2qv">b</button></form>',
      '<form action="https://x.example/alice"><button formaction="https://x.example/alice">b</button></form>',
    );

    expect(out.querySelector("form")?.getAttribute("action")).toBe("https://x.example/alice");
    expect(out.querySelector("button")?.getAttribute("formaction")).toBe("https://x.example/alice");
  });

  it("removes off-origin media loads, keeping same-origin ones", () => {
    const media =
      '<video id="v" autoplay muted src="https://cdn.example/v.mp4" poster="https://cdn.example/p.png"><source src="https://cdn.example/v.webm"><track src="https://cdn.example/t.vtt"></video><audio src="https://cdn.example/a.mp3"></audio><table background="https://cdn.example/t.png"></table><video id="o" src="/web/v.mp4"></video>';
    const out = guard(`<p>o2qv</p>${media}`, `<p>alice</p>${media}`);

    expect(out.querySelector("#v")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#v")?.hasAttribute("poster")).toBe(false);
    expect(out.querySelector("source")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("track")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("audio")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("table")?.hasAttribute("background")).toBe(false);
    expect(out.querySelector("#o")?.getAttribute("src")).toBe("/web/v.mp4");
  });
});
