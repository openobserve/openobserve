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

import { describe, expect, it, vi, beforeEach } from "vitest";

class MockParserInstance {
  parse(sql: string) {
    return { type: "select", sql };
  }
}

vi.mock("@openobserve/node-sql-parser/build/datafusionsql", () => ({
  default: {
    Parser: MockParserInstance,
  },
}));

import useParser from "./useParser";

describe("useParser", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns an object containing sqlParser function", () => {
    const composable = useParser();
    expect(composable).toHaveProperty("sqlParser");
    expect(typeof composable.sqlParser).toBe("function");
  });

  it("sqlParser returns a new Parser instance", async () => {
    const { sqlParser } = useParser();
    const parserInstance = await sqlParser();
    expect(parserInstance).toBeInstanceOf(MockParserInstance);
  });

  it("sqlParser returns a distinct instance on each call", async () => {
    const { sqlParser } = useParser();
    const instance1 = await sqlParser();
    const instance2 = await sqlParser();
    expect(instance1).not.toBe(instance2);
  });

  it("returned parser instance has expected methods", async () => {
    const { sqlParser } = useParser();
    const parserInstance = await sqlParser();
    expect(typeof parserInstance!.parse).toBe("function");
  });

  it("multiple composable instances each expose an independent sqlParser", () => {
    const c1 = useParser();
    const c2 = useParser();
    expect(c1.sqlParser).not.toBe(c2.sqlParser);
  });

  it("sqlParser is an async function (returns a Promise)", () => {
    const { sqlParser } = useParser();
    const returnValue = sqlParser();
    expect(returnValue).toBeInstanceOf(Promise);
    // Do not await — we only verify the return type is a Promise
  });
});
