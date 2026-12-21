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
import { discoveryInputText } from "./discoveryInput";

describe("discoveryInputText", () => {
  it("keeps plain text as it is", () => {
    expect(discoveryInputText("Where is my order?")).toBe("Where is my order?");
  });

  it("reads an empty or missing input as empty", () => {
    expect(discoveryInputText(null)).toBe("");
    expect(discoveryInputText(undefined)).toBe("");
    expect(discoveryInputText("")).toBe("");
  });

  it("picks the first user message of a chat array, skipping the system prompt", () => {
    const input = JSON.stringify([
      { role: "system", content: "You are a support agent." },
      { role: "user", content: "Refund   my\norder" },
      { role: "user", content: "Second question" },
    ]);
    expect(discoveryInputText(input)).toBe("Refund my order");
  });

  it("reads the messages of a request object", () => {
    const input = JSON.stringify({
      model: "gpt-4o",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Summarise this" },
      ],
    });
    expect(discoveryInputText(input)).toBe("Summarise this");
  });

  it("joins the text parts of multi-part content and drops non-text parts", () => {
    const input = JSON.stringify([
      {
        role: "user",
        content: [
          { type: "text", text: "What is in" },
          { type: "image_url", image_url: { url: "data:..." } },
          "this picture?",
        ],
      },
    ]);
    expect(discoveryInputText(input)).toBe("What is in this picture?");
  });

  it("reads a single message object and a content object with text", () => {
    expect(discoveryInputText(JSON.stringify({ role: "user", content: "Hi" }))).toBe("Hi");
    expect(
      discoveryInputText(JSON.stringify([{ role: "user", content: { text: "Object text" } }])),
    ).toBe("Object text");
  });

  it("falls back to the first message with text when no user message has any", () => {
    const input = JSON.stringify([
      { role: "user", content: "" },
      { role: "assistant", content: "Hello, how can I help?" },
    ]);
    expect(discoveryInputText(input)).toBe("Hello, how can I help?");
  });

  it("returns the raw value when the JSON holds no message text", () => {
    const noText = JSON.stringify({ query: "status", limit: 3 });
    expect(discoveryInputText(noText)).toBe(noText);
    expect(discoveryInputText("[1, 2, 3]")).toBe("[1, 2, 3]");
  });

  it("returns the raw value when it only looks like JSON", () => {
    expect(discoveryInputText("{not json")).toBe("{not json");
    expect(discoveryInputText("[draft] release notes")).toBe("[draft] release notes");
  });
});
