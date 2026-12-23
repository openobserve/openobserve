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
import { describe, expect, it, vi } from "vitest";
import { QueryObserver } from "@tanstack/query-core";
import { queryClient } from "./queryClient";
import { invalidateAfterWrite } from "./invalidateAfterWrite";

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

function setup(name: string) {
  const read = Promise.withResolvers<string[]>();
  const queryFn = vi.fn().mockReturnValueOnce(read.promise).mockResolvedValue(["new"]);
  const options = { queryKey: [name, "list"], queryFn, staleTime: Infinity };
  return { read, queryFn, options, stale: () => queryClient.getQueryState([name, "list"]) };
}

describe("a write that settles while a list is being read", () => {
  it("leaves an unwatched list stale, and still answers whoever awaits the read", async () => {
    const { read, options, stale } = setup("unwatched");
    const awaited = queryClient.fetchQuery(options);
    invalidateAfterWrite(["unwatched"]);
    read.resolve(["old"]);
    await expect(awaited).resolves.toEqual(["old"]);
    await settle();
    expect(stale()?.isInvalidated).toBe(true);
    await expect(queryClient.fetchQuery(options)).resolves.toEqual(["new"]);
  });

  it("reads a watched list once more, however many writes settled during its first read", async () => {
    const { read, queryFn, options } = setup("watched");
    const observer = new QueryObserver(queryClient, options);
    const unsubscribe = observer.subscribe(() => {});
    for (let write = 0; write < 3; write++) invalidateAfterWrite(["watched"]);
    read.resolve(["old"]);
    await settle();
    expect(observer.getCurrentResult().data).toEqual(["new"]);
    expect(queryFn).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("reads once more, not twice, when the write replaced a refetch", async () => {
    const { read, queryFn, options } = setup("refetch");
    queryClient.setQueryData(options.queryKey, ["cached"]);
    const observer = new QueryObserver(queryClient, options);
    const unsubscribe = observer.subscribe(() => {});
    void observer.refetch();
    invalidateAfterWrite(["refetch"]);
    read.resolve(["old"]);
    await settle();
    expect(observer.getCurrentResult().data).toEqual(["new"]);
    expect(queryFn).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("stays stale when the last watcher leaves and the read is cancelled back to the cached rows", async () => {
    const queryKey = ["cancelled", "list"];
    const queryFn = ({ signal }: { signal: AbortSignal }) =>
      new Promise<string[]>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted"))),
      );
    queryClient.setQueryData(queryKey, ["cached"]);
    const observer = new QueryObserver(queryClient, { queryKey, queryFn, staleTime: Infinity });
    const unsubscribe = observer.subscribe(() => {});
    void observer.refetch().catch(() => {});
    // A closed drawer keeps its watcher but does not refetch.
    observer.setOptions({ queryKey, queryFn, staleTime: Infinity, enabled: false });
    invalidateAfterWrite(["cancelled"]);
    unsubscribe();
    await settle();
    expect(queryClient.getQueryState(queryKey)).toMatchObject({
      data: ["cached"],
      fetchStatus: "idle",
      isInvalidated: true,
    });
  });

  it("leaves a list alone that was dropped and read again after the write", async () => {
    const { read, queryFn, options, stale } = setup("dropped");
    void queryClient.fetchQuery(options);
    invalidateAfterWrite(["dropped"]);
    queryClient.getQueryCache().find({ queryKey: options.queryKey, exact: true })!.gcTime = 0;
    queryClient.removeQueries({ queryKey: options.queryKey });
    await queryClient.fetchQuery(options);
    read.resolve(["old"]);
    await settle();
    expect(stale()).toMatchObject({ data: ["new"], isInvalidated: false });
    expect(queryFn).toHaveBeenCalledTimes(2);
  });
});
