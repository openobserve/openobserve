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

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mount, VueWrapper, flushPromises } from "@vue/test-utils";
import DOMPurify from "dompurify";
import HTMLRenderer from "./HTMLRenderer.vue";
import i18n from "@/locales";
import { htmlPanelPurifier } from "@/utils/dashboard/htmlPanelSanitizer";

// Mock external dependencies.
// Mutable hoisted state so individual tests can drive the theme that
// useTheme() -> useStore() reads (the component no longer exposes `store`).
const mockStoreState = vi.hoisted(() => ({ theme: "light" }));
vi.mock("vuex", () => ({
  useStore: () => ({
    state: mockStoreState,
  }),
}));

vi.mock("@/utils/dashboard/variables/variablesUtils", () => ({
  escapeHtmlValue: vi.fn((value) => value),
  processVariableContent: vi.fn((content, variables) => {
    // Simple mock implementation that replaces {{variable}} patterns
    if (!content || typeof content !== "string") return content;

    let processedContent = content;
    for (const [key, value] of Object.entries(variables || {})) {
      const regex = new RegExp(`{{\\s*${key}\\s*}}`, "g");
      processedContent = processedContent.replace(regex, String(value));
    }
    return processedContent;
  }),
}));

const addHookSpy = vi.spyOn(DOMPurify, "addHook");
const sanitizeSpy = vi.spyOn(htmlPanelPurifier, "sanitize");

