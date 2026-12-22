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

import { describe, it, expect, vi } from "vitest";

vi.mock("./persisters", () => ({
  purgeAllPersisted: vi.fn(),
  purgePersistedExceptOrg: vi.fn(),
  purgePersistedOrg: vi.fn(),
}));
vi.mock("@/composables/fieldValueStore", () => {
  throw new Error("Failed to fetch dynamically imported module");
});

describe("purgeOrgQueries on a stale deploy", () => {
  it("swallows a failed fieldValueStore chunk import", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const { purgeOrgQueries } = await import("./queryClient");

    purgeOrgQueries("org-a", "org-b");
    await new Promise((resolve) => setTimeout(resolve, 50));

    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe("a mutation's stales meta", () => {
  it("marks the scope stale without refetching a query that is in use", async () => {
    const { queryClient } = await import("./queryClient");
    const { QueryObserver } = await import("@tanstack/query-core");
    const fetches = vi.fn().mockResolvedValue(["row"]);
    const observer = new QueryObserver(queryClient, {
      queryKey: ["stales-test", "list"],
      queryFn: fetches,
      staleTime: Infinity,
    });
    const unsubscribe = observer.subscribe(() => {});
    await vi.waitFor(() => expect(fetches).toHaveBeenCalledTimes(1));

    await queryClient
      .getMutationCache()
      .build(queryClient, {
        mutationFn: async () => "ok",
        meta: { stales: [["stales-test"]] },
      })
      .execute(undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(fetches).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryState(["stales-test", "list"])?.isInvalidated).toBe(true);
    unsubscribe();
  });
});

describe("a write that settles while a read of its scope is running", () => {
  async function setup(name: string) {
    const { queryClient } = await import("./queryClient");
    const { QueryObserver } = await import("@tanstack/query-core");
    const read = Promise.withResolvers<string[]>();
    const queryFn = vi.fn().mockReturnValueOnce(read.promise).mockResolvedValue(["new"]);
    const options = { queryKey: [name, "list"], queryFn, staleTime: Infinity };
    const write = (meta: object) =>
      queryClient
        .getMutationCache()
        .build(queryClient, { mutationFn: async () => "ok", meta })
        .execute(undefined);
    return { queryClient, QueryObserver, read, queryFn, options, write };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it.each([["invalidates"], ["stales"]])(
    "leaves an unwatched %s scope stale, and still answers whoever awaits the read",
    async (kind) => {
      const { queryClient, read, options, write } = await setup(`race-${kind}`);
      const awaited = queryClient.fetchQuery(options);
      await write({ [kind]: [[`race-${kind}`]] });
      read.resolve(["old"]);
      await expect(awaited).resolves.toEqual(["old"]);
      await settle();
      expect(queryClient.getQueryState(options.queryKey)?.isInvalidated).toBe(true);
      await expect(queryClient.fetchQuery(options)).resolves.toEqual(["new"]);
    },
  );

  it("reads a watched scope again when its first read started before the write", async () => {
    const { queryClient, QueryObserver, read, queryFn, options, write } = await setup("race-live");
    const observer = new QueryObserver(queryClient, options);
    const errors = vi.fn();
    const unsubscribe = observer.subscribe((result) => result.error && errors(result.error));
    await write({ invalidates: [["race-live"]] });
    read.resolve(["old"]);
    await settle();
    expect(observer.getCurrentResult().data).toEqual(["new"]);
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(errors).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("reads a watched scope once more, not twice, when the write replaced a refetch", async () => {
    const { queryClient, QueryObserver, read, queryFn, options, write } = await setup("race-re");
    queryClient.setQueryData(options.queryKey, ["cached"]);
    const observer = new QueryObserver(queryClient, options);
    const unsubscribe = observer.subscribe(() => {});
    void observer.refetch();
    await write({ invalidates: [["race-re"]] });
    read.resolve(["old"]);
    await settle();
    expect(observer.getCurrentResult().data).toEqual(["new"]);
    expect(queryFn).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});

describe("shouldRetryQuery", () => {
  it("fails a permission-service outage at once, so a list leaves its skeleton", async () => {
    const { shouldRetryQuery } = await import("./queryClient");
    const outage = (response: object) => ({ response: { status: 503, headers: {}, ...response } });

    expect(shouldRetryQuery(0, outage({ headers: { "x-o2-authz": "unavailable" } }))).toBe(false);
    expect(shouldRetryQuery(0, outage({ data: { error_code: "authz_unavailable" } }))).toBe(false);
    expect(shouldRetryQuery(0, outage({}))).toBe(true);
    expect(shouldRetryQuery(2, outage({}))).toBe(false);
  });
});
