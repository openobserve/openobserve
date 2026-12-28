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
  guardCss,
  guardPanelResources,
  trackDataUse,
} from "@/utils/dashboard/panelResourceGuard";

const parse = (html: string): DocumentFragment => {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.content;
};

const guard = (filled: string, onRefusedEmbed?: (slot: HTMLElement) => void) => {
  const fragment = parse(filled);
  guardPanelResources(fragment, onRefusedEmbed);
  return fragment;
};

describe("trackDataUse", () => {
  const VALUES = {
    values: [
      { name: "q", type: "query_values" },
      { name: "c", type: "custom" },
      { name: "s", type: "custom" },
      { name: "s", type: "query_values" },
    ],
  };

  it("reports data use only when a data variable is substituted", () => {
    const use = trackDataUse(VALUES);
    use.onSubstitute("c");
    expect(use.usesData).toBe(false);
    use.onSubstitute("q");
    expect(use.usesData).toBe(true);
  });

  it("counts a name when any scope's variable holds data", () => {
    const use = trackDataUse(VALUES);
    use.onSubstitute("s");
    expect(use.usesData).toBe(true);
  });

  it("handles missing variables", () => {
    const use = trackDataUse(undefined);
    use.onSubstitute("q");
    expect(use.usesData).toBe(false);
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
      '<img id="a" src="https://x.example/p?v=alice"><img id="b" src="https://cdn.example/logo.png">',
    );

    expect(out.querySelector("#a")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#b")?.hasAttribute("src")).toBe(false);
  });

  it("keeps a same-origin URL even when its value changed", () => {
    const out = guard('<img src="/web/x?v=alice">');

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
    const out = guard(filled);

    for (const id of ["p", "q", "e", "d", "o"]) {
      expect(out.querySelector(`#${id}`)?.hasAttribute("src")).toBe(false);
    }
    expect(out.querySelector("#k")?.getAttribute("src")).toBe("/web/proxy.png?v=a");
  });

  it("removes a URL whose value moved it off-origin", () => {
    const out = guard('<img src="//evil.example/x">');

    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("removes srcset when any candidate is off-origin", () => {
    const out = guard('<img srcset="/web/a.png 1x, https://x.example/p?v=alice,a 2x">');

    expect(out.querySelector("img")?.hasAttribute("srcset")).toBe(false);
  });

  it("removes off-origin poster, input image, svg image, feImage, use, pattern and textPath URLs", () => {
    const html =
      '<video poster="https://x.example/p"></video><input type="image" src="https://x.example/i"><svg><image href="https://x.example/i"></image><use xlink:href="https://x.example/u#i"></use><filter><feImage href="https://x.example/f"></feImage></filter><pattern xlink:href="https://x.example/p"></pattern><text><textPath href="https://x.example/t#p">t</textPath></text></svg>';
    const out = guard(html);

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
    const out = guard(pic);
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
    const out = guard(rect("alice"));

    for (const attr of attrs) expect(out.querySelector("#d")?.getAttribute(attr)).toBe("url()");
    expect(out.querySelector("#s")?.getAttribute("marker-end")).toBe("url()");
    expect(out.querySelector("#o")?.getAttribute("marker-end")).toBe("url(/web/m.svg#m)");
  });

  it("keeps an anchor href with a value in its query and always strips ping", () => {
    const out = guard('<a href="https://x.example/?v=alice" ping="https://y.example/">t</a>');

    expect(out.querySelector("a")?.getAttribute("href")).toBe("https://x.example/?v=alice");
    expect(out.querySelector("a")?.hasAttribute("ping")).toBe(false);
  });

  it("empties every off-origin url() in author CSS", () => {
    const out = guard(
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
    const out = guard(html, onRefusedEmbed);

    expect(out.querySelector("style")?.textContent).toBe(".a{background:url()}");
    expect(out.querySelector("img")?.attributes).toHaveLength(0);
    expect(out.querySelector("iframe")).toBeNull();
    expect(onRefusedEmbed).toHaveBeenCalledTimes(1);
    expect(out.querySelector("video")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("a")?.getAttribute("href")).toBe("https://x.example/");
    expect(out.querySelector("a")?.hasAttribute("ping")).toBe(false);
  });

  it("keeps a link whose host carries a value, in HTML and SVG", () => {
    const out = guard(
      '<a id="h" href="https://db-1.x.example/">h</a><map><area href="https://db-1.x.example/"></map>' +
        '<svg><a id="s" href="https://db-1.x.example/(x"><text>s</text></a></svg>',
    );

    expect(out.querySelector("#h")?.getAttribute("href")).toBe("https://db-1.x.example/");
    expect(out.querySelector("area")?.getAttribute("href")).toBe("https://db-1.x.example/");
    expect(out.querySelector("#s")?.getAttribute("href")).toBe("https://db-1.x.example/(x");
  });

  it("removes an off-origin SVG href that contains a parenthesis", () => {
    const out = guard(
      '<svg><image id="a" href="https://x.example/(?v=alice"/><image id="b" xlink:href="//x.example/url(?v=alice"/>' +
        '<image id="o" href="/web/a(1).png"/></svg>',
    );

    expect(out.querySelector("#a")?.hasAttribute("href")).toBe(false);
    expect(out.querySelector("#b")?.hasAttribute("xlink:href")).toBe(false);
    expect(out.querySelector("#o")?.getAttribute("href")).toBe("/web/a(1).png");
  });

  it.each([
    ["a hash token", '--x:#url(a ")" )'],
    ["an at-keyword token", '--x:@url(a ")" )'],
    ["an escaped hash token", '--x:#u\\72l(a ")" )'],
    ["a hyphenated at-keyword token", '--x:@-url(a ")" )'],
    ["a CDO token", '--x:<!--url(a")'],
  ])("finds a URL after %s that looks like url(", (_, prefix) => {
    const holder = document.createElement("div");
    holder.setAttribute("style", `${prefix};background-image:url("//evil.example/?v=alice")`);
    const fragment = document.createDocumentFragment();
    fragment.append(holder);
    guardPanelResources(fragment);

    expect(holder.getAttribute("style")).toBe(`${prefix};background-image:url("")`);
  });

  it("keeps CSS strings that never load", () => {
    const css =
      '.a::after{content:"75%"}.b::after{color:red;content:"see https://x.example/"}' +
      'a[href^="https://docs.example.com"]{color:red}.c:is([title="//x.example/"] *){color:red}';

    expect(guardCss(css)).toBe(css);
  });

  it.each([
    ["image-set()", "background:image-set(ATTR(title) 1x)"],
    ["-webkit-image-set()", "background:-webkit-image-set(ATTR(title) 1x)"],
    ["a string type", "background:image-set(ATTR(title type(<string>)) 1x)"],
    ["any type", "background:ATTR(data-u type(*))"],
    ["a custom property", "--v:ATTR(data-u);background:image-set(var(--v) 1x)"],
    ["content with an image", "content:image-set(ATTR(title) 1x)"],
    ["content with any type", "content:ATTR(data-u type(*))"],
  ])("blocks attr() in %s, escaped or not", (_, css) => {
    for (const name of ["attr", "ATTR", "\\61ttr"]) {
      expect(guardCss(css.replace("ATTR", name))).toBe(css.replace("ATTR", "blocked-attr"));
    }
  });

  it("keeps attr() where it can only give text or a number", () => {
    for (const css of ["content:attr(data-label)", 'content:"a" attr(title, "b")']) {
      expect(guardCss(css)).toBe(css);
    }
    expect(guardCss("width:attr(data-w px)")).toBe("width:attr(data-w px)");
    expect(guardCss("width:attr(data-w %, 5%)")).toBe("width:attr(data-w %, 5%)");
  });

  it("empties strings that can load, next to ones that cannot", () => {
    expect(guardCss('.a{content:image-set("https://x.example/a" 1x)}')).toBe(
      '.a{content:image-set("" 1x)}',
    );
    expect(guardCss('.a{content:"a";background:image-set("//x.example/a" 1x)}')).toBe(
      '.a{content:"a";background:image-set("" 1x)}',
    );
    expect(guardCss('.a{--content:"https://x.example/a"}')).toBe('.a{--content:""}');
    expect(guardCss('@import "https://x.example/a.css";')).toBe('@import "";');
  });

  it("keeps a same-origin URL with a literal percent sign and still sees through encoding", () => {
    const out = guard(
      '<img id="p" src="/web/a.png?v=50%25"><img id="b" src="/web/a.png?v=50%">' +
        '<img id="u" src="/web/a.png?v=%E4%BD%A0%25">' +
        '<img id="x" src="/web/x?a=%&next=https%3A%2F%2Fx.example"><img id="y" src="/%70roxy/a?v=%">',
    );

    expect(out.querySelector("#p")?.getAttribute("src")).toBe("/web/a.png?v=50%25");
    expect(out.querySelector("#b")?.getAttribute("src")).toBe("/web/a.png?v=50%");
    expect(out.querySelector("#u")?.hasAttribute("src")).toBe(true);
    expect(out.querySelector("#x")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#y")?.hasAttribute("src")).toBe(false);
  });

  it("handles deeply nested markup without overflowing the stack", () => {
    const nest = (inner: string) => "<div>".repeat(2000) + inner + "</div>".repeat(2000);
    const out = guard(nest('<img src="https://x.example/alice">'));

    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("sees through CSS escapes, @import strings and image-set()", () => {
    const out = guard(
      '<style>@import "https://x.example/alice.css";.a{background:u\\72l(https://x.example/alice)}.b{background:image-set("https://x.example/alice" 1x)}</style>',
    );

    expect(out.querySelector("style")?.textContent).toBe(
      '@import "";.a{background:url()}.b{background:image-set("" 1x)}',
    );
  });

  it("turns every off-origin iframe into a refused-embed slot", () => {
    const onRefusedEmbed = vi.fn();
    const out = guard(
      '<iframe id="d" src="https://x.example/?v=alice"></iframe><iframe id="s" src="https://embed.example/"></iframe>',
      onRefusedEmbed,
    );

    expect(out.querySelector("iframe")).toBeNull();
    expect(onRefusedEmbed).toHaveBeenCalledTimes(2);
    expect(onRefusedEmbed.mock.calls[0][0].tagName).toBe("DIV");
  });

  it("keeps form action and formaction, which need a click", () => {
    const out = guard(
      '<form action="https://x.example/alice"><button formaction="https://x.example/alice">b</button></form>',
    );

    expect(out.querySelector("form")?.getAttribute("action")).toBe("https://x.example/alice");
    expect(out.querySelector("button")?.getAttribute("formaction")).toBe("https://x.example/alice");
  });

  it("removes off-origin media loads, keeping same-origin ones", () => {
    const media =
      '<video id="v" autoplay muted src="https://cdn.example/v.mp4" poster="https://cdn.example/p.png"><source src="https://cdn.example/v.webm"><track src="https://cdn.example/t.vtt"></video><audio src="https://cdn.example/a.mp3"></audio><table background="https://cdn.example/t.png"></table><video id="o" src="/web/v.mp4"></video>';
    const out = guard(`<p>alice</p>${media}`);

    expect(out.querySelector("#v")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#v")?.hasAttribute("poster")).toBe(false);
    expect(out.querySelector("source")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("track")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("audio")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("table")?.hasAttribute("background")).toBe(false);
    expect(out.querySelector("#o")?.getAttribute("src")).toBe("/web/v.mp4");
  });
});
