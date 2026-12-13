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
import HTMLRenderer from "./HTMLRenderer.vue";
import i18n from "@/locales";

vi.mock("vuex", () => ({
  useStore: () => ({ state: { theme: "light" } }),
}));

const VARIABLES = {
  values: [
    { name: "e", type: "query_values", value: "alice@corp.example" },
    { name: "h", type: "query_values", value: "db-1" },
    { name: "c", type: "custom", value: "logo" },
  ],
};

describe("HTMLRenderer resource guard", () => {
  let wrapper: VueWrapper | undefined;

  const render = async (htmlContent: string, variablesData: object = VARIABLES) => {
    wrapper = mount(HTMLRenderer, {
      props: { htmlContent, variablesData },
      global: { plugins: [i18n] },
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

  it("keeps custom-variable, static and same-origin URLs", async () => {
    const out = await render(
      '<img id="c" src="https://cdn.example/${c}.png">' +
        '<img id="s" src="https://cdn.example/static.png">' +
        '<img id="o" src="/web/x?v=${e}">',
    );

    expect(out.querySelector("#c")?.getAttribute("src")).toBe("https://cdn.example/logo.png");
    expect(out.querySelector("#s")?.getAttribute("src")).toBe("https://cdn.example/static.png");
    expect(out.querySelector("#o")?.getAttribute("src")).toBe("/web/x?v=alice@corp.example");
  });

  it("drops a data-derived srcset and keeps a static one", async () => {
    const out = await render(
      '<img id="d" srcset="https://x.example/p?v=${e} 1x">' +
        '<img id="s" srcset="https://cdn.example/a.png 1x">',
    );

    expect(out.querySelector("#d")?.hasAttribute("srcset")).toBe(false);
    expect(out.querySelector("#s")?.getAttribute("srcset")).toBe("https://cdn.example/a.png 1x");
  });

  it("empties a data-derived CSS url() and keeps a static one", async () => {
    const out = await render(
      "<style>.a{background:url(https://x.example/?v=${e})}.b{background:url(https://cdn.example/s.png)}</style>" +
        '<div id="d" style="background:url(https://x.example/?v=${e})"></div>',
    );

    const css = out.querySelector("style")?.textContent ?? "";
    expect(css).not.toContain("x.example");
    expect(css).toContain("https://cdn.example/s.png");
    expect(out.querySelector("#d")?.getAttribute("style")).toBe("background:url()");
  });

  it("refuses a data-derived iframe with the blocked-embed notice and keeps a static one", async () => {
    const out = await render(
      '<iframe id="d" src="https://x.example/?v=${e}"></iframe>' +
        '<iframe id="s" src="https://embed.example/"></iframe>',
    );

    expect(out.querySelector("#d")).toBeNull();
    expect(out.querySelector("#s")?.getAttribute("src")).toBe("https://embed.example/");
    expect(out.querySelectorAll('[data-test="html-renderer-blocked-embed"]')).toHaveLength(1);
  });

  it("keeps a data-derived link but strips ping", async () => {
    const out = await render('<a href="https://x.example/?v=${e}" ping="https://y.example/">t</a>');

    expect(out.querySelector("a")?.getAttribute("href")).toBe(
      "https://x.example/?v=alice@corp.example",
    );
    expect(out.querySelector("a")?.hasAttribute("ping")).toBe(false);
  });
});
