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

describe("streamWorker message framing (real worker)", () => {
  let posted;

  const send = (action, traceId, chunk) => self.onmessage({ data: { action, traceId, chunk } });
  const eventsOf = (traceId) =>
    posted
      .filter((message) => message.traceId === traceId)
      .flatMap((message) => (message.type === "batch" ? message.events : [message]))
      .map(({ type, data }) => ({ type, data }));

  // Mirrors useStreamingSearch: one streaming decoder per response, text chunks to the worker.
  const streamBytes = (traceId, byteChunks) => {
    const decoder = new TextDecoder();
    send("startStream", traceId);
    for (const bytes of byteChunks) {
      send("processChunk", traceId, decoder.decode(bytes, { stream: true }));
    }
    send("endStream", traceId);
  };

  const splitEvery = (bytes, size) =>
    Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) =>
      bytes.subarray(i * size, (i + 1) * size),
    );

  const STREAM = new TextEncoder().encode(
    'event: progress\ndata: {"percent":10}\n\n' +
      'event: search_response_hits\ndata: {"hits":["é漢🚀"]}\n\n' +
      'event: error\ndata: {"code":500,"message":"failed"}\n\n' +
      "event: progress\ndata: {broken\n\n" +
      "\n\n" +
      "data: [[DONE]]\n\n",
  );
  const EXPECTED = [
    { type: "progress", data: { percent: 10 } },
    { type: "search_response_hits", data: { hits: ["é漢🚀"] } },
    { type: "error", data: { code: 500, message: "failed" } },
    {
      type: "error",
      data: { message: "Error parsing data", error: expect.stringContaining("SyntaxError") },
    },
    { type: "data", data: "[[DONE]]" },
    { type: "end", data: { partial: false } },
  ];

  beforeEach(async () => {
    posted = [];
    vi.stubGlobal("self", { postMessage: (message) => posted.push(message) });
    vi.resetModules();
    await import("@/workers/streamWorker.js");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the same events wherever the bytes are cut in two", () => {
    for (let cut = 0; cut <= STREAM.length; cut++) {
      streamBytes(`cut-${cut}`, [STREAM.subarray(0, cut), STREAM.subarray(cut)]);
      expect(eventsOf(`cut-${cut}`), `cut at byte ${cut}`).toEqual(EXPECTED);
    }
  });

  it("posts the same events for every fixed chunk size", () => {
    for (let size = 1; size <= STREAM.length; size++) {
      streamBytes(`size-${size}`, splitEvery(STREAM, size));
      expect(eventsOf(`size-${size}`), `chunks of ${size} bytes`).toEqual(EXPECTED);
    }
  });

  it("posts exact envelopes chunk by chunk when events cross a chunk boundary", () => {
    const postedBy = (action, traceId, chunk) => {
      posted = [];
      send(action, traceId, chunk);
      return posted;
    };
    const progress = (traceId, percent) => ({ type: "progress", traceId, data: { percent } });

    postedBy("startStream", "a");
    postedBy("startStream", "b");
    expect(postedBy("processChunk", "a", 'event: progress\ndata: {"per')).toEqual([]);
    expect(postedBy("processChunk", "b", 'event: progress\ndata: {"percent":7}\n')).toEqual([]);
    expect(
      postedBy(
        "processChunk",
        "a",
        'cent":1}\n\nevent: progress\ndata: {"percent":2}\n\nevent: pro',
      ),
    ).toEqual([{ type: "batch", traceId: "a", events: [progress("a", 1), progress("a", 2)] }]);
    expect(postedBy("processChunk", "b", "\n")).toEqual([progress("b", 7)]);
    expect(postedBy("processChunk", "a", 'gress\ndata: {"percent":3}\n\n')).toEqual([
      progress("a", 3),
    ]);
    expect(postedBy("endStream", "a")).toEqual([
      { type: "end", traceId: "a", data: { partial: true } },
    ]);
  });

  it("runs without Array.prototype.at, which the ES2020 build target lacks", () => {
    const at = Object.getOwnPropertyDescriptor(Array.prototype, "at");
    delete Array.prototype.at;
    try {
      streamBytes("es2020", splitEvery(STREAM, 1));
    } finally {
      Object.defineProperty(Array.prototype, "at", at);
    }
    expect(eventsOf("es2020")).toEqual(EXPECTED);
  });

  it("posts many small events from one chunk as one ordered batch", () => {
    const text = Array.from({ length: 500 }, (_, i) => `event: progress\ndata: ${i}\n\n`).join("");
    send("startStream", "small");
    send("processChunk", "small", text);

    expect(posted).toHaveLength(1);
    expect(posted[0].type).toBe("batch");
    expect(eventsOf("small").map(({ data }) => data)).toEqual(
      Array.from({ length: 500 }, (_, i) => i),
    );
  });

  it("delivers one event larger than 12 MB", () => {
    const values = Array.from({ length: 700_000 }, (_, i) => [1_700_000_000 + i, `${i}`]);
    const text = `event: promql_response\ndata: ${JSON.stringify({ values })}\n\ndata: [[DONE]]\n\n`;
    expect(text.length).toBeGreaterThan(12 * 1024 * 1024);
    streamBytes("large", splitEvery(new TextEncoder().encode(text), 64 * 1024));

    const [large, done, end] = eventsOf("large");
    expect(large.type).toBe("promql_response");
    expect(JSON.stringify(large.data.values) === JSON.stringify(values)).toBe(true);
    expect(done).toEqual({ type: "data", data: "[[DONE]]" });
    expect(end).toEqual({ type: "end", data: { partial: false } });
  });

  it.each([
    ["\n\n", [{ type: "data", data: "[[DONE]]" }], false],
    ["\n", [], true],
    ["", [], true],
  ])("ends a stream whose last message is followed by %j", (ending, events, partial) => {
    send("startStream", "ending");
    send("processChunk", "ending", "data: [[DONE]]");
    send("processChunk", "ending", ending);
    send("endStream", "ending");

    expect(eventsOf("ending")).toEqual([...events, { type: "end", data: { partial } }]);
  });

  it("drops a half-received message on cancel, even when the id is reused", () => {
    send("startStream", "cancelled");
    send("processChunk", "cancelled", 'event: progress\ndata: {"percent":');
    send("cancelStream", "cancelled");
    send("processChunk", "cancelled", "10}\n\n");
    expect(posted).toEqual([]);

    send("startStream", "cancelled");
    send("processChunk", "cancelled", 'event: progress\ndata: {"percent":20}\n\n');
    expect(eventsOf("cancelled")).toEqual([{ type: "progress", data: { percent: 20 } }]);
  });

  it("keeps the unfinished messages of concurrent streams apart", () => {
    const pieces = (id) => [
      "event: progress\nda",
      `ta: {"id":"${id}`,
      '"}\n',
      `\nevent: error\ndata: "${id}"\n\n`,
    ];
    send("startStream", "a");
    send("startStream", "b");
    pieces("a").forEach((piece, i) => {
      send("processChunk", "a", piece);
      send("processChunk", "b", pieces("b")[i]);
    });

    for (const id of ["a", "b"]) {
      expect(eventsOf(id)).toEqual([
        { type: "progress", data: { id } },
        { type: "error", data: id },
      ]);
    }
  });
});
