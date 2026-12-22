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

/**
 * Cost of framing and parsing one HTTP stream. To compare with another revision, check out
 * only streamWorker.js from it and rerun: npx vitest bench src/workers/streamWorker.bench.js
 */

import { bench, describe, vi } from "vitest";

const KIB = 1024;
const MIB = 1024 * KIB;

vi.stubGlobal("self", { postMessage: () => {} });
await import("@/workers/streamWorker.js");

const messageOf = (size) => {
  const samples = [];
  for (let i = 0, length = 0; length < size; i++) {
    const sample = [1_700_000_000 + i * 15, String((i * 7919) % 100_003)];
    samples.push(sample);
    length += JSON.stringify(sample).length + 1;
  }
  return `event: promql_response\ndata: ${JSON.stringify({ values: samples })}\n\n`;
};

// Decoding each piece separately gives the worker flat strings, as postMessage does.
const chunksOf = (text, size) => {
  const bytes = new TextEncoder().encode(text);
  const decoder = new TextDecoder();
  return Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) =>
    decoder.decode(bytes.subarray(i * size, (i + 1) * size), { stream: true }),
  );
};

const SHAPES = {
  "one 1 MiB message in 16 KiB chunks": chunksOf(messageOf(MIB), 16 * KIB),
  "one 4 MiB message in 16 KiB chunks": chunksOf(messageOf(4 * MIB), 16 * KIB),
  "one 12 MiB message in 64 KiB chunks": chunksOf(messageOf(12 * MIB), 64 * KIB),
  "one 1 MiB message in one chunk": [messageOf(MIB)],
  "5000 messages of 248 bytes in 64 KiB chunks": chunksOf(messageOf(200).repeat(5000), 64 * KIB),
  "5000 messages of 248 bytes, one per chunk": Array(5000).fill(messageOf(200)),
};

describe("streamWorker", () => {
  for (const [name, chunks] of Object.entries(SHAPES)) {
    bench(name, () => {
      self.onmessage({ data: { action: "startStream", traceId: "bench" } });
      for (const chunk of chunks) {
        self.onmessage({ data: { action: "processChunk", traceId: "bench", chunk } });
      }
      self.onmessage({ data: { action: "endStream", traceId: "bench" } });
    });
  }
});
