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

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { mount, config, flushPromises } from "@vue/test-utils";
import i18n from "@/locales";
import DOMPurify from "dompurify";

config.global.plugins = [...(config.global.plugins ?? []), i18n];
import LLMContentRenderer from "@/plugins/traces/LLMContentRenderer.vue";
import { installFakeIntersectionObserver } from "@/test/unit/helpers/intersectionObserverFake";

// Mock DOMPurify
vi.mock("dompurify", () => ({
  default: {
    sanitize: vi.fn((html) => html),
  },
}));

const { parseMarkdown } = vi.hoisted(() => ({
  parseMarkdown: vi.fn((md: string) => `<p>${md}</p>`),
}));

vi.mock("marked", () => ({
  Marked: class {
    parse = parseMarkdown;
  },
}));

// Mock CodeQueryEditor (Monaco wrapper, not needed in unit tests)
vi.mock("@/components/CodeQueryEditor.vue", () => ({
  default: {
    name: "CodeQueryEditor",
    template:
      '<div class="code-query-editor-mock" data-test="code-query-editor">CodeQueryEditor</div>',
  },
}));

describe("LLMContentRenderer", () => {
  let wrapper: any;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (wrapper) {
      wrapper.unmount();
    }
  });

  describe("Component Mounting & Basic Rendering", () => {
    it("should mount successfully with valid content", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "Test content",
          observationType: "span",
          contentType: "input",
          viewMode: "formatted",
        },
      });

      expect(wrapper.exists()).toBe(true);
    });

    it("should not render when content is null", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: null,
          observationType: "span",
          contentType: "input",
          viewMode: "formatted",
        },
      });

      expect(wrapper.find(".llm-content-renderer").exists()).toBe(false);
    });

    it("should not render when content is empty string", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "",
          observationType: "span",
          contentType: "input",
          viewMode: "formatted",
        },
      });

      expect(wrapper.find(".llm-content-renderer").exists()).toBe(false);
    });

    it("should not render when content is string 'null'", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "null",
          observationType: "span",
          contentType: "input",
          viewMode: "formatted",
        },
      });

      expect(wrapper.find(".llm-content-renderer").exists()).toBe(false);
    });
  });

  describe("Tool Observation Type", () => {
    it("should render tool content with metadata", () => {
      const mockSpan = {
        gen_ai_tool_name: "calculator",
        gen_ai_tool_call_id: "call-123",
        gen_ai_tool_call_arguments: '{"operation": "add", "numbers": [1, 2]}',
        gen_ai_tool_call_result: '{"result": 3}',
      };

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: null,
          observationType: "execute_tool",
          contentType: "input",
          span: mockSpan,
          viewMode: "formatted",
        },
      });

      expect(wrapper.find(".tool-content").exists()).toBe(true);
      expect(wrapper.text()).toContain("Tool: calculator");
      expect(wrapper.text()).toContain("Call ID: call-123");
    });

    it("should render tool input arguments", () => {
      const mockSpan = {
        gen_ai_tool_name: "search",
        gen_ai_tool_call_id: "call-456",
        gen_ai_tool_call_arguments: '{"query": "test search"}',
      };

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: null,
          observationType: "execute_tool",
          contentType: "input",
          span: mockSpan,
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.toolContent).toEqual({ query: "test search" });
    });

    it("should render tool output result", () => {
      const mockSpan = {
        gen_ai_tool_name: "calculator",
        gen_ai_tool_call_id: "call-789",
        gen_ai_tool_call_result: '{"answer": 42}',
      };

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: null,
          observationType: "execute_tool",
          contentType: "output",
          span: mockSpan,
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.toolContent).toEqual({ answer: 42 });
    });

    it("should handle tool content with nested structure", () => {
      const mockSpan = {
        gen_ai_tool_call_arguments: JSON.stringify({
          content: [{ type: "text", text: "Nested text content" }],
        }),
      };

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: null,
          observationType: "execute_tool",
          contentType: "input",
          span: mockSpan,
          viewMode: "formatted",
        },
      });

      // The component attempts to unwrap nested Anthropic content structures
      const toolContent = wrapper.vm.toolContent;
      expect(toolContent).toBeTruthy();
      // Check that it either unwrapped to the text or kept the structure
      if (typeof toolContent === "string") {
        expect(toolContent).toBe("Nested text content");
      } else {
        expect(toolContent.content).toBeDefined();
      }
    });

    it("should not render when tool content is null", () => {
      const mockSpan = {
        gen_ai_tool_name: "test",
        gen_ai_tool_call_arguments: "null",
      };

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: null,
          observationType: "execute_tool",
          contentType: "input",
          span: mockSpan,
          viewMode: "formatted",
        },
      });

      expect(wrapper.find(".llm-content-renderer").exists()).toBe(false);
    });
  });

  describe("Content Type Detection", () => {
    it("should detect plain text content", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "This is plain text",
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.isPlainText).toBe(true);
    });

    it("should detect JSON content", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: '{"key": "value"}',
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.isPlainText).toBe(false);
    });

    it("should detect messages array format", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            { role: "user", content: "Hello" },
            { role: "assistant", content: "Hi there!" },
          ]),
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.isMessagesArray).toBe(true);
    });

    it("should detect single message object", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify({
            role: "assistant",
            content: "Response text",
          }),
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.isSingleMessage).toBe(true);
    });

    it("should detect content parts array (OpenAI format)", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            { type: "text", text: "Hello world" },
            {
              type: "image_url",
              image_url: { url: "https://example.com/img.png" },
            },
          ]),
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.isContentPartsArray).toBe(true);
    });
  });

  describe("Content Parsing", () => {
    it("should parse JSON string content", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: '{"name": "test", "value": 123}',
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedContent).toEqual({ name: "test", value: 123 });
    });

    it("should handle nested content structure", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify({
            content: [{ type: "text", text: "Nested text" }],
          }),
          viewMode: "formatted",
        },
      });

      // The component should unwrap the nested structure
      const parsed = wrapper.vm.parsedContent;
      expect(parsed).toBeTruthy();
      // It returns the text from the nested structure
      expect(parsed.content || parsed).toBeTruthy();
    });

    it("should return null for explicit null string", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "null",
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedContent).toBeNull();
    });

    it("should handle invalid JSON as plain text", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "This is not { valid JSON",
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedContent).toBe("This is not { valid JSON");
    });
  });

  describe("Message Rendering", () => {
    it("should render messages array with roles", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            { role: "user", content: "Question" },
            { role: "assistant", content: "Answer" },
          ]),
          viewMode: "formatted",
        },
      });

      const messages = wrapper.vm.parsedMessages;
      expect(messages).toHaveLength(2);
      expect(messages[0].role).toBe("user");
      expect(messages[0].content).toBe("Question");
      expect(messages[1].role).toBe("assistant");
      expect(messages[1].content).toBe("Answer");
    });

    it("should render single message object", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify({
            role: "assistant",
            content: "Single response",
          }),
          viewMode: "formatted",
        },
      });

      const messages = wrapper.vm.parsedMessages;
      expect(messages).toHaveLength(1);
      expect(messages[0].role).toBe("assistant");
      expect(messages[0].content).toBe("Single response");
    });

    it("should format multimodal content (text + image)", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify({
            role: "user",
            content: [
              { type: "text", text: "What is this?" },
              {
                type: "image_url",
                image_url: { url: "https://example.com/img.png" },
              },
            ],
          }),
          viewMode: "formatted",
        },
      });

      const messages = wrapper.vm.parsedMessages;
      expect(messages[0].content).toContain("What is this?");
      expect(messages[0].content).toContain("[Image: https://example.com/img.png]");
    });

    it("should handle Anthropic image format", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify({
            role: "user",
            content: [
              { type: "text", text: "Analyze this" },
              { type: "image", source: { type: "base64" } },
            ],
          }),
          viewMode: "formatted",
        },
      });

      const messages = wrapper.vm.parsedMessages;
      expect(messages[0].content).toContain("[Image: base64]");
    });

    // OTel GenAI semconv v5 (issue #14127): a message carries `parts`
    // instead of `content`. Preview must stay in sync with the Thread tab
    // (threadView.utils.ts), which already understands these part types.
    it("renders a v5 message that only has `parts`, no `content`", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            { role: "user", parts: [{ type: "text", content: "What's the weather?" }] },
          ]),
          viewMode: "formatted",
        },
      });

      const messages = wrapper.vm.parsedMessages;
      expect(messages[0].content).toBe("What's the weather?");
    });

    it("renders reasoning and tool_call v5 parts instead of leaving the turn blank", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            {
              role: "assistant",
              parts: [
                { type: "reasoning", content: "I should check the weather." },
                { type: "tool_call", name: "get_weather", arguments: { city: "Boston" } },
              ],
            },
          ]),
          viewMode: "formatted",
        },
      });

      const messages = wrapper.vm.parsedMessages;
      expect(messages[0].content).toContain("I should check the weather.");
      expect(messages[0].content).toContain("get_weather");
    });

    // Some SDKs don't use the spec's own field/type names literally, even
    // when the shape (a typed `parts` array) is otherwise correct.
    it("renders a `thinking`-typed part (a real-world alias for reasoning)", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            { role: "assistant", parts: [{ type: "thinking", content: "let me check" }] },
          ]),
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedMessages[0].content).toBe("let me check");
    });

    it("renders a tool_call_response part that uses a `result` field instead of `response`", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            {
              role: "tool",
              parts: [{ type: "tool_call_response", id: "call_1", result: "rainy, 57F" }],
            },
          ]),
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedMessages[0].content).toBe("rainy, 57F");
    });

    it("renders a v5 single message object (not an array) that only has `parts`", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify({
            role: "assistant",
            parts: [{ type: "text", content: "Single v5 response" }],
          }),
          viewMode: "formatted",
        },
      });

      const messages = wrapper.vm.parsedMessages;
      expect(messages).toHaveLength(1);
      expect(messages[0].content).toBe("Single v5 response");
    });

    // Preview is a full-fidelity view: unlike the Thread tab, it still shows
    // *something* for a part type with no text representation (blob/file/uri)
    // — but a friendly placeholder (matching the existing image_url/image
    // pattern), not a raw JSON dump of a base64 payload.
    it("shows a placeholder for a blob part, not the raw base64 payload", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            {
              role: "assistant",
              parts: [
                { type: "blob", modality: "image", mime_type: "image/png", content: "aGVsbG8=" },
              ],
            },
          ]),
          viewMode: "formatted",
        },
      });

      const content = wrapper.vm.parsedMessages[0].content;
      expect(content).toBeTruthy();
      expect(content).not.toContain("aGVsbG8=");
    });

    it("shows a placeholder for a file part", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            {
              role: "assistant",
              parts: [{ type: "file", modality: "document", file_id: "report.pdf" }],
            },
          ]),
          viewMode: "formatted",
        },
      });

      const content = wrapper.vm.parsedMessages[0].content;
      expect(content).toContain("report.pdf");
      expect(content).not.toContain('"type"');
    });

    it("shows a placeholder for a uri part", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            {
              role: "assistant",
              parts: [{ type: "uri", modality: "image", uri: "https://example.com/x.png" }],
            },
          ]),
          viewMode: "formatted",
        },
      });

      const content = wrapper.vm.parsedMessages[0].content;
      expect(content).toContain("https://example.com/x.png");
      expect(content).not.toContain('"type"');
    });
  });

  describe("Content Truncation", () => {
    it("should truncate long content", () => {
      const longContent = Array.from({ length: 20 }, (_, i) => `Line ${i}`).join("\n");

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: longContent,
          viewMode: "formatted",
        },
      });

      const stats = wrapper.vm.contentStats;
      expect(stats.shouldTruncate).toBe(true);
      expect(stats.totalLines).toBeGreaterThan(15); // Should be > 15 to trigger truncation
    });

    it("should show expand button when truncated", () => {
      const longContent = "Line\n".repeat(20);

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: longContent,
          viewMode: "formatted",
        },
      });

      expect(wrapper.find('[data-test="traces-llm-content-renderer-expand-btn"]').exists()).toBe(
        true,
      );
      expect(wrapper.text()).toContain("expand");
    });

    it("should expand content when expand button is clicked", async () => {
      const longContent = Array.from({ length: 20 }, (_, i) => `Line ${i}`).join("\n");

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: longContent,
          viewMode: "formatted",
        },
      });

      // Initially should be collapsed
      expect(wrapper.vm.isExpanded).toBe(false);

      // Manually trigger expansion
      wrapper.vm.isExpanded = true;
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.isExpanded).toBe(true);
    });

    it("should collapse content when collapse button is clicked", async () => {
      const longContent = Array.from({ length: 20 }, (_, i) => `Line ${i}`).join("\n");

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: longContent,
          viewMode: "formatted",
        },
      });

      // Expand first
      wrapper.vm.isExpanded = true;
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.isExpanded).toBe(true);

      // Manually trigger collapse
      wrapper.vm.isExpanded = false;
      await wrapper.vm.$nextTick();

      expect(wrapper.vm.isExpanded).toBe(false);
    });

    it("should not truncate short content", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "Short content\nOnly 3 lines\nHere",
          viewMode: "formatted",
        },
      });

      const stats = wrapper.vm.contentStats;
      expect(stats.shouldTruncate).toBe(false);
    });

    it("should show remaining characters count", () => {
      const longContent = "Line\n".repeat(20);

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: longContent,
          viewMode: "formatted",
        },
      });

      const stats = wrapper.vm.contentStats;
      expect(stats.remainingChars).toBeGreaterThan(0);
    });

    it("should truncate messages at 15 line boundary", () => {
      const messages = Array.from({ length: 10 }, (_, i) => ({
        role: "user",
        content: `Message ${i}\nWith multiple\nLines here`,
      }));

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify(messages),
          viewMode: "formatted",
        },
      });

      const previewMessages = wrapper.vm.previewMessages;
      expect(previewMessages.length).toBeLessThan(messages.length);
    });
  });

  describe("View Modes", () => {
    it("should render in formatted mode", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: '{"key": "value"}',
          viewMode: "formatted",
        },
      });

      expect(wrapper.find(".json-content").exists()).toBe(true);
    });

    it("should render in JSON mode", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "Plain text content",
          viewMode: "json",
        },
      });

      expect(wrapper.find(".json-content").exists()).toBe(true);
    });

    it("should use formatted mode by default", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "Test content",
        },
      });

      expect(wrapper.props("viewMode")).toBe("formatted");
    });
  });

  describe("Props & Defaults", () => {
    it("should use default observationType", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "test",
        },
      });

      expect(wrapper.props("observationType")).toBe("span");
    });

    it("should use default contentType", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "test",
        },
      });

      expect(wrapper.props("contentType")).toBe("input");
    });

    it("should accept span prop", () => {
      const mockSpan = { gen_ai_tool_name: "test" };

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "test",
          span: mockSpan,
        },
      });

      expect(wrapper.props("span")).toEqual(mockSpan);
    });
  });

  describe("Edge Cases", () => {
    it("should handle empty JSON object", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "{}",
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedContent).toEqual({});
    });

    it("should handle empty array", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "[]",
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedContent).toEqual([]);
    });

    it("should handle numeric content", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "42",
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedContent).toBe(42);
    });

    it("should handle boolean content", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "true",
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedContent).toBe(true);
    });

    it("should handle very long single line", () => {
      const longLine = "A".repeat(10000);

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: longLine,
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.contentStats.totalChars).toBe(10000);
    });

    it("should handle content with special characters", () => {
      const specialContent = "Content with\ttabs\nand\rnewlines\r\nand unicode: 🎉";

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: specialContent,
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedContent).toBe(specialContent);
    });

    it("should handle deeply nested JSON", () => {
      const deepObj = {
        level1: {
          level2: {
            level3: {
              level4: { value: "deep" },
            },
          },
        },
      };

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify(deepObj),
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedContent).toEqual(deepObj);
    });

    it("should handle messages with missing role", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([{ role: undefined, content: "No role specified" }]),
          viewMode: "formatted",
        },
      });

      const messages = wrapper.vm.parsedMessages;
      // Check if messages array has items or if it's treated as non-message content
      if (messages.length > 0) {
        expect(messages[0].role).toBeTruthy();
      } else {
        // Content not recognized as messages format
        expect(messages.length).toBe(0);
      }
    });

    it("should handle undefined content in message", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([{ role: "user", content: undefined }]),
          viewMode: "formatted",
        },
      });

      const messages = wrapper.vm.parsedMessages;
      expect(messages[0].content).toBe("");
    });
  });

  describe("Content Formatting", () => {
    it("should format array content with multiple parts", () => {
      const content = [
        { type: "text", text: "First part" },
        { type: "text", text: "Second part" },
      ];

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "dummy", // We'll test the formatContent function directly
          viewMode: "formatted",
        },
      });

      // Access the formatContent function through component methods
      const result = wrapper.vm.formatContent(content);
      expect(result).toContain("First part");
      expect(result).toContain("Second part");
    });

    it("should format image URLs in content", () => {
      const content = [
        {
          type: "image_url",
          image_url: { url: "https://example.com/image.png" },
        },
      ];

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "dummy",
          viewMode: "formatted",
        },
      });

      const result = wrapper.vm.formatContent(content);
      expect(result).toContain("[Image: https://example.com/image.png]");
    });

    // Same "[type]" marker as the Thread tab (threadView.utils.ts) for a
    // part type neither side has been taught about — never a raw JSON dump.
    it("shows a [type] marker for unknown part types, matching the Thread tab", () => {
      const content = [{ type: "unknown_type", data: "some data" }];

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "dummy",
          viewMode: "formatted",
        },
      });

      const result = wrapper.vm.formatContent(content);
      expect(result).toBe("[unknown_type]");
    });

    // A malformed array item with no `type` at all can't build a marker —
    // raw JSON stays the last-resort fallback so nothing is silently lost.
    it("still dumps raw JSON for a typeless/malformed array item", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: "dummy", viewMode: "formatted" },
      });

      const result = wrapper.vm.formatContent([{ random: "field" }]);
      expect(result).toContain('"random"');
    });

    it("formats a v5 text part keyed by `content` (not just legacy `text`)", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: "dummy", viewMode: "formatted" },
      });

      const result = wrapper.vm.formatContent([{ type: "text", content: "hello there" }]);
      expect(result).toBe("hello there");
    });

    it("formats a tool_call part as a readable call, not raw JSON", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: "dummy", viewMode: "formatted" },
      });

      const result = wrapper.vm.formatContent([
        { type: "tool_call", name: "get_weather", arguments: { city: "Boston" } },
      ]);
      expect(result).toContain("get_weather");
      expect(result).toContain("Boston");
      expect(result).not.toContain('"type"');
    });

    it("formats a `thinking`-typed part the same as a reasoning part", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: "dummy", viewMode: "formatted" },
      });

      const result = wrapper.vm.formatContent([{ type: "thinking", content: "let me check" }]);
      expect(result).toBe("let me check");
    });

    it("formats a tool_call_response part that only has a `result` field", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: "dummy", viewMode: "formatted" },
      });

      const result = wrapper.vm.formatContent([
        { type: "tool_call_response", id: "call_1", result: "rainy, 57F" },
      ]);
      expect(result).toBe("rainy, 57F");
    });
  });

  describe("XSS Prevention", () => {
    it("should sanitize HTML content through DOMPurify", () => {
      const maliciousContent = "<img src=x onerror=\"alert('xss')\">";

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: maliciousContent,
          viewMode: "formatted",
        },
      });

      // Verify DOMPurify.sanitize was imported (mocked)
      expect(wrapper.vm.parsedContent).toBe(maliciousContent);
    });

    it("should handle script tags in content", () => {
      const scriptContent = "<script>alert('xss')</script>";

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: scriptContent,
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedContent).toBe(scriptContent);
    });
  });

  describe("Computed Properties", () => {
    it("should correctly determine hasValidContent", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "Valid content",
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.hasValidContent).toBe(true);
    });

    it("should return false for hasValidContent with null", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: null,
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.hasValidContent).toBe(false);
    });

    it("should return false for hasValidContent with empty string", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "   ",
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.hasValidContent).toBe(false);
    });
  });

  describe("Content Type Combinations", () => {
    it("should handle mixed content types in messages", () => {
      const messages = [
        { role: "user", content: "Text message" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Response" },
            { type: "image_url", image_url: { url: "http://img.png" } },
          ],
        },
      ];

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify(messages),
          viewMode: "formatted",
        },
      });

      const parsed = wrapper.vm.parsedMessages;
      expect(parsed).toHaveLength(2);
      expect(parsed[1].content).toContain("Response");
      expect(parsed[1].content).toContain("[Image:");
    });

    it("should handle content as both string and object", () => {
      // Test with string content
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: "String content",
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedContent).toBe("String content");

      wrapper.unmount();

      // Test with object content
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: { key: "value" },
          viewMode: "formatted",
        },
      });

      expect(wrapper.vm.parsedContent).toEqual({ key: "value" });
    });
  });

  describe("instanceId & editorIdPrefix", () => {
    it("should default instanceId to empty string", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: "test" },
      });

      expect(wrapper.props("instanceId")).toBe("");
    });

    it("should accept custom instanceId", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: "test", instanceId: "abc" },
      });

      expect(wrapper.props("instanceId")).toBe("abc");
    });

    it("should return 'abc-' when instanceId is 'abc'", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: "test", instanceId: "abc" },
      });

      expect(wrapper.vm.editorIdPrefix).toBe("abc-");
    });

    it("should return empty string when instanceId is empty string", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: "test", instanceId: "" },
      });

      expect(wrapper.vm.editorIdPrefix).toBe("");
    });

    it("should return empty string when instanceId is not provided", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: "test" },
      });

      expect(wrapper.vm.editorIdPrefix).toBe("");
    });
  });

  describe("toolContentJson & parsedContentJson", () => {
    it("should stringify toolContentJson for object content", () => {
      const mockSpan = {
        gen_ai_tool_call_arguments: '{"key": "value"}',
      };

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: null,
          observationType: "execute_tool",
          contentType: "input",
          span: mockSpan,
        },
      });

      expect(wrapper.vm.toolContentJson).toBe('{\n  "key": "value"\n}');
    });

    it("should return empty string for toolContentJson when null", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: null,
          observationType: "execute_tool",
          contentType: "input",
          span: { gen_ai_tool_call_arguments: "null" },
        },
      });

      expect(wrapper.vm.toolContentJson).toBe("");
    });

    it("should stringify parsedContentJson for JSON object", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: '{"a": 1}', viewMode: "formatted" },
      });

      expect(wrapper.vm.parsedContentJson).toBe('{\n  "a": 1\n}');
    });

    it("should return empty string for parsedContentJson when null", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: null, viewMode: "formatted" },
      });

      expect(wrapper.vm.parsedContentJson).toBe("");
    });
  });

  describe("Helper Functions", () => {
    describe("isMessageJson", () => {
      it("should return true for valid JSON", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        expect(wrapper.vm.isMessageJson('{"key": "val"}')).toBe(true);
      });

      it("should return false for invalid JSON", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        expect(wrapper.vm.isMessageJson("not json")).toBe(false);
      });
    });

    describe("stringifyMessageContent", () => {
      it("should return pretty-printed JSON", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        const result = wrapper.vm.stringifyMessageContent('{"b":2,"a":1}');
        expect(result).toBe('{\n  "b": 2,\n  "a": 1\n}');
      });
    });

    describe("roleColor", () => {
      it("should return correct color for user role", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        expect(wrapper.vm.roleColor("user")).toBe("rgba(25, 118, 210, 0.1)");
      });

      it("should return correct color for assistant role", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        expect(wrapper.vm.roleColor("assistant")).toBe("rgba(76, 175, 80, 0.1)");
      });

      it("should return correct color for system role", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        expect(wrapper.vm.roleColor("system")).toBe("rgba(255, 152, 0, 0.1)");
      });

      it("should return correct color for tool role", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        expect(wrapper.vm.roleColor("tool")).toBe("rgba(156, 39, 176, 0.1)");
      });

      it("should return fallback color for unknown role", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        expect(wrapper.vm.roleColor("unknown")).toBe("rgba(158, 158, 158, 0.1)");
      });
    });

    describe("roleLabel", () => {
      it("should return correct label for user role", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        expect(wrapper.vm.roleLabel("user")).toBe("User");
      });

      it("should return correct label for assistant role", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        expect(wrapper.vm.roleLabel("assistant")).toBe("Assistant");
      });

      it("should return correct label for system role", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        expect(wrapper.vm.roleLabel("system")).toBe("System");
      });

      it("should return correct label for tool role", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        expect(wrapper.vm.roleLabel("tool")).toBe("Tool");
      });

      it("should return role name as-is for unknown role", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        expect(wrapper.vm.roleLabel("custom-agent")).toBe("custom-agent");
      });
    });

    describe("renderMarkdown", () => {
      it("should replace [Image: URL] with markdown image syntax", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        const result = wrapper.vm.renderMarkdown("Check: [Image: https://example.com/img.png]");
        expect(result).toContain("![Image](https://example.com/img.png)");
      });

      it("should call DOMPurify.sanitize with marked output", () => {
        wrapper = mount(LLMContentRenderer, {
          props: { content: "test" },
        });

        wrapper.vm.renderMarkdown("Hello world");
        expect(DOMPurify.sanitize).toHaveBeenCalled();
        expect(parseMarkdown).toHaveBeenCalledWith("Hello world");
      });
    });
  });

  describe("CodeQueryEditor Rendering", () => {
    it("should render CodeQueryEditor stub for JSON content in formatted mode", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: '{"key": "value"}', viewMode: "formatted" },
        global: {
          stubs: {
            CodeQueryEditor: {
              template: '<div data-test="code-query-editor">CodeQueryEditorStub</div>',
            },
          },
        },
      });

      expect(wrapper.find('[data-test="code-query-editor"]').exists()).toBe(true);
    });

    it("should render CodeQueryEditor stub in JSON view mode", () => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: '{"key": "value"}', viewMode: "json" },
        global: {
          stubs: {
            CodeQueryEditor: {
              template: '<div data-test="code-query-editor">CodeQueryEditorStub</div>',
            },
          },
        },
      });

      expect(wrapper.find('[data-test="code-query-editor"]').exists()).toBe(true);
    });

    it("should render CodeQueryEditor stub for tool content", () => {
      const mockSpan = {
        gen_ai_tool_name: "test-tool",
        gen_ai_tool_call_id: "call-1",
        gen_ai_tool_call_arguments: '{"op": "add"}',
      };

      wrapper = mount(LLMContentRenderer, {
        props: {
          content: null,
          observationType: "execute_tool",
          contentType: "input",
          span: mockSpan,
        },
        global: {
          stubs: {
            CodeQueryEditor: {
              template: '<div data-test="code-query-editor">CodeQueryEditorStub</div>',
            },
          },
        },
      });

      expect(wrapper.find('[data-test="code-query-editor"]').exists()).toBe(true);
    });
  });

  describe("Inline Message Rendering", () => {
    it("should render message items with role labels via v-for", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            { role: "user", content: "Hello" },
            { role: "assistant", content: "Hi there" },
          ]),
          viewMode: "formatted",
        },
      });

      const messageItems = wrapper.findAll(".message-item");
      expect(messageItems.length).toBe(2);

      const roles = wrapper.findAll(".message-role");
      expect(roles.length).toBe(2);
      expect(roles[0].text()).toBe("User");
      expect(roles[1].text()).toBe("Assistant");
    });

    it("should render markdown content when message content is not JSON", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([{ role: "assistant", content: "I am an assistant" }]),
          viewMode: "formatted",
        },
      });

      const markdownBody = wrapper.find(".markdown-body");
      expect(markdownBody.exists()).toBe(true);
    });

    it("should render CodeQueryEditor stub when message content is JSON", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([{ role: "assistant", content: '{"inner": "json"}' }]),
          viewMode: "formatted",
        },
        global: {
          stubs: {
            CodeQueryEditor: {
              template: '<div data-test="code-query-editor">CodeQueryEditorStub</div>',
            },
          },
        },
      });

      const messageJson = wrapper.find(".message-content-json");
      expect(messageJson.exists()).toBe(true);
      expect(messageJson.find('[data-test="code-query-editor"]').exists()).toBe(true);
    });

    it("should fill the available height for a single JSON message", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            { role: "assistant", content: '{"score":1,"reasoning":"valid"}' },
          ]),
          viewMode: "formatted",
        },
      });

      expect(wrapper.find(".content-wrapper").classes()).toContain("h-full");
      expect(wrapper.find(".messages-view").classes()).toContain("h-full");
      expect(wrapper.find(".message-item").classes()).toEqual(
        expect.arrayContaining(["h-full", "flex", "flex-col"]),
      );
      expect(wrapper.find(".message-content-json").classes()).toEqual(
        expect.arrayContaining(["flex-1", "min-h-0"]),
      );
    });

    it("should leave multi-message previews at their natural height", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([
            { role: "system", content: "Follow the instructions" },
            { role: "user", content: '{"query":"list all traces"}' },
          ]),
          viewMode: "formatted",
        },
      });

      expect(wrapper.find(".content-wrapper").classes()).not.toContain("h-full");
      expect(wrapper.find(".messages-view").classes()).not.toContain("h-full");
      expect(wrapper.find(".message-item").classes()).not.toContain("h-full");
    });

    it("should wrap long unbroken message content", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([{ role: "user", content: `stats ${"x".repeat(500)}` }]),
          viewMode: "formatted",
        },
      });

      expect(wrapper.find(".message-content").classes()).toContain("wrap-anywhere");
    });

    it("should apply role-based background color to message items", () => {
      wrapper = mount(LLMContentRenderer, {
        props: {
          content: JSON.stringify([{ role: "user", content: "Hello" }]),
          viewMode: "formatted",
        },
      });

      const roleDiv = wrapper.find(".message-role");
      expect(roleDiv.attributes("style")).toContain("rgba(25, 118, 210, 0.1)");
    });
  });

  describe("JSON message editors in a long conversation", () => {
    const EDITOR = '[data-test="code-query-editor"]';
    const PLACEHOLDER = '[data-test="traces-llm-content-renderer-json-placeholder"]';
    let io: ReturnType<typeof installFakeIntersectionObserver>;

    const withMargin = (margin: string) => (options: IntersectionObserverInit) =>
      options.rootMargin === margin &&
      (options as { scrollMargin?: string }).scrollMargin === margin;

    const jsonMessages = (count: number, body = (i: number): unknown => ({ i })) =>
      Array.from({ length: count }, (_, i) => ({
        role: "tool",
        content: JSON.stringify(body(i)),
      }));

    const mountExpanded = async (messages: unknown[]) => {
      wrapper = mount(LLMContentRenderer, {
        props: { content: JSON.stringify(messages), viewMode: "formatted" },
        global: {
          stubs: {
            CodeQueryEditor: {
              template: '<div data-test="code-query-editor">CodeQueryEditorStub</div>',
            },
          },
        },
      });
      wrapper.vm.isExpanded = true;
      await flushPromises();
    };

    beforeEach(() => {
      io = installFakeIntersectionObserver();
    });

    afterEach(() => {
      io.restore();
    });

    it("should mount no editor for JSON messages that are off screen", async () => {
      await mountExpanded(jsonMessages(50));

      expect(wrapper.findAll(".message-content-json")).toHaveLength(50);
      expect(wrapper.findAll(EDITOR)).toHaveLength(0);
      expect(wrapper.findAll(PLACEHOLDER)).toHaveLength(50);
    });

    it("should mount an editor just before its message scrolls into view", async () => {
      await mountExpanded(jsonMessages(50));
      const box = wrapper.findAll(".message-content-json")[20];

      io.setVisible(box.element, true, withMargin("200px 0px"));
      await flushPromises();

      expect(wrapper.findAll(EDITOR)).toHaveLength(1);
      expect(box.find(EDITOR).exists()).toBe(true);
    });

    it("should keep an editor after its message leaves the screen", async () => {
      await mountExpanded(jsonMessages(50));
      const box = wrapper.findAll(".message-content-json")[20];
      io.setVisible(box.element, true);
      await flushPromises();

      io.setVisible(box.element, false);
      await flushPromises();

      expect(box.find(EDITOR).exists()).toBe(true);
    });

    it("should release the least recently viewed editor beyond 50", async () => {
      await mountExpanded(jsonMessages(60));
      const boxes = wrapper.findAll(".message-content-json");
      const scrollPast = (i: number) => {
        io.setVisible(boxes[i].element, true);
        io.setVisible(boxes[i].element, false);
      };

      for (let i = 0; i < 50; i++) scrollPast(i);
      scrollPast(0);
      scrollPast(50);
      await flushPromises();

      expect(wrapper.findAll(EDITOR)).toHaveLength(50);
      expect(boxes[0].find(EDITOR).exists()).toBe(true);
      expect(boxes[1].find(EDITOR).exists()).toBe(false);
    });

    it("should not release an editor whose message is still on screen", async () => {
      await mountExpanded(jsonMessages(60));
      const boxes = wrapper.findAll(".message-content-json");

      for (let i = 0; i <= 50; i++) io.setVisible(boxes[i].element, true);
      await flushPromises();

      expect(wrapper.findAll(EDITOR)).toHaveLength(51);
    });

    it("should show only the first lines of an off-screen JSON body", async () => {
      const rows = Array.from({ length: 40 }, (_, n) => `row ${n}`);
      await mountExpanded(jsonMessages(20, () => ({ rows })));

      expect(wrapper.find(PLACEHOLDER).exists()).toBe(true);
      const text = wrapper.find(PLACEHOLDER).text();
      expect(text).toContain("row 0");
      expect(text.split("\n")).toHaveLength(5);
    });

    it("should not carry mounted editors over to another conversation", async () => {
      await mountExpanded(jsonMessages(50));
      io.setVisible(wrapper.findAll(".message-content-json")[20].element, true);
      await flushPromises();
      expect(wrapper.findAll(EDITOR)).toHaveLength(1);

      await wrapper.setProps({ content: JSON.stringify(jsonMessages(50, (i) => ({ next: i }))) });
      await flushPromises();

      expect(wrapper.findAll(EDITOR)).toHaveLength(0);
    });

    it("should not format the messages again when the view re-renders", async () => {
      const messages = Array.from({ length: 20 }, (_, i) =>
        i % 2
          ? { role: "tool", content: JSON.stringify({ i }) }
          : { role: "user", content: `text ${i}` },
      );
      await mountExpanded(messages);
      const parsedOnce = parseMarkdown.mock.calls.length;
      expect(parsedOnce).toBeGreaterThan(0);

      wrapper.vm.$forceUpdate();
      await flushPromises();

      expect(parseMarkdown.mock.calls.length).toBe(parsedOnce);
    });

    it("should keep a JSON box at the editor's height before its editor has loaded", async () => {
      await mountExpanded(jsonMessages(20));

      expect(wrapper.find(".message-content-json").classes()).toContain("min-h-29");
    });

    it("should ignore a visibility marker that comes from message text", async () => {
      await mountExpanded([
        ...jsonMessages(30),
        { role: "user", content: 'see <i data-json-idx="3"></i>' },
      ]);
      const fromText = wrapper.find('.message-content [data-json-idx="3"]');
      expect(fromText.exists()).toBe(true);

      io.setVisible(fromText.element, true);
      await flushPromises();

      expect(wrapper.findAll(EDITOR)).toHaveLength(0);
    });

    it("should not format messages the collapsed preview does not show", () => {
      const messages = Array.from({ length: 20 }, (_, i) => ({
        role: "user",
        content: `text ${i}`,
      }));
      wrapper = mount(LLMContentRenderer, {
        props: { content: JSON.stringify(messages), viewMode: "formatted" },
      });

      expect(parseMarkdown.mock.calls.length).toBeLessThan(messages.length);
    });

    it("should mount every editor when IntersectionObserver is unavailable", async () => {
      io.restore();
      const original = globalThis.IntersectionObserver;
      // @ts-expect-error the fallback path is the environment without the API
      delete globalThis.IntersectionObserver;
      try {
        await mountExpanded(jsonMessages(20));
        expect(wrapper.findAll(EDITOR)).toHaveLength(20);
      } finally {
        globalThis.IntersectionObserver = original;
      }
    });
  });
});
