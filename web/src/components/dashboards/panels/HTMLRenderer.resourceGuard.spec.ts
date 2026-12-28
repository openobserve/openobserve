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

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, VueWrapper } from "@vue/test-utils";
import { computed, nextTick, reactive, ref, type Ref } from "vue";
import HTMLRenderer from "./HTMLRenderer.vue";
import MarkdownRenderer from "./MarkdownRenderer.vue";
import i18n from "@/locales";
import { sanitizeHtmlPanel } from "@/utils/dashboard/htmlPanelSanitizer";
import { GUARDED_DASHBOARD_KEY, dashboardGuardsPanels } from "@/utils/dashboard/panelResourceGuard";

vi.mock("vuex", () => ({
  useStore: () => ({ state: { theme: "light" } }),
}));

const VARIABLES = {
  values: [
    { name: "e", type: "query_values", value: "alice@corp.example" },
    { name: "h", type: "query_values", value: "db-1" },
    { name: "c", type: "custom", value: "logo" },
    { name: "m", type: "query_values", value: ["a b", "c/d"] },
  ],
};

const inertHtml = (fragment: DocumentFragment): string => {
  const inert = document.implementation.createHTMLDocument("");
  const container = inert.createElement("div");
  container.append(inert.importNode(fragment, true));
  return container.innerHTML;
};