describe("HTMLRenderer", () => {
  let wrapper: VueWrapper<any>;

  const createWrapper = (props = {}) => {
    return mount(HTMLRenderer, {
      props,
      global: {
        plugins: [i18n],
      },
    });
  };

  beforeEach(() => {
    if (typeof (DOMPurify as any).removeAllHooks === "function") {
      (DOMPurify as any).removeAllHooks();
    }

    addHookSpy.mockClear();
    sanitizeSpy.mockClear();
    vi.clearAllMocks();
    mockStoreState.theme = "light";
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  describe("Component Initialization", () => {
    it("should render correctly with default props", () => {
      wrapper = createWrapper();

      expect(wrapper.exists()).toBe(true);
      expect(wrapper.find('[data-test="html-renderer"]').exists()).toBe(true);
    });

    it("should have correct component name", () => {
      wrapper = createWrapper();

      expect(wrapper.vm.$options.name).toBe("HTMLRenderer");
    });

    it("should initialize with default prop values", () => {
      wrapper = createWrapper();

      expect(wrapper.props("htmlContent")).toBe("");
      expect(wrapper.props("variablesData")).toEqual({});
    });

    it("should accept custom prop values", () => {
      const customProps = {
        htmlContent: "<h1>Test Content</h1>",
        variablesData: { title: "Test Title" },
      };

      wrapper = createWrapper(customProps);

      expect(wrapper.props("htmlContent")).toBe("<h1>Test Content</h1>");
      expect(wrapper.props("variablesData")).toEqual({ title: "Test Title" });
    });
  });

  describe("HTML Content Rendering", () => {
    it("should render empty content by default", () => {
      wrapper = createWrapper();

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.exists()).toBe(true);
      expect(rendererElement.text()).toBe("");
    });

    it("should render provided HTML content", () => {
      wrapper = createWrapper({
        htmlContent: "<h1>Test Heading</h1><p>Test paragraph</p>",
      });

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.html()).toContain("<h1>Test Heading</h1>");
      expect(rendererElement.html()).toContain("<p>Test paragraph</p>");
    });

    it("should update content when htmlContent prop changes", async () => {
      wrapper = createWrapper({
        htmlContent: "<p>Initial content</p>",
      });

      expect(wrapper.find('[data-test="html-renderer"]').html()).toContain("Initial content");

      await wrapper.setProps({ htmlContent: "<p>Updated content</p>" });

      expect(wrapper.find('[data-test="html-renderer"]').html()).toContain("Updated content");
    });

    it("should handle complex HTML structures", () => {
      const complexHtml = `
        <div class="container">
          <h1>Title</h1>
          <ul>
            <li>Item 1</li>
            <li>Item 2</li>
          </ul>
          <img src="test.jpg" alt="Test Image" />
        </div>
      `;

      wrapper = createWrapper({ htmlContent: complexHtml });

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.html()).toContain('class="container"');
      expect(rendererElement.html()).toContain("<h1>Title</h1>");
      expect(rendererElement.html()).toContain("<ul>");
      expect(rendererElement.html()).toContain('<img src="test.jpg"');
    });

    it("should handle empty or null HTML content", () => {
      wrapper = createWrapper({ htmlContent: null });

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.exists()).toBe(true);
      expect(rendererElement.text()).toBe("");
    });
  });

  describe("Variable Processing", () => {
    it("should process variables in HTML content", async () => {
      const { escapeHtmlValue, processVariableContent } =
        await import("@/utils/dashboard/variables/variablesUtils");

      wrapper = createWrapper({
        htmlContent: "<h1>{{title}}</h1><p>Welcome {{userName}}</p>",
        variablesData: { title: "Dashboard", userName: "John" },
      });

      expect(processVariableContent).toHaveBeenCalledWith(
        "<h1>{{title}}</h1><p>Welcome {{userName}}</p>",
        { title: "Dashboard", userName: "John" },
        { panelId: undefined, tabId: undefined },
        { escapeValue: escapeHtmlValue, onSubstitute: expect.any(Function) },
      );
    });

    it("should handle variables with no substitution data", () => {
      wrapper = createWrapper({
        htmlContent: "<p>Hello {{name}}</p>",
        variablesData: {},
      });

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.html()).toContain("Hello {{name}}");
    });

    it("should update processed content when variables change", async () => {
      wrapper = createWrapper({
        htmlContent: "<h1>{{title}}</h1>",
        variablesData: { title: "Original" },
      });

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.html()).toContain("Original");

      await wrapper.setProps({ variablesData: { title: "Updated" } });

      expect(rendererElement.html()).toContain("Updated");
    });

    it("should handle complex variable structures", () => {
      wrapper = createWrapper({
        htmlContent: "<div>{{user.name}} - {{user.email}} - {{count}}</div>",
        variablesData: {
          user: { name: "John", email: "john@test.com" },
          count: 42,
        },
      });

      // Variable processing is handled by the mocked function
      expect(wrapper.find('[data-test="html-renderer"]').exists()).toBe(true);
    });

    it("should handle undefined variables data", () => {
      wrapper = createWrapper({
        htmlContent: "<p>{{title}}</p>",
        variablesData: undefined,
      });

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.exists()).toBe(true);
    });
  });

  describe("Theme Support", () => {
    it("should apply light theme classes by default", () => {
      wrapper = createWrapper();

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.classes()).toContain("prose");
      expect(rendererElement.classes()).toContain("prose-sm");
      expect(rendererElement.classes()).toContain("max-w-none");
      expect(rendererElement.classes()).not.toContain("prose-invert");
    });

    it("should apply dark theme classes when theme is dark", () => {
      // Drive theme via the mocked store before mounting so useTheme()'s
      // isDark resolves to true on initial render.
      mockStoreState.theme = "dark";
      wrapper = createWrapper();

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.classes()).toContain("prose");
      expect(rendererElement.classes()).toContain("prose-invert");
    });

    it("should toggle theme classes when theme changes", async () => {
      // Test light theme first
      wrapper = createWrapper();

      let rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.classes()).not.toContain("prose-invert");

      // Unmount and recreate with dark theme to test the toggle effect
      wrapper.unmount();

      mockStoreState.theme = "dark";
      wrapper = createWrapper();

      rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.classes()).toContain("prose-invert");
    });

    it("should maintain theme classes with content updates", async () => {
      // Mount already in dark theme, then update content and verify the
      // prose-invert class persists across the content change.
      mockStoreState.theme = "dark";
      wrapper = createWrapper({
        htmlContent: "<p>Initial content</p>",
      });

      await wrapper.setProps({ htmlContent: "<p>Updated content</p>" });

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.classes()).toContain("prose-invert");
      expect(rendererElement.html()).toContain("Updated content");
    });
  });

  describe("DOMPurify Integration", () => {
    it("should sanitize HTML content using DOMPurify", async () => {
      wrapper = createWrapper({
        htmlContent: "<script>alert('xss')</script><p>Safe content</p>",
      });

      expect(sanitizeSpy).toHaveBeenCalled();
    });

    it("should sanitize content on every render", async () => {
      wrapper = createWrapper({
        htmlContent: "<p>Initial</p>",
      });

      const initialCallCount = sanitizeSpy.mock.calls.length;

      await wrapper.setProps({ htmlContent: "<p>Updated</p>" });

      expect(sanitizeSpy.mock.calls.length).toBeGreaterThan(initialCallCount);
    });

    it("should handle DOMPurify sanitization of processed variables", async () => {
      wrapper = createWrapper({
        htmlContent: "<p>{{content}}</p>",
        variablesData: { content: "<script>alert('test')</script>Safe text" },
      });

      expect(sanitizeSpy).toHaveBeenCalled();
    });
  });

  describe("Iframe Support", () => {
    it("should allow iframe tags and attributes through sanitizer", async () => {
      wrapper = createWrapper({
        htmlContent: '<iframe src="https://example.com" allowfullscreen></iframe>',
      });

      expect(sanitizeSpy).toHaveBeenCalledWith(
        '<iframe src="https://example.com" allowfullscreen></iframe>',
        expect.objectContaining({
          ADD_TAGS: ["iframe", "style"],
          ADD_ATTR: ["allowfullscreen", "frameborder", "loading", "target"],
          FORCE_BODY: true,
        }),
      );
    });

    it("should preserve top-level <style> blocks so authors can style content", () => {
      wrapper = createWrapper({
        htmlContent: '<style>.big { color: red; }</style><div class="big">styled</div>',
      });

      const html = wrapper.find('[data-test="html-renderer"]').element.innerHTML;
      expect(html).toContain(".big { color: red; }");
      expect(html).toContain('<div class="big">styled</div>');
    });

    it("should prefix author selectors with a random scope id so CSS cannot leak outside", () => {
      wrapper = createWrapper({
        panelId: "p1",
        htmlContent: '<style>.big { color: red; }</style><div class="big">styled</div>',
      });

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      const id = rendererElement.attributes("id");
      expect(id).toMatch(/^o2-html-panel-[0-9a-f]{32}$/);
      expect(id).not.toContain("p1");

      const style = rendererElement.element.querySelector("style");
      expect(style?.textContent).toContain(`#${id} .big`);
    });

    it("should remap body/html/:root selectors onto the panel container", () => {
      wrapper = createWrapper({
        panelId: "p1",
        htmlContent:
          "<style>body { background: black; } html { font-size: 14px; }</style><p>content</p>",
      });

      const el = wrapper.find('[data-test="html-renderer"]').element;
      const style = el.querySelector("style");
      expect(style?.textContent).toContain(`#${el.id} { background: black; }`);
      expect(style?.textContent).toContain(`#${el.id} { font-size: 14px; }`);
      expect(style?.textContent).not.toMatch(/(^|\s)body\s*\{/);
    });

    it("should prefix selectors inside @media and leave @keyframes untouched", () => {
      wrapper = createWrapper({
        panelId: "p1",
        htmlContent:
          "<style>@media (min-width: 100px) { .a { color: blue; } } @keyframes spin { from { opacity: 0; } to { opacity: 1; } }</style><p>content</p>",
      });

      const el = wrapper.find('[data-test="html-renderer"]').element;
      const style = el.querySelector("style");
      expect(style?.textContent).toContain(`#${el.id} .a`);
      expect(style?.textContent).toContain("from { opacity: 0; }");
      expect(style?.textContent).not.toContain(`#${el.id} from`);
    });

    it("should still strip script tags when style tags are allowed", () => {
      wrapper = createWrapper({
        htmlContent: "<style>.a{}</style><script>alert(1)</scr" + "ipt><p>safe</p>",
      });

      const html = wrapper.find('[data-test="html-renderer"]').element.innerHTML;
      expect(html).not.toContain("script");
      expect(html).toContain("<p>safe</p>");
    });

    it("should give the content wrapper min-height 100% so it fills the panel yet grows with content", () => {
      wrapper = createWrapper();

      // Was inline `style="min-height:100%"`; now the `min-h-full` utility.
      expect(wrapper.find('[data-test="html-renderer"]').classes()).toContain("min-h-full");
    });
  });

  describe("Style rewriting and iframe hardening", () => {
    const CONTENT_PAYLOAD =
      '<style>a{content:"\\3c/style\\3e\\3cimg src=x onerror=alert(1)\\3e"}</style><p>hi</p>';
    const SELECTOR_PAYLOAD =
      '<style>a[title="\\3c/style\\3e\\3cimg src=x onerror=alert(1)\\3e"]{color:red}</style>';

    const cssUnescape = (text: string) =>
      text.replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_m, hex: string) =>
        String.fromCodePoint(parseInt(hex, 16)),
      );

    // jsdom keeps string escapes on serialize, while Chromium decodes them; this mimics Chromium.
    class ChromiumLikeSheet {
      cssRules: { type: number; selectorText: string; body: string; cssText: string }[] = [];

      replaceSync(text: string) {
        const decoded = cssUnescape(text);
        const open = decoded.indexOf("{");
        const rule = {
          type: CSSRule.STYLE_RULE,
          selectorText: decoded.slice(0, open).trim(),
          body: decoded.slice(open + 1, decoded.lastIndexOf("}")).trim(),
          get cssText() {
            return `${this.selectorText} { ${this.body} }`;
          },
        };
        this.cssRules = [rule];
      }
    }

    const expectNoMarkupEscape = (root: Element) => {
      expect(root.querySelector("img")).toBeNull();
      root.querySelectorAll("style").forEach((styleEl) => {
        expect(styleEl.textContent ?? "").not.toMatch(/<\/style/i);
      });
    };

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("never lets a decoded CSS string close the style element", () => {
      vi.stubGlobal("CSSStyleSheet", ChromiumLikeSheet);
      wrapper = createWrapper({ panelId: "p1", htmlContent: CONTENT_PAYLOAD });

      expectNoMarkupEscape(wrapper.find('[data-test="html-renderer"]').element);
      expect(wrapper.find('[data-test="html-renderer"]').text()).toContain("hi");
    });

    it("never lets a decoded attribute selector close the style element", () => {
      wrapper = createWrapper({ panelId: "p1", htmlContent: SELECTOR_PAYLOAD });

      expectNoMarkupEscape(wrapper.find('[data-test="html-renderer"]').element);
    });

    it("does not register hooks on the shared DOMPurify instance", () => {
      for (let i = 0; i < 3; i++) {
        createWrapper({ htmlContent: '<iframe src="https://example.com"></iframe>' }).unmount();
      }

      expect(addHookSpy).not.toHaveBeenCalled();
      const shared = DOMPurify.sanitize('<iframe src="https://example.com"></iframe>', {
        ADD_TAGS: ["iframe"],
      });
      expect(shared).not.toContain("sandbox");
    });

    it("strips the allow attribute so an iframe cannot be delegated device permissions", () => {
      wrapper = createWrapper({
        htmlContent: '<iframe src="https://example.com" allow="camera; microphone"></iframe>',
      });

      const iframe = wrapper.find('[data-test="html-renderer"]').element.querySelector("iframe");
      expect(iframe).not.toBeNull();
      expect(iframe?.hasAttribute("allow")).toBe(false);
    });

    it("sandboxes a cross-origin https iframe and keeps its src", () => {
      wrapper = createWrapper({
        htmlContent: '<iframe src="https://example.com/embed" allowfullscreen></iframe>',
      });

      const iframe = wrapper.find('[data-test="html-renderer"]').element.querySelector("iframe");
      expect(iframe?.getAttribute("src")).toBe("https://example.com/embed");
      expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
      expect(iframe?.hasAttribute("allowfullscreen")).toBe(true);
    });

    it("removes srcdoc from an iframe that has no src", () => {
      wrapper = createWrapper({
        htmlContent: '<iframe srcdoc="<p>X</p>"></iframe>',
      });

      const iframe = wrapper.find('[data-test="html-renderer"]').element.querySelector("iframe");
      expect(iframe?.hasAttribute("srcdoc")).toBe(false);
      expect(iframe?.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin");
    });

    it("shows a notice in place of an iframe whose src is refused", async () => {
      wrapper = createWrapper({
        htmlContent:
          `<p>before</p><iframe src="${window.location.origin}/web/logs"></iframe>` +
          '<iframe src="http://example.com" srcdoc="<p>X</p>"></iframe><p>after</p>',
      });
      await flushPromises();

      const content = wrapper.find('[data-test="html-renderer"]').element;
      const notices = content.querySelectorAll('[data-test="html-renderer-blocked-embed"]');
      expect(content.querySelector("iframe")).toBeNull();
      expect(notices).toHaveLength(2);
      expect(notices[0].textContent?.trim()).toBe(i18n.global.t("dashboard.htmlPanelEmbedBlocked"));
      expect(content.textContent).toMatch(/before[\s\S]*after/);
    });

    it("shows no notice for an allowed embed and drops notices when the content changes", async () => {
      wrapper = createWrapper({
        htmlContent: `<iframe src="${window.location.origin}/web"></iframe>`,
      });
      await flushPromises();
      expect(wrapper.findAll('[data-test="html-renderer-blocked-embed"]')).toHaveLength(1);

      await wrapper.setProps({ htmlContent: '<iframe src="https://example.com/embed"></iframe>' });
      await flushPromises();

      expect(wrapper.findAll('[data-test="html-renderer-blocked-embed"]')).toHaveLength(0);
      expect(wrapper.find("iframe").attributes("src")).toBe("https://example.com/embed");
    });
  });

  describe("Layout and Styling", () => {
    it("should have correct container styling", () => {
      wrapper = createWrapper();

      const container = wrapper.find('[data-test="html-renderer-scroll-container"]');
      expect(container.exists()).toBe(true);
      // Sizing/overflow moved from an inline style to Tailwind utilities.
      expect(container.classes()).toContain("w-full");
      expect(container.classes()).toContain("h-full");
      expect(container.classes()).toContain("overflow-auto");
    });

    it("should maintain responsive design classes", () => {
      wrapper = createWrapper();

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.classes()).toContain("prose");
      expect(rendererElement.classes()).toContain("prose-sm");
      expect(rendererElement.classes()).toContain("max-w-none");
    });

    it("should handle overflow content properly", () => {
      const longContent = "<p>".repeat(100) + "Long content</p>".repeat(100);

      wrapper = createWrapper({ htmlContent: longContent });

      const container = wrapper.find('[data-test="html-renderer-scroll-container"]');
      expect(container.classes()).toContain("overflow-auto");
    });
  });

  describe("Props Validation and Edge Cases", () => {
    it("should handle string htmlContent prop", () => {
      wrapper = createWrapper({
        htmlContent: "<p>String content</p>",
      });

      expect(wrapper.props("htmlContent")).toBe("<p>String content</p>");
    });

    it("should handle empty string htmlContent", () => {
      wrapper = createWrapper({
        htmlContent: "",
      });

      const rendererElement = wrapper.find('[data-test="html-renderer"]');
      expect(rendererElement.text()).toBe("");
    });

    it("should handle object variablesData prop", () => {
      const variablesData = {
        title: "Test",
        count: 123,
        nested: { value: "deep" },
      };

      wrapper = createWrapper({ variablesData });

      expect(wrapper.props("variablesData")).toEqual(variablesData);
    });

    it("should handle empty variablesData object", () => {
      wrapper = createWrapper({
        variablesData: {},
      });

      expect(wrapper.props("variablesData")).toEqual({});
    });

    it("should handle rapid prop changes", async () => {
      wrapper = createWrapper({
        htmlContent: "<p>Initial</p>",
        variablesData: { value: "initial" },
      });

      for (let i = 0; i < 5; i++) {
        await wrapper.setProps({
          htmlContent: `<p>Content ${i}</p>`,
          variablesData: { value: `value${i}` },
        });
      }

      expect(wrapper.find('[data-test="html-renderer"]').html()).toContain("Content 4");
    });
  });

  describe("Component Lifecycle", () => {
    it("should initialize computed properties correctly", () => {
      wrapper = createWrapper({
        htmlContent: "<p>{{test}}</p>",
        variablesData: { test: "value" },
      });

      expect(wrapper.vm.processedContent).toBeDefined();
      // Component now exposes useTheme()'s isDark instead of a raw store.
      expect(wrapper.vm.isDark).toBe(false);
    });

    it("should handle component unmounting cleanly", () => {
      wrapper = createWrapper();

      expect(() => wrapper.unmount()).not.toThrow();
    });

    it("should maintain reactivity for computed properties", async () => {
      wrapper = createWrapper({
        htmlContent: "<p>{{title}}</p>",
        variablesData: { title: "Initial" },
      });

      const initialProcessed = wrapper.vm.processedContent;

      await wrapper.setProps({
        variablesData: { title: "Updated" },
      });

      expect(wrapper.vm.processedContent).not.toBe(initialProcessed);
    });
  });

  describe("Error Handling", () => {
    it("should handle malformed HTML gracefully", () => {
      const malformedHtml = "<div><p>Unclosed tags<div><span>";

      expect(() => {
        wrapper = createWrapper({ htmlContent: malformedHtml });
      }).not.toThrow();

      expect(wrapper.exists()).toBe(true);
    });

    it("should handle null or undefined props gracefully", () => {
      expect(() => {
        wrapper = createWrapper({
          htmlContent: null,
          variablesData: null,
        });
      }).not.toThrow();

      expect(wrapper.exists()).toBe(true);
    });

    it("should handle very large content", () => {
      const largeContent = "<p>Large content</p>".repeat(1000);

      expect(() => {
        wrapper = createWrapper({ htmlContent: largeContent });
      }).not.toThrow();

      expect(wrapper.exists()).toBe(true);
    });

    it("should handle special characters in content", () => {
      const specialContent = "<p>Special characters: &amp; &lt; &gt;</p>";

      wrapper = createWrapper({ htmlContent: specialContent });

      expect(wrapper.exists()).toBe(true);
      expect(wrapper.find('[data-test="html-renderer"]').exists()).toBe(true);
    });
  });
});
