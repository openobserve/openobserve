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

import { beforeEach, describe, expect, it, vi } from "vitest";

import autoresolve from "./autoresolve";
import http from "./http";

vi.mock("./http", () => {
  const mockClient = { post: vi.fn() };
  return { default: vi.fn(() => mockClient), attemptTokenRefresh: vi.fn() };
});

describe("autoresolve.runSaved", () => {
  const client = (http as unknown as ReturnType<typeof vi.fn>)();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ["an alert", { alert_id: "a-5xx" }],
    ["an incident", { incident_id: "inc-1" }],
  ])("starts the run on %s with only that id in the body", async (_case, on) => {
    client.post.mockResolvedValue({ data: { run_id: "r-1" } });

    await autoresolve.runSaved("default", "s 1", on);

    expect(client.post.mock.calls).toEqual([
      ["/api/v2/default/autoresolve/saved/s%201/run", on, { skipAccessToast: true }],
    ]);
  });

  it("sends no body for a run that is on neither", async () => {
    client.post.mockResolvedValue({ data: { run_id: "r-1" } });

    await autoresolve.runSaved("default", "s1");

    expect(client.post.mock.calls[0][1]).toBeUndefined();
  });
});