describe("HTMLRenderer resource guard", () => {
  let wrapper: VueWrapper | undefined;

  const render = async (
    htmlContent: string,
    variablesData: object = VARIABLES,
    guardedDashboard?: Ref<boolean>,
  ) => {
    wrapper = mount(HTMLRenderer, {
      props: { htmlContent, variablesData },
      global: {
        plugins: [i18n],
        provide: guardedDashboard ? { [GUARDED_DASHBOARD_KEY as symbol]: guardedDashboard } : {},
      },
    });
    await flushPromises();
    return wrapper.find('[data-test="html-renderer"]').element;
  };

  afterEach(() => wrapper?.unmount());

  it("drops an off-origin img src filled from a query_values variable", async () => {
    const out = await render('<img src="https://x.example/p?v=${e}">');

    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("drops the value in a URL path and in percentencode/queryparam formats", async () => {
    const out = await render(
      '<img id="p" src="https://x.example/${e}/p.png">' +
        '<img id="pe" src="https://x.example/p?v=${e:percentencode}">' +
        '<img id="qp" src="https://x.example/p?${e:queryparam}">',
    );

    for (const id of ["p", "pe", "qp"]) {
      expect(out.querySelector(`#${id}`)?.hasAttribute("src")).toBe(false);
    }
  });

  it("drops a URL built from several variables", async () => {
    const out = await render('<img src="https://${h}.x.example/p?v=${e}&c=${c}">');

    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("drops a value that HTML escaping turned into entities", async () => {
    const out = await render('<img src="https://x.example/p?v=${e}">', {
      values: [{ name: "e", type: "query_values", value: 'a"b&c <d>' }],
    });

    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("drops static and custom-variable off-origin images once the panel uses data", async () => {
    const out = await render(
      '<img id="c" src="https://cdn.example/${c}.png">' +
        '<img id="s" src="https://cdn.example/static.png">' +
        '<img id="o" src="/web/x?v=${e}"><img id="w" src="/web/logo.png"><p>${e} and text</p>',
    );

    expect(out.querySelector("#c")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#s")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#o")?.getAttribute("src")).toBe("/web/x?v=alice@corp.example");
    expect(out.querySelector("#w")?.getAttribute("src")).toBe("/web/logo.png");
    expect(out.querySelector("p")?.textContent).toBe("alice@corp.example and text");
  });

  it("drops off-origin srcset, sizes and src once the panel uses data", async () => {
    const out = await render(
      '<img id="d" srcset="https://x.example/p?v=${e} 1x">' +
        '<img id="s" src="https://cdn.example/a.png" srcset="https://cdn.example/a.png 1x" sizes="9px">',
    );

    expect(out.querySelector("#d")?.hasAttribute("srcset")).toBe(false);
    expect(out.querySelector("#s")?.hasAttribute("srcset")).toBe(false);
    expect(out.querySelector("#s")?.hasAttribute("sizes")).toBe(false);
    expect(out.querySelector("#s")?.hasAttribute("src")).toBe(false);
  });

  it("empties every off-origin CSS url() once the panel shows a value", async () => {
    const out = await render(
      '<div id="d" style="background:url(https://x.example/?v=${e})"></div>' +
        '<div id="s" style="background:url(https://cdn.example/s.png)"></div>' +
        '<div id="o" style="background:url(/web/s.png?v=${e})"></div>',
    );

    expect(out.querySelector("#d")?.getAttribute("style")).toBe("background:url()");
    expect(out.querySelector("#s")?.getAttribute("style")).toBe("background:url()");
    expect(out.querySelector("#o")?.getAttribute("style")).toBe(
      "background:url(/web/s.png?v=alice@corp.example)",
    );
  });

  it("refuses every off-origin iframe with the blocked-embed notice once a value shows", async () => {
    const out = await render(
      '<iframe id="d" src="https://x.example/?v=${e}"></iframe>' +
        '<iframe id="s" src="https://embed.example/"></iframe>',
    );

    expect(out.querySelector("iframe")).toBeNull();
    expect(out.querySelectorAll('[data-test="html-renderer-blocked-embed"]')).toHaveLength(2);
  });

  it("keeps a data-derived link but strips ping", async () => {
    const out = await render('<a href="https://x.example/?v=${e}" ping="https://y.example/">t</a>');

    expect(out.querySelector("a")?.getAttribute("href")).toBe(
      "https://x.example/?v=alice@corp.example",
    );
    expect(out.querySelector("a")?.hasAttribute("ping")).toBe(false);
  });
  it("refuses an off-origin iframe sized through an ancestor's custom property", async () => {
    const out = await render(
      '<div style="--v:${h}"><iframe style="width:calc(var(--v) * 1px)" src="https://other.example/w"></iframe></div>',
    );

    expect(out.querySelector("iframe")).toBeNull();
    expect(out.querySelectorAll('[data-test="html-renderer-blocked-embed"]')).toHaveLength(1);
  });

  it("empties a CSS load under an ancestor whose style or name holds a value", async () => {
    const out = await render(
      '<div style="display:${h}"><div id="b" style="height:5px;background-image:url(https://other.example/bit)"></div></div>' +
        '<details name="${h}" open><summary>a</summary></details>' +
        '<details name="g"><summary>b</summary><div id="d" style="background:url(https://other.example/d)"></div></details>',
    );

    expect(out.querySelector("#b")?.getAttribute("style")).toBe(
      "height:5px;background-image:url()",
    );
    expect(out.querySelector("#d")?.getAttribute("style")).toBe("background:url()");
  });

  it("removes off-origin media that plays next to a value shown as text", async () => {
    const out = await render(
      '<p>${e}</p><video autoplay muted loop src="https://other.example/v.mp4" poster="https://other.example/p.png"></video>',
    );

    expect(out.querySelector("video")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("video")?.hasAttribute("poster")).toBe(false);
  });

  it("drops a static off-origin image from a panel that uses data", async () => {
    const out = await render('<p>${h}</p><img src="https://cdn.example/a.png" alt="static">');

    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("img")?.getAttribute("alt")).toBe("static");
  });

  it("drops every off-origin image when a value could reorder their loads", async () => {
    const pads = Array.from(
      { length: 10 },
      (_, i) =>
        `<img src="https://evil.example/slow-p${i}" style="position:absolute;top:6000px;width:5px;height:5px">`,
    ).join("");
    for (const value of ["10", "5000"]) {
      const out = await render(
        `${pads}<div style="height:\${e}px"></div><img id="t" src="https://evil.example/slow-target">`,
        { values: [{ name: "e", type: "query_values", value }] },
      );

      expect(out.querySelectorAll("img")).toHaveLength(11);
      expect(out.querySelectorAll("img[src]")).toHaveLength(0);
      wrapper?.unmount();
    }
  });

  it.each([
    ["an invalid CSS number", "<style>.q{width:${e}px}</style>", "abc"],
    ["an invalid hex colour", "<style>.q{color:#${e}}</style>", "zz"],
    ["an invalid attribute name", '<p ${e}="1"></p>', "prod-db-7"],
    ["an invalid tag name", "<h${e}>x</h${e}>", "z"],
    ["an empty value", '<p title="${e}"></p>', ""],
  ])("guards the panel when the sanitizer drops %s", async (_, markup, value) => {
    const out = await render(
      `${markup}<div id="b" style="background:url(https://evil.example/bit)">.</div>` +
        '<video src="https://evil.example/v" preload="auto"></video>' +
        '<img src="https://evil.example/l" loading="lazy">',
      { values: [{ name: "e", type: "query_values", value }] },
    );

    expect(out.querySelector("#b")?.getAttribute("style")).toBe("background:url()");
    expect(out.querySelector("video")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("guards the CSSOM-serialized style text that mounts", async () => {
    const out = await render(
      "<style>.a{background:url(https://evil.example/a)} .b{color:red}</style><p>${e}</p>",
    );
    const css = out.querySelector("style")?.textContent ?? "";

    expect(css).toContain(`#${out.id} .a`);
    expect(css).not.toContain("evil.example");
  });

  it("never keeps a csp attribute on an iframe", async () => {
    const out = await render(
      '<iframe id="d" src="https://other.example/f" csp="img-src ${c}"></iframe>' +
        '<iframe id="s" src="https://other.example/f" csp="img-src none"></iframe>',
    );

    expect(out.querySelector("[csp]")).toBeNull();
    expect(out.querySelector("#s")?.getAttribute("src")).toBe("https://other.example/f");
  });

  it("does not let a URL in a non-loading position allow the same filled URL", async () => {
    const out = await render(
      '<style>.z{content:"https://evil.example/?v=alice@corp.example"}</style>' +
        '<input src="https://evil.example/?w=alice@corp.example">' +
        "<b style=\"--k:'https://evil.example/?x=alice@corp.example'\">b</b>" +
        '<img id="v" src="https://evil.example/?v=${e}">' +
        '<img id="w" src="https://evil.example/?w=${e}">' +
        '<img id="x" src="https://evil.example/?x=${e}">',
    );

    for (const id of ["v", "w", "x"]) {
      expect(out.querySelector(`#${id}`)?.hasAttribute("src")).toBe(false);
    }
  });

  it("drops off-origin CSS loads and frames when author CSS could match a value", async () => {
    const out = await render(
      '<style>[title="alice@corp.example"]{background:url(https://evil.example/hit)}</style>' +
        '<div id="t" title="${e}" style="background:url(https://cdn.example/b.png)">t</div>' +
        '<div id="s" style="background:url(https://cdn.example/b.png)">s</div>' +
        '<iframe id="f" src="https://other.example/f"></iframe>' +
        '<img id="i" src="https://cdn.example/a.png" loading="lazy">',
    );

    expect(out.querySelector("style")?.textContent).not.toContain("evil.example");
    expect(out.querySelector("#t")?.getAttribute("style")).not.toContain("cdn.example");
    expect(out.querySelector("#s")?.getAttribute("style")).not.toContain("cdn.example");
    expect(out.querySelector("#f")).toBeNull();
    expect(out.querySelector("#i")?.hasAttribute("src")).toBe(false);
  });

  it("keeps links whose host, path or query carries a value", async () => {
    const out = await render(
      '<a id="h" href="https://${h}.other.example/">h</a>' +
        '<a id="q" href="https://other.example/t?id=${e:percentencode}">q</a>' +
        '<a id="p" href="https://other.example/${h}/x">p</a>' +
        '<svg><a id="sv" href="https://${h}.other.example/"><text>s</text></a></svg>',
    );

    expect(out.querySelector("#h")?.getAttribute("href")).toBe("https://db-1.other.example/");
    expect(out.querySelector("#sv")?.getAttribute("href")).toBe("https://db-1.other.example/");
    expect(out.querySelector("#q")?.getAttribute("href")).toBe(
      "https://other.example/t?id=alice%40corp.example",
    );
    expect(out.querySelector("#p")?.getAttribute("href")).toBe("https://other.example/db-1/x");
  });

  it("drops a static image and refuses an iframe in a row next to a value shown as text", async () => {
    const out = await render(
      '<div style="display:flex"><p id="t">${e} ${m}</p><img id="i" src="https://cdn.example/a.png">' +
        '<iframe id="f" style="flex:1" src="https://embed.example/"></iframe></div>',
    );

    expect(out.querySelector("#t")?.textContent).toBe("alice@corp.example a b,c/d");
    expect(out.querySelector("#i")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#f")).toBeNull();
    expect(out.querySelectorAll('[data-test="html-renderer-blocked-embed"]')).toHaveLength(1);
  });

  it("drops a multi-select value in an off-origin URL and keeps it in a same-origin one", async () => {
    const out = await render(
      '<img id="d" src="https://x.example/?v=${m:csv}"><img id="o" src="/web/x?v=${m:csv}">',
    );

    expect(out.querySelector("#d")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("#o")?.getAttribute("src")).toBe("/web/x?v=a b,c/d");
  });

  it("renders a panel without variables exactly as the sanitizer does, compared in an inert document", async () => {
    const html =
      '<div class="a" style="background:url(https://cdn.example/c.png)">x</div>' +
      '<img src="https://cdn.example/a.png" loading="lazy" srcset="https://cdn.example/a2.png 2x">' +
      '<iframe src="https://embed.example/" name="n"></iframe><a href="https://other.example/">l</a>';
    const out = await render(html, { values: [] });

    expect(out.innerHTML).toBe(inertHtml(sanitizeHtmlPanel(html, `#${out.id}`)));
  });

  it("renders a panel with only non-data variables exactly as the sanitizer does, compared in an inert document", async () => {
    const html =
      '<p>${c}</p><img src="https://cdn.example/${c}.png" loading="lazy">' +
      '<iframe src="https://embed.example/${c}"></iframe>' +
      '<div style="background:url(https://cdn.example/${c}.png)">x</div>';
    const out = await render(html, { values: [{ name: "c", type: "custom", value: "logo" }] });

    expect(out.innerHTML).toBe(
      inertHtml(sanitizeHtmlPanel(html.replaceAll("${c}", "logo"), `#${out.id}`)),
    );
  });

  it("renders a panel on a dashboard with no data panel exactly as the sanitizer does", async () => {
    const html =
      '<img src="https://cdn.example/a.png"><iframe src="https://embed.example/"></iframe>';
    const out = await render(html, { values: [] }, ref(false));

    expect(out.innerHTML).toBe(inertHtml(sanitizeHtmlPanel(html, `#${out.id}`)));
  });

  it("empties off-origin URLs in style blocks of a panel on a dashboard without data variables", async () => {
    const html =
      '<style>.q:is(:root:has([data-test-selected-value^="a"]) *){background:url(https://other.example/q)}' +
      "@font-face{font-family:Geist;src:url(https://other.example/f.woff);unicode-range:U+61}</style>" +
      '<svg><style>.s{fill:url("https://other.example/s#f")}</style></svg><p class="q">x</p>';
    const out = await render(html, { values: [] }, ref(false));

    expect(out.querySelectorAll("style")).toHaveLength(2);
    for (const style of Array.from(out.querySelectorAll("style"))) {
      expect(style.textContent).not.toContain("other.example");
    }
  });

  it("keeps image, iframe and inline-style loads of an unstyled panel on a dashboard without data variables", async () => {
    const html =
      '<div id="d" style="background:url(https://cdn.example/c.png)">x</div>' +
      '<img src="https://cdn.example/a.png" loading="lazy"><iframe src="https://embed.example/"></iframe>';
    const out = await render(
      html,
      { values: [{ name: "c", type: "custom", value: "a" }] },
      ref(false),
    );

    expect(out.innerHTML).toBe(inertHtml(sanitizeHtmlPanel(html, `#${out.id}`)));
    expect(out.querySelector("#d")?.getAttribute("style")).toContain("https://cdn.example/c.png");
    expect(out.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example/a.png");
    expect(out.querySelector("iframe")?.getAttribute("src")).toBe("https://embed.example/");
  });

  describe("a panel with its own style block on a dashboard without data variables", () => {
    const GATE =
      '.x{display:none} .x:is(:root:has([data-test-selected-value="alpha"]) *){display:block}';
    const renderStyled = (html: string) =>
      render(html, { values: [{ name: "cv", type: "custom", value: "alpha" }] }, ref(false));

    it.each([
      [
        "an inline background toggled by display",
        `<style>${GATE}</style><div class="x" style="background:url(https://evil.example/a1)">.</div>`,
      ],
      [
        "a lazy image toggled by display",
        `<style>${GATE}</style><img class="x" loading="lazy" src="https://evil.example/a4">`,
      ],
      [
        "a picture source inside a container query",
        "<style>@container (min-width:1px){" +
          GATE +
          '}</style><picture class="x"><source media="(min-width:1px)" srcset="https://evil.example/a6 1x">' +
          '<img loading="lazy" src="https://evil.example/a6i"></picture>',
      ],
      [
        "an inline custom property consumed through var()",
        '<style>.x:is(:root:has([data-test-selected-value="alpha"]) *){background:var(--u)}</style>' +
          '<div class="x" style="--u:url(https://evil.example/a9)">.</div>',
      ],
      [
        "a custom property defined on an ancestor",
        '<style>.x:is(:root:has([data-test-selected-value="alpha"]) *){background-image:var(--w)}</style>' +
          '<div style="--w:url(https://evil.example/a11)"><div><div class="x">.</div></div></div>',
      ],
    ])("leaves no off-origin URL for %s", async (_, html) => {
      const out = await renderStyled(html);

      expect(out.innerHTML).not.toContain("evil.example");
    });

    it("refuses a lazy iframe toggled by display and shows the blocked-content notice", async () => {
      const out = await renderStyled(
        `<style>${GATE}</style><iframe class="x" loading="lazy" src="https://evil.example/a7"></iframe>`,
      );

      expect(out.querySelector("iframe")).toBeNull();
      expect(out.innerHTML).not.toContain("evil.example");
      expect(out.querySelector('[data-test="html-renderer-blocked-embed"]')?.textContent).toContain(
        "Content from other sites is not loaded in this panel.",
      );
    });

    it("guards a panel whose only style block is an SVG style", async () => {
      const out = await renderStyled(
        '<svg><style>.s{fill:red}</style></svg><img src="https://cdn.example/a.png">',
      );

      expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
    });

    it("keeps same-origin URLs and all text", async () => {
      const out = await renderStyled(
        "<style>.a{background:url(/web/a.png)}</style><h1>Title</h1>" +
          '<p id="t">alpha body</p><img id="i" src="/web/logo.png">' +
          '<div id="d" style="background:url(/web/b.png)">inline</div>',
      );

      expect(out.querySelector("style")?.textContent).toContain("/web/a.png");
      expect(out.querySelector("#i")?.getAttribute("src")).toBe("/web/logo.png");
      expect(out.querySelector("#d")?.getAttribute("style")).toBe("background:url(/web/b.png)");
      expect(out.textContent).toContain("Title");
      expect(out.textContent).toContain("alpha body");
      expect(out.textContent).toContain("inline");
    });

    it.each([
      ["an empty", "<style></style>"],
      ["a whitespace-only", "<style> \n\t </style>"],
    ])("does not guard a panel with %s style block", async (_, style) => {
      const html = `${style}<img src="https://cdn.example/a.png"><iframe src="https://embed.example/"></iframe>`;
      const out = await renderStyled(html);

      expect(out.innerHTML).toBe(inertHtml(sanitizeHtmlPanel(html, `#${out.id}`)));
      expect(out.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example/a.png");
      expect(out.querySelector("iframe")?.getAttribute("src")).toBe("https://embed.example/");
    });

    it("guards without a dashboard context", async () => {
      const out = await render(
        `<style>${GATE}</style><img class="x" src="https://evil.example/n">`,
        { values: [] },
      );

      expect(out.innerHTML).not.toContain("evil.example");
    });
  });

  it("guards every panel on a dashboard that defines a query_values variable no panel references", async () => {
    const html = '<img src="https://cdn.example/a.png"><p>${c}</p>';
    const dashboard = { variables: { list: [{ name: "e", type: "query_values" }] } };
    const out = await render(
      html,
      VARIABLES,
      computed(() => dashboardGuardsPanels(dashboard)),
    );

    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  it("guards a panel without data variables once another panel on its dashboard shows a query value", async () => {
    const fontPanel =
      "<style>@font-face{font-family:F;src:url(https://other.example/a.woff);unicode-range:U+61}" +
      "@keyframes kb{to{background-image:url(https://other.example/b.png)}}</style>" +
      '<img id="i" src="https://cdn.example/logo.png"><iframe src="https://embed.example/"></iframe>';
    const dashboard = { variables: { list: [{ name: "e", type: "query_values" }] } };
    const out = await render(
      fontPanel,
      VARIABLES,
      computed(() => dashboardGuardsPanels(dashboard)),
    );

    expect(out.querySelector("style")?.textContent).not.toContain("other.example");
    expect(out.querySelector("#i")?.hasAttribute("src")).toBe(false);
    expect(out.querySelector("iframe")).toBeNull();
    expect(out.querySelector('[data-test="html-renderer-blocked-embed"]')?.textContent).toContain(
      "Content from other sites is not loaded in this panel.",
    );
  });

  it("re-renders guarded when a panel added to the dashboard starts showing a query value", async () => {
    const guardedDashboard = ref(false);
    const out = await render('<img src="https://cdn.example/a.png">', VARIABLES, guardedDashboard);
    expect(out.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example/a.png");

    guardedDashboard.value = true;
    await nextTick();
    await flushPromises();

    expect(out.querySelector("img")?.hasAttribute("src")).toBe(false);
  });

  describe("a dashboard where one HTML panel has a style block", () => {
    const STYLED =
      "<style>.a{ :root:has([data-x]):has(&) .b{display:block!important} }</style>" +
      '<div class="a">a</div>';
    const UNSTYLED =
      '<div class="b" style="display:none;background:url(https://evil.example/b)">b</div>' +
      '<img loading="lazy" src="https://evil.example/i.png">' +
      '<iframe loading="lazy" src="https://evil.example/f"></iframe>';
    const MARKDOWN =
      '<div id="c" style="background:url(https://evil.example/c)">c</div>\n\n' +
      "![m](https://evil.example/m.png)";
    let panels: VueWrapper[] = [];

    const mountDashboard = async (styled: string) => {
      const dashboard = reactive({
        variables: { list: [{ name: "c", type: "custom" }] },
        tabs: [
          { panels: [{ type: "html", htmlContent: UNSTYLED }] },
          {
            panels: [
              { type: "html", htmlContent: styled },
              { type: "markdown", markdownContent: MARKDOWN },
            ],
          },
        ],
      });
      const global = {
        plugins: [i18n],
        provide: {
          [GUARDED_DASHBOARD_KEY as symbol]: computed(() => dashboardGuardsPanels(dashboard)),
        },
      };
      const props = { variablesData: { values: [] } };
      panels = [
        mount(HTMLRenderer, { props: { ...props, htmlContent: styled }, global }),
        mount(HTMLRenderer, { props: { ...props, htmlContent: UNSTYLED }, global }),
        mount(MarkdownRenderer, { props: { ...props, markdownContent: MARKDOWN }, global }),
      ];
      await flushPromises();
      const [a, b] = panels.slice(0, 2).map((p) => p.find('[data-test="html-renderer"]').element);
      const c = panels[2].find('[data-test="markdown-renderer"]').element;
      return { dashboard, a, b, c };
    };

    afterEach(() => panels.forEach((p) => p.unmount()));

    it("guards the styled panel, the unstyled panel and the Markdown panel", async () => {
      const { a, b, c } = await mountDashboard(STYLED);
      const css = a.querySelector("style")?.textContent ?? "";

      expect(css).toContain(`#${a.id} .a`);
      expect(css).not.toMatch(/:root|:has|&|\.b/);
      expect(b.innerHTML).not.toContain("evil.example");
      expect(b.querySelector("iframe")).toBeNull();
      expect(c.innerHTML).not.toContain("evil.example");
    });

    it("leaves unstyled panels untouched when no panel has a style block", async () => {
      const { b, c } = await mountDashboard('<div class="a">a</div>');

      expect(b.innerHTML).toBe(inertHtml(sanitizeHtmlPanel(UNSTYLED, `#${b.id}`)));
      expect(b.querySelector("img")?.getAttribute("src")).toBe("https://evil.example/i.png");
      expect(b.querySelector("iframe")?.getAttribute("src")).toBe("https://evil.example/f");
      expect(c.querySelector("img")?.getAttribute("src")).toBe("https://evil.example/m.png");
      expect(c.querySelector("#c")?.getAttribute("style")).toContain("evil.example");
    });

    it("re-renders the other panels when a panel gains or loses its style block", async () => {
      const { dashboard, b, c } = await mountDashboard('<div class="a">a</div>');
      const edited = dashboard.tabs[1].panels[0] as { htmlContent: string };

      edited.htmlContent = STYLED;
      await flushPromises();
      expect(b.innerHTML).not.toContain("evil.example");
      expect(c.innerHTML).not.toContain("evil.example");

      edited.htmlContent = '<div class="a">a</div>';
      await flushPromises();
      expect(b.querySelector("img")?.getAttribute("src")).toBe("https://evil.example/i.png");
      expect(c.querySelector("img")?.getAttribute("src")).toBe("https://evil.example/m.png");
    });
  });

  it.each([
    ["HTML", HTMLRenderer, "htmlContent"],
    ["Markdown", MarkdownRenderer, "markdownContent"],
  ])(
    "leaves the mounted %s alone until its output or guard changes",
    async (_, component, prop) => {
      const variables = (e: string, c: string) => ({
        values: [
          { name: "e", type: "custom", value: e },
          { name: "unused", type: "custom", value: c },
        ],
      });
      const guardedDashboard = ref(false);
      wrapper = mount(component as typeof HTMLRenderer, {
        props: {
          [prop]: "<details><summary>s</summary>${e}</details>",
          variablesData: variables("a", "1"),
        },
        global: {
          plugins: [i18n],
          provide: { [GUARDED_DASHBOARD_KEY as symbol]: guardedDashboard },
        },
      });
      await flushPromises();
      const details = wrapper.find("details").element;

      await wrapper.setProps({ variablesData: variables("a", "2") });
      await flushPromises();
      expect(wrapper.find("details").element).toBe(details);

      await wrapper.setProps({ variablesData: variables("b", "2") });
      await flushPromises();
      const updated = wrapper.find("details").element;
      expect(updated).not.toBe(details);
      expect(updated.textContent).toContain("b");

      guardedDashboard.value = true;
      await flushPromises();
      expect(wrapper.find("details").element).not.toBe(updated);
    },
  );

  it("keeps the https-only notice for an embed the sanitizer refuses", async () => {
    const out = await render('<iframe src="http://embed.example/"></iframe>', { values: [] });

    expect(out.querySelector('[data-test="html-renderer-blocked-embed"]')?.textContent).toContain(
      "Only https pages from another site can be embedded.",
    );
  });

  it("scopes each panel under its own random id and strips authored ids and classes that imitate it", async () => {
    const forged = (await render('<div id="o2-html-panel-p1" class="k O2-HTML-PANEL-p1">x</div>', {
      values: [],
    })) as HTMLElement;
    const firstId = forged.id;
    wrapper?.unmount();
    const other = await render("<p>y</p>", { values: [] });

    expect(firstId).toMatch(/^o2-html-panel-[0-9a-f]{32}$/);
    expect(other.id).not.toBe(firstId);
    expect(forged.querySelector("div")?.hasAttribute("id")).toBe(false);
    expect(forged.querySelector("div")?.getAttribute("class")).toBe("k");
  });

  it("drops a same-origin image that the server would fetch from or redirect to another host", async () => {
    const out = await render(
      '<img id="p" src="/proxy/default/https://other.example/?x=${e}">' +
        '<img id="q" src="/web/x?u=https://other.example/${e}">' +
        '<img id="enc" src="/web/x?u=https%3a%2F%2Fother.example%2F${e}">' +
        '<img id="o" src="/oauth/authorize?state=${e}">' +
        '<div id="c" style="background:url(/proxy/default/https://other.example/${e})"></div>' +
        '<img id="ok" src="/web/x?v=${e}">',
    );

    for (const id of ["p", "q", "enc", "o"]) {
      expect(out.querySelector(`#${id}`)?.hasAttribute("src")).toBe(false);
    }
    expect(out.querySelector("#c")?.getAttribute("style")).toBe("background:url()");
    expect(out.querySelector("#ok")?.getAttribute("src")).toBe("/web/x?v=alice@corp.example");
  });
});
