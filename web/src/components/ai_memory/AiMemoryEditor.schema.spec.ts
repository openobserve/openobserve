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

import { describe, expect, it } from "vitest";
import { aiMemoryDefaults, makeAiMemorySchema } from "./AiMemoryEditor.schema";

const schema = makeAiMemorySchema(
  (k) => k,
  () => "org",
);

describe("AiMemoryEditor schema", () => {
  it("accepts a toolset memory that has no per-user limit", () => {
    const values = aiMemoryDefaults({
      content: "notes",
      rev: 0,
      max_bytes: 4096,
      user_max_bytes: 0,
    } as any);
    expect(values.user_max_kib).toBe("");
    expect(
      makeAiMemorySchema(
        (k) => k,
        () => "toolset",
      ).safeParse(values).success,
    ).toBe(true);
  });

  it("rejects a zero size limit typed by the user", () => {
    const values = { ...aiMemoryDefaults(), max_kib: "0" };
    expect(schema.safeParse(values).success).toBe(false);
  });

  it("checks each limit against its own server range, not against each other", () => {
    const issue = (scope: string, v: Record<string, string>) =>
      makeAiMemorySchema(
        (k) => k,
        () => scope,
      ).safeParse({ ...aiMemoryDefaults(), ...v }).error?.issues[0];
    expect(issue("org", { max_kib: "16", user_max_kib: "16" })).toBeUndefined();
    expect(issue("org", { max_kib: "256", user_max_kib: "2" })).toBeUndefined();
    expect(issue("org", { max_kib: "8" })).toMatchObject({
      path: ["max_kib"],
      message: "aiMemory.sizeOutOfRange",
    });
    expect(issue("org", { max_kib: "257" })?.path).toEqual(["max_kib"]);
    expect(issue("org", { user_max_kib: "17" })).toMatchObject({
      path: ["user_max_kib"],
      message: "aiMemory.sizeOutOfRange",
    });
    expect(issue("org", { user_max_kib: "1" })?.path).toEqual(["user_max_kib"]);
    expect(issue("toolset", { max_kib: "4" })).toBeUndefined();
    expect(issue("toolset", { max_kib: "3" })?.path).toEqual(["max_kib"]);
    expect(issue("user", { max_kib: "2", user_max_kib: "1" })).toBeUndefined();
  });
});
