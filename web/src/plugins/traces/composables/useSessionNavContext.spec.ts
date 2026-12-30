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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { purgeAllQueries } from "@/composables/query/queryClient";
import {
  clearSessionNavContext,
  findAdjacentSession,
  registerSessionList,
  sessionNavPosition,
  type SessionListPage,
} from "./useSessionNavContext";

const query = {
  orgId: "org",
  stream: "llm",
  startTime: 1000,
  endTime: 2000,
  pageSize: 2,
  filter: "",
  sortBy: "end_time" as const,
  sortOrder: "desc" as const,
};
const rows = (...ids: string[]) => ids.map((id) => ({ id, userId: `user-${id}` }));
const listPage = (ids: string[], hasMore = true): SessionListPage => ({
  sessions: rows(...ids),
  total: hasMore ? null : 9,
  hasMore,
});
const register = (page: number, ids: string[], hasMore = true) =>
  registerSessionList({ ...query, page, ...listPage(ids, hasMore) });
const at = (sessionId: string) => ({
  orgId: "org",
  stream: "llm",
  startTime: 1000,
  endTime: 2000,
  sessionId,
});
/** A server list whose pages can be changed between reads; every read is recorded. */
function server(pages: Record<number, SessionListPage | Error>) {
  return vi.fn(async (_query: unknown, page: number) => {
    const result = pages[page];
    if (result instanceof Error) throw result;
    return result;
  });
}

beforeEach(clearSessionNavContext);

describe("sessionNavPosition", () => {
  it("counts from the start of the whole list, not of the loaded page", () => {
    register(3, ["a", "b"], false);
    expect(sessionNavPosition(at("a"))).toEqual({
      current: 5,
      total: 9,
      hasPrev: true,
      hasNext: true,
    });
    expect(sessionNavPosition(at("b"))).toMatchObject({ current: 6, hasNext: false });
  });

  it("has no previous session at the very first row", () => {
    register(1, ["a", "b"]);
    expect(sessionNavPosition(at("a"))).toMatchObject({ hasPrev: false, total: null });
  });

  it.each(["orgId", "stream", "startTime", "endTime", "sessionId"])(
    "is unknown when the %s is not the list's",
    (field) => {
      register(1, ["a", "b"]);
      expect(sessionNavPosition({ ...at("a"), [field]: "other" })).toBeNull();
    },
  );

  it("is forgotten on logout", () => {
    register(1, ["a", "b"]);
    purgeAllQueries();
    expect(sessionNavPosition(at("a"))).toBeNull();
  });
});

describe("findAdjacentSession", () => {
  it("reads nothing while the neighbour is loaded", async () => {
    register(1, ["a", "b"]);
    const read = server({});
    expect(await findAdjacentSession(at("a"), 1, read)).toEqual({ id: "b", userId: "user-b" });
    expect(await findAdjacentSession(at("b"), -1, read)).toMatchObject({ id: "a" });
    expect(read).not.toHaveBeenCalled();
  });

  it("goes past a page that holds only known sessions", async () => {
    register(1, ["a", "b"]);
    const read = server({ 2: listPage(["a", "b"]), 3: listPage(["b", "c"], false) });
    expect(await findAdjacentSession(at("b"), 1, read)).toMatchObject({ id: "c" });
    expect(read.mock.calls.map(([, page]) => page)).toEqual([2, 3]);
    expect(sessionNavPosition(at("c"))).toMatchObject({ current: 3, total: 9, hasNext: false });
  });

  it("ends the list when the last page brings nothing new", async () => {
    register(1, ["a", "b"]);
    expect(await findAdjacentSession(at("b"), 1, server({ 2: listPage(["b"], false) }))).toBeNull();
    expect(sessionNavPosition(at("b"))?.hasNext).toBe(false);
  });

  it("ends the list at an empty page that claims more", async () => {
    register(1, ["a", "b"]);
    const read = server({ 2: listPage([]) });
    expect(await findAdjacentSession(at("b"), 1, read)).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("reads the page before the one the list was opened on", async () => {
    register(3, ["e", "f"], false);
    const read = server({ 2: listPage(["c", "d"]), 1: listPage(["a", "b"]) });
    expect(await findAdjacentSession(at("e"), -1, read)).toMatchObject({ id: "d" });
    expect(sessionNavPosition(at("d"))).toEqual({
      current: 4,
      total: 9,
      hasPrev: true,
      hasNext: true,
    });
    expect(sessionNavPosition(at("e"))?.current).toBe(5);
    expect(await findAdjacentSession(at("c"), -1, read)).toMatchObject({ id: "b" });
    expect(sessionNavPosition(at("a"))).toMatchObject({ current: 1, hasPrev: false });
  });

  it("keeps the list as it was when a page fails, so the step can be tried again", async () => {
    register(1, ["a", "b"]);
    const pages: Record<number, SessionListPage | Error> = { 2: new Error("down") };
    const read = server(pages);
    await expect(findAdjacentSession(at("b"), 1, read)).rejects.toThrow("down");
    expect(sessionNavPosition(at("b"))?.hasNext).toBe(true);
    pages[2] = listPage(["c"], false);
    expect(await findAdjacentSession(at("b"), 1, read)).toMatchObject({ id: "c" });
  });

  it("reads no further page once the step is no longer wanted", async () => {
    register(1, ["a", "b"]);
    let wanted = true;
    const read = vi.fn(async () => {
      wanted = false;
      return listPage(["a", "b"]);
    });
    expect(await findAdjacentSession(at("b"), 1, read, () => wanted)).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("drops a page that arrives after another list was opened", async () => {
    register(1, ["a", "b"]);
    const found = findAdjacentSession(at("b"), 1, async () => {
      register(1, ["b", "x"], false);
      return listPage(["c"]);
    });
    expect(await found).toBeNull();
    expect(await findAdjacentSession(at("b"), 1, server({}))).toMatchObject({ id: "x" });
  });
});
