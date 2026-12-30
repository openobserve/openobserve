// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { patchUnsafeIntegersInJson } from "@/utils/nsFieldsPatch";

describe("streamWorker large values (real worker)", () => {
  const MIB = 1024 * 1024;
  let posted;

  beforeEach(async () => {
    posted = [];
    vi.stubGlobal("self", { postMessage: (message) => posted.push(message) });
    vi.resetModules();
    await import("@/workers/streamWorker.js");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const parse = (json) => {
    self.onmessage({ data: { action: "startStream", traceId: "t" } });
    self.onmessage({
      data: {
        action: "processChunk",
        traceId: "t",
        chunk: `event: search_response_hits\ndata: ${json}\n\n`,
      },
    });
    return posted.pop();
  };

  it.each([
    ["plain text", "lorem ipsum "],
    ["escaped text", 'say "hi"\n\tC:\\dir\\'],
    ["only quotes", '"'],
    ["only backslashes", "\\"],
    ["nested JSON", '{"id":12345678901234567890,"n":1},'],
  ])("parses a 16 MiB value of %s and keeps big integers exact", (_, unit) => {
    const value = unit.repeat(Math.ceil((16 * MIB) / unit.length));
    const { type, data } = parse(
      `{"id":12345678901234567890,"prompt":${JSON.stringify(value)},"after":-9007199254740993}`,
    );

    expect(type).toBe("search_response_hits");
    expect(data.prompt === value).toBe(true);
    expect([data.id, data.after]).toEqual(["12345678901234567890", "-9007199254740993"]);
  });

  it("patches integers exactly as nsFieldsPatch.ts does", () => {
    const json = `[{"a\\"b":12345678901234567890,"m":":12345678901234567890, x","p":"C:\\\\","q" : -12345678901234567 ,
      "s":"{\\"id\\":12345678901234567890}","safe":9007199254740991,"f":12345678901234567.5}]`;
    const inline = JSON.stringify(parse(json.replaceAll("\n", " ")).data);
    expect(inline).toBe(JSON.stringify(JSON.parse(patchUnsafeIntegersInJson(json))));
    expect(inline).toContain('"q":"-12345678901234567"');
  });
});
