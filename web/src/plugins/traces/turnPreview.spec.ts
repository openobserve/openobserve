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

import DOMPurify from "dompurify";
import { describe, expect, it, vi } from "vitest";
import { renderMarkdown } from "./markdown";
import { turnPreview } from "./turnPreview";
import type { Turn } from "./threadView.utils";

const turn = (answers: string[], users: string[] = []) =>
  ({
    assistant: answers.map((content) => ({ content })),
    followupUsers: users.map((content) => ({ content })),
  }) as Turn;
const preview = (...args: Parameters<typeof turn>) => turnPreview(turn(...args), "model-a");
const squash = (text: string) => text.replace(/\s+/g, "");

/** What the full turn shows of an answer, with the descriptions of its images. */
function fullText(content: string) {
  const full = document.createElement("div");
  full.innerHTML = renderMarkdown(content);
  full.querySelectorAll("img").forEach((image) => image.replaceWith(image.alt));
  return squash(full.textContent!);
}

describe("turnPreview", () => {
  it("shows the start of the user's and the assistant's messages", () => {
    expect(preview(["Restarted **it**."], ["Now restart it"])).toBe(
      "Now restart it\nRestarted it.",
    );
  });

  it.each([
    ["plain text", "Restarted, all is well.", "Restarted, all is well."],
    ["a heading and a paragraph", "## Restarted\n\nIt is up.", "Restarted\nIt is up."],
    ["a link before a colon", "[Runbook](https://example.org): Restart", "Runbook: Restart"],
    ["a link with a bracket in code", "[Use `]` here](https://hidden)", "Use ] here"],
    ["a link with a title", 'Done [here](https://x "a) hidden") now', "Done here now"],
    ["a link with a target in angle brackets", "Done [here](<x)hidden>) now", "Done here now"],
    ["a reference that looks like a comment", "[x][<!--] hidden -->", "[x][", "<!--"],
    ["a reference", "Done [here][hidden]\n\n[hidden]: https://x", "Done here"],
    ["a definition before the text", "[hidden]: https://x\n\nRestarted", "Restarted"],
    ["an image", "![Pool chart](https://hidden/a.png)", "Pool chart"],
    ["a code fence", "```sh hidden\nkubectl get pods\n```", "kubectl get pods"],
    ["a table with a cell too many", "| a |\n|---|\n| 1 | hidden |", "a\n1"],
    ["a line break", "One\\\nTwo", "One\nTwo"],
    ["entities", "a &amp; b", "a & b"],
    ["a null character", "Done\0 now", "Done now"],
    ["a comparison", "if a < 3 && b <= 4", "if a < 3 && b <= 4"],
    ["an unknown tag", "<thinking>Restart</thinking> it", "<thinking>Restart</thinking> it"],
    ["a numbered list", "1. One\n2. Two", "One\nTwo"],
  ])("shows %s as the full turn does", (_, content, shown) => {
    expect(fullText(content)).not.toContain("hidden");
    expect(fullText(content).startsWith(squash(shown))).toBe(true);
    expect(preview([content])).toBe(shown);
    const quick = turnPreview(turn([content]), "", false);
    expect(squash(shown).startsWith(squash(quick))).toBe(true);
  });

  it.each([
    ["a comment", "Done <!-- hidden --> now"],
    ["an attribute", 'Done <img alt="" src="hidden">'],
    ["a hidden element", '- Done <span style="display: none">hidden</span>\n- More'],
    ["a closed section", "Done\n\n<details>\n\nhidden\n\n</details>"],
  ])("stops at the message's own HTML: %s", (_, content) => {
    expect(preview([content])).toBe("Done");
  });

  it.each([
    ["only HTML", "<p>Restarted</p>"],
    ["an image without a description", "![](https://example.com/a.png)"],
    ["an empty heading", "##"],
    ["only a definition", "[ref]: https://example.com"],
    ["text the sanitizer drops", "Use <thinking> <!-- note -->"],
    ["a long text the sanitizer drops", `${"word ".repeat(100)}<thinking> <!-- note -->`],
    ["a very long text it drops", `${"word ".repeat(2_000)}<thinking> <!-- note -->`],
    ["only a null character", "\0"],
    ["a very long text after a null character", `\0${"word ".repeat(2_000)}`],
    ["nothing", " \n"],
  ])("names the model for an answer with %s, never nothing", (_, content) => {
    expect(preview([content])).toBe("model-a");
    expect(preview([content], ["Restart it"])).toBe("Restart it\nmodel-a");
  });

  it("names the model for a turn with tool calls and no answer", () => {
    expect(preview([])).toBe("model-a");
  });

  it("takes its text from what the sanitizer lets through", () => {
    const sanitize = vi.spyOn(DOMPurify, "sanitize");
    preview(["Restarted ![it](https://example.com/a.png)"]);
    expect(sanitize.mock.calls.map(([html]) => html)).toEqual([
      '<p>Restarted <img src="https://example.com/a.png" alt="it"></p>\n',
    ]);
    sanitize.mockRestore();
  });

  describe.each([
    ["short", 0],
    ["too large to parse", 8_000],
  ])("in a message that is %s", (_, more) => {
    it.each(["123456789. ", "1) ", "  7. ", "- ", "+ ", "> ", "# ", "![", ":-", "~~~", "`"])(
      "shows no part of the markup %j that the length limit cuts",
      (markup) => {
        for (let cut = 0; cut <= markup.length; cut++) {
          const start = "x".repeat(398 - cut);
          const content = `${start}\n\n${markup}Ready\n\n${"more ".repeat(more / 5)}`;
          const full = fullText(content);
          for (const parse of [true, false]) {
            const shown = turnPreview(turn([content]), "", parse);
            expect(full.startsWith(squash(shown))).toBe(true);
            expect(shown.startsWith(start)).toBe(true);
          }
        }
      },
    );
  });

  it("is short, and ends before the first markup of a message too large to parse", () => {
    const large = "word ".repeat(2_000_000);
    expect(preview([large, large], [large]).length).toBeLessThanOrEqual(400);
    expect(preview(["Restarted"], [large])).toMatch(/word\s+Restarted$/);
    expect(preview([`Restarted [here](https://hidden) ${large}`])).toBe("Restarted");
    expect(preview([`${"**a** ".repeat(900)}`]).length).toBeLessThanOrEqual(400);
  });
});
