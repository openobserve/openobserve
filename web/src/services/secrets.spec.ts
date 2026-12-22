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

import http from "@/services/http";
import secrets from "./secrets";
import {
  createSecretMutation,
  secretBackendsQuery,
  secretsListQuery,
  testBackendMutation,
  updateBackendMutation,
} from "./secrets.queries";
import { secretKeys } from "./secrets.querykeys";

const client = { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() };
vi.mock("@/services/http", () => ({ default: vi.fn(() => client) }));

const QUIET = { silentForbidden: true };

describe("secrets service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(http).mockReturnValue(client as never);
  });

  it("calls the store routes with the org and id encoded", () => {
    secrets.list("my org");
    secrets.update("o", "a/b", { description: "d" });
    secrets.removeBackend("o", "b1");
    secrets.testBackend("o", "b1");
    expect(client.get).toHaveBeenCalledWith("/api/my%20org/secrets", QUIET);
    expect(client.put).toHaveBeenCalledWith("/api/o/secrets/a%2Fb", { description: "d" }, QUIET);
    expect(client.delete).toHaveBeenCalledWith("/api/o/secrets/backends/b1", QUIET);
    expect(client.post).toHaveBeenCalledWith("/api/o/secrets/backends/b1/test", undefined, QUIET);
  });

  it("unwraps the list bodies", async () => {
    client.get.mockResolvedValueOnce({ data: { secrets: [{ id: "s" }] } });
    client.get.mockResolvedValueOnce({ data: {} });
    expect(await (secretsListQuery("o").queryFn as any)()).toEqual({
      secrets: [{ id: "s" }],
      canCreate: true,
    });
    expect(await (secretBackendsQuery("o").queryFn as any)()).toEqual([]);
  });

  it("reads can_create from the list, an absent flag meaning yes", async () => {
    client.get.mockResolvedValueOnce({ data: { secrets: [], can_create: false } });
    client.get.mockResolvedValueOnce({ data: { secrets: [], can_create: true } });
    expect((await (secretsListQuery("o").queryFn as any)()).canCreate).toBe(false);
    expect((await (secretsListQuery("o").queryFn as any)()).canCreate).toBe(true);
  });

  it("keys both lists under one root that every write invalidates", () => {
    expect(secretsListQuery("o").queryKey.slice(0, secretKeys.all("o").length)).toEqual(
      secretKeys.all("o"),
    );
    expect(createSecretMutation("o").meta?.invalidates).toEqual([secretKeys.all("o")]);
  });

  it("drops a mutation that carried a value or credential at once", () => {
    expect(createSecretMutation("o").gcTime).toBe(0);
    expect(updateBackendMutation("o").gcTime).toBe(0);
  });

  it("returns the test result body", async () => {
    client.post.mockResolvedValueOnce({ data: { ok: false, error_class: "denied" } });
    const run = testBackendMutation("o").mutationFn as (id: string) => Promise<unknown>;
    expect(await run("b1")).toEqual({ ok: false, error_class: "denied" });
  });
});
