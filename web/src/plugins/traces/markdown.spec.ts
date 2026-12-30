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
import type { MarkedExtension } from "marked";
import DOMPurify from "dompurify";
import { renderMarkdown } from "./markdown";
import { memoizePayload, utf8Bytes } from "./memoizePayload";
import { purgeAllQueries } from "@/composables/query/queryClient";

const parsed = vi.hoisted(() => vi.fn());
vi.mock("marked", async (importOriginal) => {
  const actual = await importOriginal<typeof import("marked")>();
  return {
    ...actual,
    Marked: class extends actual.Marked {
      constructor(...args: MarkedExtension[]) {
        super(...args);
        const parse = this.parse;
        this.parse = ((...params: Parameters<typeof parse>) => {
          parsed();
          return parse(...params);
        }) as typeof parse;
      }
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  parsed.mockClear();
});

describe("renderMarkdown", () => {
  it("reuses only sanitized HTML and keeps distinct inputs separate", () => {
    const sanitize = vi.spyOn(DOMPurify, "sanitize");
    const raw = '<a href="javascript:alert(1)" onclick="alert(2)">link</a>';
    const html = renderMarkdown(raw);
    expect(html).toContain("link");
    expect(html).not.toMatch(/javascript:|onclick/);
    expect(renderMarkdown(raw)).toBe(html);
    expect(parsed).toHaveBeenCalledTimes(1);
    expect(sanitize).toHaveBeenCalledTimes(1);
    expect(renderMarkdown("**other**")).toContain("<strong>other</strong>");
  });

  it("refreshes hits and evicts the least recently used of 500 entries", () => {
    for (let i = 0; i < 500; i++) renderMarkdown(`entry-${i}`);
    parsed.mockClear();
    renderMarkdown("entry-0");
    expect(parsed).not.toHaveBeenCalled();
    renderMarkdown("entry-500");
    renderMarkdown("entry-0");
    expect(parsed).toHaveBeenCalledTimes(1);
    renderMarkdown("entry-1");
    expect(parsed).toHaveBeenCalledTimes(2);
  });

  it.each(["", null, undefined])("skips empty content %s", (value) => {
    expect(renderMarkdown(value)).toBe("");
    expect(parsed).not.toHaveBeenCalled();
  });

  it("enforces UTF-8 byte limits, total byte eviction, and query purge", () => {
    const project = vi.fn((input: string) => `v:${input}`);
    const exactBoundary = "a".repeat(128 * 1024);
    const multibyteOver = "中".repeat(50_000);
    expect(utf8Bytes(multibyteOver)).toBe(150_000);

    const bounded = memoizePayload(project, {
      maxEntryBytes: 128 * 1024,
      maxTotalBytes: 300 * 1024,
    });
    bounded(exactBoundary);
    bounded(exactBoundary);
    expect(project).toHaveBeenCalledTimes(1);

    project.mockClear();
    bounded(multibyteOver);
    bounded(multibyteOver);
    expect(project).toHaveBeenCalledTimes(2);

    const tight = memoizePayload(project, {
      maxEntryBytes: 100,
      maxTotalBytes: 40,
      valueBytes: (value) => value.length,
    });
    project.mockClear();
    tight("1234567890");
    tight("abcdefghij");
    tight("1234567890");
    expect(project).toHaveBeenCalledTimes(3);

    project.mockClear();
    tight("1234567890");
    expect(project).toHaveBeenCalledTimes(0);
    purgeAllQueries();
    tight("1234567890");
    expect(project).toHaveBeenCalledTimes(1);
  });
});
