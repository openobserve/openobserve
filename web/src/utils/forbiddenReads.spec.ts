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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FORBIDDEN_READ_TTL_MS,
  clearForbiddenReads,
  isForbiddenRead,
  rememberForbiddenRead,
  rememberedForbiddenError,
  shareInFlight,
} from "./forbiddenReads";

describe("forbiddenReads", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearForbiddenReads();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("knows nothing about a read that was never refused", () => {
    expect(isForbiddenRead("default/summary")).toBe(false);
  });

  it("remembers a refused read for its own key only", () => {
    rememberForbiddenRead("default/summary");
    expect(isForbiddenRead("default/summary")).toBe(true);
    expect(isForbiddenRead("other/summary")).toBe(false);
    expect(isForbiddenRead("default/streams/logs")).toBe(false);
  });

  it("forgets a refusal once the window has passed, so a granted role is asked again", () => {
    rememberForbiddenRead("default/summary");
    vi.advanceTimersByTime(FORBIDDEN_READ_TTL_MS - 1);
    expect(isForbiddenRead("default/summary")).toBe(true);
    vi.advanceTimersByTime(2);
    expect(isForbiddenRead("default/summary")).toBe(false);
  });

  it("clears every refusal at once", () => {
    rememberForbiddenRead("default/summary");
    rememberForbiddenRead("default/kv");
    clearForbiddenReads();
    expect(isForbiddenRead("default/summary")).toBe(false);
    expect(isForbiddenRead("default/kv")).toBe(false);
  });

  it("builds a 403 error that reads like the server's, flagged as remembered", () => {
    const config = { url: "/api/default/summary" };
    const error = rememberedForbiddenError(config) as any;
    expect(error.response.status).toBe(403);
    expect(error.config).toBe(config);
    expect(error.remembered).toBe(true);
  });

  it("clears only one org's refusals when asked for that org", () => {
    rememberForbiddenRead("default/summary");
    rememberForbiddenRead("default/streams/logs");
    rememberForbiddenRead("other/summary");
    clearForbiddenReads("default");
    expect(isForbiddenRead("default/summary")).toBe(false);
    expect(isForbiddenRead("default/streams/logs")).toBe(false);
    expect(isForbiddenRead("other/summary")).toBe(true);
  });

  it("does not mistake an org whose name starts with another's for the same org", () => {
    rememberForbiddenRead("default2/summary");
    clearForbiddenReads("default");
    expect(isForbiddenRead("default2/summary")).toBe(true);
  });
});

describe("shareInFlight", () => {
  it("sends one request for concurrent callers of the same read", async () => {
    const start = vi.fn().mockResolvedValue({ data: 1 });
    const [a, b] = await Promise.all([shareInFlight("o/x", start), shareInFlight("o/x", start)]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it("sends a new request once the earlier one settled, success or failure", async () => {
    const start = vi.fn().mockRejectedValueOnce(new Error("403")).mockResolvedValueOnce("ok");
    await expect(shareInFlight("o/y", start)).rejects.toThrow("403");
    await expect(shareInFlight("o/y", start)).resolves.toBe("ok");
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("keeps different reads apart", async () => {
    const start = vi.fn().mockResolvedValue(1);
    await Promise.all([shareInFlight("o/a", start), shareInFlight("o/b", start)]);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("hands every concurrent caller the same refusal", async () => {
    const start = vi.fn().mockRejectedValue(new Error("403"));
    const results = await Promise.allSettled([
      shareInFlight("o/z", start),
      shareInFlight("o/z", start),
    ]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(start).toHaveBeenCalledTimes(1);
  });
});
