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
import axios from "axios";
import { ownTraceparentConfig } from "./ownTraceparent";

const { get } = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("./http", () => ({ default: vi.fn(() => ({ get })) }));

import sessions from "./sessions";

const TP = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

describe("ownTraceparentConfig", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("hands fetch a Request that carries the caller's traceparent and no init headers, the shape RUM keeps", async () => {
    const fetch = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    await axios
      .create({ headers: { traceparent: TP } })
      .get("http://localhost/api/default/_search", ownTraceparentConfig(TP));
    const [input, init] = fetch.mock.calls[0] as unknown as [Request, RequestInit | undefined];
    expect(input).toBeInstanceOf(Request);
    expect(input.headers.get("traceparent")).toBe(TP);
    // Not on the server's CORS list, so a cross-origin preflight would refuse it.
    expect(input.headers.get("user-agent")).toBeNull();
    expect(init?.headers).toBeUndefined();
  });

  it("leaves a request without its own traceparent on the default transport", () => {
    expect(ownTraceparentConfig(undefined)).toEqual({});
  });

  it("sends the session list and details with their traceparent over fetch", async () => {
    const base = { orgId: "o", streamName: "s", startTime: 1, endTime: 2, traceparent: TP };
    await sessions.list(base);
    await sessions.details({ ...base, sessionId: "x" });
    expect(get.mock.calls.map((call) => call[1].adapter)).toEqual(["fetch", "fetch"]);
  });
});
