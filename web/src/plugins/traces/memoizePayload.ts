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

import { onQueryPurge } from "@/composables/query/queryClient";

const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_ENTRY_BYTES = 128 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const encoder = new TextEncoder();

export interface MemoizePayloadOptions<T> {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalBytes?: number;
  valueBytes?: (value: T, keyBytes: number) => number;
}

export function utf8Bytes(text: string): number {
  const len = text.length;
  for (let i = 0; i < len; i++) {
    if (text.charCodeAt(i) > 0x7f) return encoder.encode(text).byteLength;
  }
  return len;
}

export function memoizePayload<T>(
  project: (input: string) => T,
  options: MemoizePayloadOptions<T> = {},
) {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const valueBytes = options.valueBytes;
  const cache = new Map<string, { value: T; bytes: number }>();
  let totalBytes = 0;

  onQueryPurge(() => {
    cache.clear();
    totalBytes = 0;
  });

  return (input: string): T => {
    // Each UTF-16 code unit encodes to at least one UTF-8 byte, so oversized strings skip encoding.
    if (input.length > maxEntryBytes) return project(input);
    const keyBytes = utf8Bytes(input);
    if (keyBytes > maxEntryBytes) return project(input);
    const hit = cache.get(input);
    if (hit) {
      cache.delete(input);
      cache.set(input, hit);
      return hit.value;
    }
    const value = project(input);
    const bytes = keyBytes + (valueBytes ? valueBytes(value, keyBytes) : keyBytes);
    if (bytes > maxTotalBytes) return value;
    while (cache.size >= maxEntries || totalBytes + bytes > maxTotalBytes) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (oldest) totalBytes -= oldest.bytes;
    }
    cache.set(input, { value, bytes });
    totalBytes += bytes;
    return value;
  };
}
