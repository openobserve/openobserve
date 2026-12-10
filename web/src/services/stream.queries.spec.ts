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
import { QueryClient } from "@tanstack/vue-query";
import { streamNameListQuery } from "./stream.queries";
import { streamKeys } from "./stream.querykeys";

const nameList = vi.hoisted(() => vi.fn());
vi.mock("./stream", () => ({ default: { nameList } }));

const deferred = () => {
  let resolve!: (v: any) => void;
  let reject!: (e: any) => void;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

// The header's probe: the same read in its own cache entry.
const probe = (org: string, type: string) => ({
  ...streamNameListQuery(org, type),
  queryKey: streamKeys.hasDataProbe(org, type),
});

describe("streamNameListQuery", () => {
  let client: QueryClient;
  beforeEach(() => {
    nameList.mockReset();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  it("shares one request between the probe and a page list asked at the same time", async () => {
    const req = deferred();
    nameList.mockReturnValue(req.promise);
    const a = client.fetchQuery(probe("org1", "logs"));
    const b = client.fetchQuery(streamNameListQuery("org1", "logs"));
    req.resolve({ data: { list: [{ name: "app" }] } });
    expect(await a).toEqual([{ name: "app" }]);
    expect(await b).toEqual([{ name: "app" }]);
    expect(nameList).toHaveBeenCalledTimes(1);
    expect(nameList).toHaveBeenCalledWith("org1", "logs", false);
  });

  it("does not share between orgs or types", async () => {
    nameList.mockResolvedValue({ data: { list: [] } });
    await Promise.all([
      client.fetchQuery(probe("org1", "logs")),
      client.fetchQuery(streamNameListQuery("org2", "logs")),
      client.fetchQuery(streamNameListQuery("org1", "metrics")),
    ]);
    expect(nameList).toHaveBeenCalledTimes(3);
  });

  it("asks the server again for a refresh after the shared request settled", async () => {
    nameList.mockResolvedValueOnce({ data: { list: [{ name: "old" }] } });
    nameList.mockResolvedValueOnce({ data: { list: [{ name: "new" }] } });
    const options = streamNameListQuery("org1", "logs");
    const [, first] = await Promise.all([
      client.fetchQuery(probe("org1", "logs")),
      client.fetchQuery(options),
    ]);
    expect(first).toEqual([{ name: "old" }]);
    await client.invalidateQueries({ queryKey: options.queryKey, exact: true });
    expect(await client.fetchQuery(options)).toEqual([{ name: "new" }]);
    expect(nameList).toHaveBeenCalledTimes(2);
  });

  it("does not join a request that started before the list was invalidated", async () => {
    const options = streamNameListQuery("org1", "logs");
    nameList.mockResolvedValueOnce({ data: { list: [{ name: "old" }] } });
    await client.fetchQuery(options);
    // The header's probe starts its read, then a stream is created and the list invalidated.
    const before = deferred();
    nameList.mockReturnValueOnce(before.promise);
    const header = client.fetchQuery(probe("org1", "logs"));
    await client.invalidateQueries({ queryKey: options.queryKey, exact: true });
    nameList.mockResolvedValueOnce({ data: { list: [{ name: "old" }, { name: "created" }] } });
    const page = client.fetchQuery(options);
    before.resolve({ data: { list: [{ name: "old" }] } });
    expect(await page).toEqual([{ name: "old" }, { name: "created" }]);
    expect(await header).toEqual([{ name: "old" }]);
    expect(nameList).toHaveBeenCalledTimes(3);
  });

  it("gives a failed shared request to both callers, and a retry asks again", async () => {
    const req = deferred();
    nameList.mockReturnValueOnce(req.promise);
    const a = client.fetchQuery(probe("org1", "logs"));
    const b = client.fetchQuery(streamNameListQuery("org1", "logs"));
    req.reject(new Error("boom"));
    await expect(a).rejects.toThrow("boom");
    await expect(b).rejects.toThrow("boom");
    expect(nameList).toHaveBeenCalledTimes(1);

    nameList.mockResolvedValueOnce({ data: { list: [{ name: "app" }] } });
    expect(await client.fetchQuery(streamNameListQuery("org1", "logs"))).toEqual([{ name: "app" }]);
    expect(nameList).toHaveBeenCalledTimes(2);
  });

  it("reads on its own when the request it joined is cancelled", async () => {
    nameList.mockReturnValueOnce(new Promise(() => {}));
    nameList.mockResolvedValueOnce({ data: { list: [{ name: "app" }] } });
    const page = client.fetchQuery(streamNameListQuery("org1", "logs")).catch(() => "cancelled");
    const header = client.fetchQuery(probe("org1", "logs"));
    await client.cancelQueries({ queryKey: streamKeys.nameList("org1", "logs") });
    expect(await page).toBe("cancelled");
    expect(await header).toEqual([{ name: "app" }]);
    expect(nameList).toHaveBeenCalledTimes(2);
  });
});
