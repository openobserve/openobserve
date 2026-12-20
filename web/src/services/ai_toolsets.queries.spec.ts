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

import aiToolsets from "./ai_toolsets";
import { mcpToolsetsQuery, permittedToolsetIdsQuery } from "./ai_toolsets.queries";
import { aiToolsetKeys } from "./ai_toolsets.querykeys";

vi.mock("./ai_toolsets", () => ({ default: { list: vi.fn() } }));

const run = (permission: "list" | "update" | "delete") =>
  (permittedToolsetIdsQuery("acme", permission).queryFn as () => Promise<Set<string>>)();

describe("permittedToolsetIdsQuery", () => {
  beforeEach(() => {
    vi.mocked(aiToolsets.list).mockResolvedValue({
      data: {
        toolsets: [
          { id: "a", kind: "mcp" },
          { id: "b", kind: "skill" },
        ],
      },
    } as never);
  });

  it.each(["update", "delete"] as const)(
    "asks the server for every kind the caller may %s",
    async (permission) => {
      expect(await run(permission)).toEqual(new Set(["a", "b"]));
      expect(aiToolsets.list).toHaveBeenCalledWith("acme", { limit: 100000, permission });
    },
  );

  it("sends no permission for the plain list", async () => {
    await run("list");
    expect(aiToolsets.list).toHaveBeenCalledWith("acme", { limit: 100000 });
  });

  it("sits under the toolsets scope, so every toolset write refreshes it", () => {
    const key = permittedToolsetIdsQuery("acme", "delete").queryKey;
    expect(key.slice(0, aiToolsetKeys.all("acme").length)).toEqual(aiToolsetKeys.all("acme"));
  });
});

describe("mcpToolsetsQuery", () => {
  it("leaves out the MCPs that sign in with OAuth, which AutoResolve can't run", async () => {
    vi.mocked(aiToolsets.list).mockResolvedValue({
      data: {
        toolsets: [
          { id: "a", name: "k8s", kind: "mcp", data: { url: "https://k8s.example/mcp" } },
          {
            id: "b",
            name: "slack",
            kind: "mcp",
            data: { url: "https://mcp.slack.com", auth: { type: "oauth_authorization_code" } },
          },
          {
            id: "c",
            name: "pd",
            kind: "mcp",
            data: { url: "https://pd.example", auth: { type: "oauth_client_credentials" } },
          },
        ],
      },
    } as never);
    const got = await (mcpToolsetsQuery("acme").queryFn as () => Promise<{ mcps: unknown[] }>)();
    expect(got.mcps).toEqual([
      { id: "a", name: "k8s" },
      { id: "c", name: "pd" },
    ]);
  });

  it("offers no turned-off MCP", async () => {
    vi.mocked(aiToolsets.list).mockResolvedValue({
      data: {
        toolsets: [
          { id: "a", name: "k8s", enabled: true },
          { id: "b", name: "pager", enabled: false },
          { id: "c", name: "github" },
        ],
      },
    } as never);
    const got = await (mcpToolsetsQuery("acme").queryFn as () => Promise<{ mcps: unknown[] }>)();
    expect(got.mcps).toEqual([
      { id: "a", name: "k8s" },
      { id: "c", name: "github" },
    ]);
  });
});
