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
import { watchEffect } from "vue";
import { useLogsHighlighter } from "./useLogsHighlighter";

vi.mock("vuex", () => ({ useStore: () => ({ state: {} }) }));
vi.mock("@/composables/useTheme", () => ({ useTheme: () => ({ isDark: { value: false } }) }));

const render = async (hit: Record<string, unknown>, query = "", bodyAsLine = true) => {
  const { processHitsInChunks } = useLogsHighlighter(((key: string) => key) as any);
  const result = await processHitsInChunks(
    [hit],
    [{ id: "source" }],
    true,
    query,
    100,
    [],
    bodyAsLine,
  );
  const el = document.createElement("div");
  el.innerHTML = result.source_0;
  return el;
};

describe("useLogsHighlighter ANSI rendering", () => {
  it("renders only the body, coloured, with spaces preserved", async () => {
    const el = await render({ _timestamp: 1, body: "\u001b[32m  LOG\u001b[39m  done" });
    expect(el.textContent).toBe("  LOG  done");
    expect(el.querySelector(".text-log-ansi-green")?.textContent).toBe("  LOG");
  });

  it("keeps markup in the body as text", async () => {
    const el = await render({ body: "\u001b[32m<img src=x onerror=alert(1)>" });
    expect(el.querySelector("img")).toBeNull();
    expect(el.textContent).toBe("<img src=x onerror=alert(1)>");
  });

  it("keeps the JSON view for a hit without body", async () => {
    const el = await render({ msg: "\u001b[31mboom" });
    expect(el.textContent).toBe('{"msg":"boom"}');
    expect(el.querySelector(".text-log-ansi-red")?.textContent).toBe("boom");
  });

  it("keeps every field and its search highlight when the body has no ANSI codes", async () => {
    const el = await render(
      { body: "hello", service_name: "payments" },
      "str_match(service_name, 'payments')",
    );
    expect(el.textContent).toBe('{"body":"hello","service_name":"payments"}');
    expect(el.querySelector(".log-highlighted")?.textContent).toBe("payments");
  });

  it("keeps the JSON view unless the caller asks for log lines", async () => {
    const el = await render({ body: "\u001b[32mhello" }, "", false);
    expect(el.textContent).toBe('{"body":"hello"}');
  });

  it("highlights a search match inside a coloured segment", async () => {
    const el = await render({ body: "\u001b[36mcached tenant" }, "match_all('tenant')");
    expect(el.querySelector(".text-log-ansi-cyan .log-highlighted")?.textContent).toBe("tenant");
  });

  it("tells readers about every finished chunk", async () => {
    const { processedResults, processHitsInChunks } = useLogsHighlighter(((k: string) => k) as any);
    const counts: number[] = [];
    watchEffect(() => counts.push(Object.keys(processedResults.value).length), { flush: "sync" });
    await processHitsInChunks([{ a: 1 }, { a: 2 }], [{ id: "source" }], false, "", 1);
    expect(counts).toEqual([0, 1, 2]);
  });
});
